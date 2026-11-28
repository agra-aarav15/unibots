import { randomUUID } from "node:crypto";
import type { JobPublisher, TransactionalEmailProvider } from "@unibot/adapter-kit";
import { emailDeliverJob } from "@unibot/adapter-kit";
import type { MessageBlock } from "@unibot/contracts";
import type { PrismaClient } from "@unibot/db";
import { getLogger } from "@unibot/logging";
import {
  EMAIL_OUTREACH_MESSAGES_PER_WINDOW,
  EMAIL_OUTREACH_PROVIDER,
  EMAIL_OUTREACH_WINDOW_MS,
  emailOutreachSubject,
  emailUnsubscribeUrl,
} from "./email-outreach.js";

/** Provider-send attempts before a mirrored email is declared lost. */
export const EMAIL_OUTBOUND_MAX_ATTEMPTS = 5;
const EMAIL_OUTBOUND_BATCH = 20;
const EMAIL_OUTBOUND_BACKOFF_MS = [1_000, 5_000, 30_000, 120_000, 600_000];

export interface EmailDeliveryDeps {
  prisma: PrismaClient;
  email: TransactionalEmailProvider;
  /** Our sending address (EMAIL_FROM): names the Message-ID domain. */
  from: string;
  /** Public base URL an unsubscribe link is built from. */
  origin: string;
  /** Secret the unsubscribe link is signed with. */
  secret: string;
  jobs: Pick<JobPublisher, "enqueue">;
}

/**
 * Automatic mirror, not a send tool: a run's bot messages in an outreach conversation are copied
 * into the outbox so delivery does not depend on prompt compliance, then the drain sends them.
 */
export async function deliverEmailOutbound(
  deps: EmailDeliveryDeps,
  input: { runId?: string },
): Promise<void> {
  if (input.runId) await mirrorEmailOutbound(deps, input.runId);
  await drainEmailOutbound(deps);
}

export async function mirrorEmailOutbound(deps: EmailDeliveryDeps, runId: string): Promise<void> {
  const run = await deps.prisma.run.findUnique({
    where: { id: runId },
    select: { id: true, threadId: true },
  });
  if (!run) return;
  const thread = await deps.prisma.thread.findUnique({
    where: { id: run.threadId },
    select: { externalConversationId: true },
  });
  if (!thread?.externalConversationId) return;
  const conversation = await deps.prisma.externalConversation.findUnique({
    where: { id: thread.externalConversationId },
    select: { provider: true, spaceId: true, externalKey: true },
  });
  if (!conversation || conversation.provider !== EMAIL_OUTREACH_PROVIDER) return;
  const contact = await deps.prisma.emailContact.findUnique({
    where: {
      spaceId_address: { spaceId: conversation.spaceId, address: conversation.externalKey },
    },
  });
  if (!contact || contact.optedOutAt) return;
  // One address's window bounds how many emails a run can produce, however many messages it wrote.
  const withinWindow = Date.now() - contact.windowStartedAt.getTime() < EMAIL_OUTREACH_WINDOW_MS;
  if (withinWindow && contact.sentCount >= EMAIL_OUTREACH_MESSAGES_PER_WINDOW) return;

  const messages = await deps.prisma.message.findMany({
    where: { runId, role: "bot" },
    orderBy: { seq: "asc" },
    select: { id: true, blocks: true },
  });
  const baseSubject = contact.subject ?? emailOutreachSubject(null);
  // The first email sets the subject; every later one replies to it, as a mail client threads them.
  const subject = contact.lastMessageId ? `Re: ${baseSubject}` : baseSubject;
  const rows = messages.flatMap((message) => {
    const body = blocksText(message.blocks);
    if (!body) return [];
    return [
      {
        idempotencyKey: `email:${message.id}`,
        contactId: contact.id,
        subject,
        body,
        inReplyTo: contact.lastMessageId,
        sourceMessageId: message.id,
      },
    ];
  });
  if (rows.length === 0) return;
  // Atomic dedupe: a concurrent email.deliver for the same run loses on the idempotency key.
  await deps.prisma.emailOutbound.createMany({ data: rows, skipDuplicates: true });
}

/** Send every due outbox row, threading each into the person's conversation. */
export async function drainEmailOutbound(deps: EmailDeliveryDeps): Promise<void> {
  const rows = await deps.prisma.emailOutbound.findMany({
    where: {
      status: "pending",
      OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: new Date() } }],
    },
    orderBy: { createdAt: "asc" },
    take: EMAIL_OUTBOUND_BATCH,
    include: { contact: true },
  });
  for (const row of rows) {
    if (row.contact.optedOutAt) {
      await deps.prisma.emailOutbound.update({
        where: { id: row.id },
        data: { status: "cancelled" },
      });
      continue;
    }
    if (row.attempts >= EMAIL_OUTBOUND_MAX_ATTEMPTS) {
      await deps.prisma.emailOutbound.update({
        where: { id: row.id },
        data: { status: "failed" },
      });
      continue;
    }
    const messageId = outboundMessageId(deps.from);
    const unsubscribe = emailUnsubscribeUrl(deps.origin, deps.secret, row.contactId);
    const headers: Record<string, string> = {
      "Message-ID": messageId,
      "List-Unsubscribe": `<${unsubscribe}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      ...(row.inReplyTo ? { "In-Reply-To": row.inReplyTo, References: row.inReplyTo } : {}),
    };
    const text = `${row.body}\n\n—\nReply to this email to keep talking. To stop hearing from us: ${unsubscribe}`;
    try {
      await deps.email.send({ to: row.contact.address, subject: row.subject, text, headers });
    } catch (error) {
      const attempts = row.attempts + 1;
      const delay =
        EMAIL_OUTBOUND_BACKOFF_MS[attempts - 1] ??
        EMAIL_OUTBOUND_BACKOFF_MS[EMAIL_OUTBOUND_BACKOFF_MS.length - 1]!;
      await deps.prisma.emailOutbound.update({
        where: { id: row.id },
        data: {
          attempts,
          status: attempts >= EMAIL_OUTBOUND_MAX_ATTEMPTS ? "failed" : "pending",
          nextAttemptAt: new Date(Date.now() + delay),
        },
      });
      getLogger().warn("email outbound send failed", {
        "email.outbound.id": row.id,
        attempts,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    const expired = Date.now() - row.contact.windowStartedAt.getTime() >= EMAIL_OUTREACH_WINDOW_MS;
    // Interactive, not batch: the row-level-security extension rejects batch transactions under a
    // context, and this drain always runs in a system context.
    await deps.prisma.$transaction(async (tx) => {
      await tx.emailOutbound.update({
        where: { id: row.id },
        data: { status: "sent", messageId },
      });
      await tx.emailContact.update({
        where: { id: row.contactId },
        data: {
          lastMessageId: messageId,
          lastSentAt: new Date(),
          ...(expired
            ? { sentCount: 1, windowStartedAt: new Date() }
            : { sentCount: { increment: 1 } }),
        },
      });
    });
  }
  // Rows still pending (a batch cut short, or a backoff wait) need the drain to run again.
  const next = await deps.prisma.emailOutbound.findFirst({
    where: { status: "pending" },
    orderBy: { nextAttemptAt: "asc" },
    select: { nextAttemptAt: true },
  });
  if (next) {
    await deps.jobs
      .enqueue(emailDeliverJob(undefined, next.nextAttemptAt ?? undefined))
      .catch((error) => {
        getLogger().error("email.deliver enqueue error", error);
      });
  }
}

/** A unique Message-ID whose domain matches the sending address, so filters recognize it. */
function outboundMessageId(from: string): string {
  const domain = from.split("@")[1]?.replace(/>$/, "").trim() || "unibot.local";
  return `<${randomUUID()}@${domain}>`;
}

function blocksText(blocks: unknown): string {
  if (!Array.isArray(blocks)) return "";
  return blocks
    .flatMap((block) => {
      const entry = block as MessageBlock;
      return entry?.kind === "text" && typeof entry.text === "string" ? [entry.text] : [];
    })
    .join("\n")
    .trim();
}
