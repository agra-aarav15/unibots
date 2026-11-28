import { createHmac, timingSafeEqual } from "node:crypto";
import type { InboundEmailMessage, JobPublisher } from "@unibot/adapter-kit";
import { runContinueJob } from "@unibot/adapter-kit";
import type { MessageBlock } from "@unibot/contracts";
import type { Prisma, PrismaClient, ThreadEvents } from "@unibot/db";
import { runAsSystem } from "@unibot/db";
import { getLogger } from "@unibot/logging";

/** External conversations a bot started by email are labelled with this provider. */
export const EMAIL_OUTREACH_PROVIDER = "email";
/** Where a person's one-click opt-out lands. */
export const EMAIL_UNSUBSCRIBE_PATH = "/api/v1/email/outreach/unsubscribe";

export const EMAIL_OUTREACH_BRIEF_MAX_CHARS = 2_000;
/** Emails to one address per window, so a runaway loop cannot flood a person. */
export const EMAIL_OUTREACH_MESSAGES_PER_WINDOW = 30;
export const EMAIL_OUTREACH_WINDOW_MS = 24 * 60 * 60 * 1_000;

export const EMAIL_OUTREACH_INVALID_ADDRESS = "That does not look like an email address.";
export const EMAIL_OUTREACH_EMPTY_BRIEF = "Write a line about what to send first.";
export const EMAIL_OUTREACH_BRIEF_TOO_LONG = `Keep it under ${EMAIL_OUTREACH_BRIEF_MAX_CHARS} characters.`;
export const EMAIL_OUTREACH_ALREADY_STARTED =
  "That address already has a conversation with this bot.";
export const EMAIL_OUTREACH_SUPPRESSED =
  "That address asked us to stop, so we will not email it again.";

export type EmailOutreachError = { error: string };

export interface EmailOutreachDeps {
  prisma: PrismaClient;
  events: Pick<ThreadEvents, "sendUserMessage">;
  jobs: Pick<JobPublisher, "enqueue">;
}

type Db = PrismaClient | Prisma.TransactionClient;

/** The same address typed two ways is one person: lowercase, and nothing but an address. */
export function normalizeEmailAddress(value: string): string | null {
  const address = value.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address) ? address : null;
}

/** The subject a bot's first email opens with, so later replies have something to answer. */
export function emailOutreachSubject(botName: string | null | undefined): string {
  return `A note from ${botName?.trim() || "your assistant"}`;
}

/**
 * The person's conversation, created on first contact. It is an external conversation, so the
 * owner watches the sale beside every other external chat, and the bot's replies, tickets and
 * payments all work in its ordinary thread.
 */
async function conversationFor(
  db: Db,
  contact: { spaceId: string; botId: string; userId: string; address: string },
) {
  return db.externalConversation.upsert({
    where: {
      provider_workspaceId_externalKey: {
        provider: EMAIL_OUTREACH_PROVIDER,
        workspaceId: contact.spaceId,
        externalKey: contact.address,
      },
    },
    create: {
      provider: EMAIL_OUTREACH_PROVIDER,
      workspaceId: contact.spaceId,
      externalKey: contact.address,
      conversationId: contact.address,
      displayName: contact.address,
      spaceId: contact.spaceId,
      botId: contact.botId,
      userId: contact.userId,
      thread: { create: { spaceId: contact.spaceId, userId: contact.userId } },
    },
    update: {},
    include: { thread: { select: { id: true } } },
  });
}

/**
 * Starts a conversation the person did not start: the owner names an address and what to say, a
 * contact and its conversation are recorded, and the bot is woken to write and send the first
 * email. The bot never chooses recipients; an owner-initiated address is the only way in.
 */
export async function startEmailOutreach(
  deps: EmailOutreachDeps,
  input: { spaceId: string; botId: string; userId: string; address: string; brief: string },
): Promise<{ address: string; seq: number | null } | EmailOutreachError> {
  const address = normalizeEmailAddress(input.address);
  if (!address) return { error: EMAIL_OUTREACH_INVALID_ADDRESS };
  const brief = input.brief.trim();
  if (!brief) return { error: EMAIL_OUTREACH_EMPTY_BRIEF };
  if (brief.length > EMAIL_OUTREACH_BRIEF_MAX_CHARS)
    return { error: EMAIL_OUTREACH_BRIEF_TOO_LONG };

  const existing = await deps.prisma.emailContact.findFirst({
    where: { spaceId: input.spaceId, address },
    select: { id: true, optedOutAt: true },
  });
  if (existing?.optedOutAt) return { error: EMAIL_OUTREACH_SUPPRESSED };
  if (existing) return { error: EMAIL_OUTREACH_ALREADY_STARTED };

  const bot = await deps.prisma.bot.findUnique({
    where: { id: input.botId },
    select: { name: true },
  });
  const subject = emailOutreachSubject(bot?.name);

  const { contact, conversation } = await deps.prisma.$transaction(async (tx) => {
    const contact = await tx.emailContact.create({
      data: { spaceId: input.spaceId, botId: input.botId, userId: input.userId, address, subject },
    });
    const conversation = await conversationFor(tx, contact);
    return { contact, conversation };
  });
  const threadId = conversation.thread?.id;
  if (!threadId) throw new Error("email outreach conversation has no thread");

  const sent = await deps.events.sendUserMessage({
    spaceId: input.spaceId,
    threadId,
    botId: input.botId,
    userId: input.userId,
    blocks: [{ kind: "text", text: brief } as MessageBlock],
    prompt: `Write the first email in a conversation with ${address}.\n\nIntroduce yourself, say who you are and what you do, and say why you are writing. Keep it short, plain and personal, the way a person writes. Sign off with your name and the business.\n\nWhat to say:\n${brief}`,
    trigger: "user",
    clientNonce: `email-outreach:${contact.id}`,
  });
  if (sent.runId) await enqueue(deps, sent.runId);
  return { address, seq: sent.seq };
}

/**
 * A reply to an outreach email. The sender's address picks the conversation; the bot is woken in
 * it with the person's words. Unknown senders and opted-out addresses are dropped.
 */
export async function recordEmailReply(
  deps: EmailOutreachDeps,
  message: InboundEmailMessage,
): Promise<"woken" | "suppressed" | "ignored"> {
  return runAsSystem("deliver a reply to an outreach email", async () => {
    const address = normalizeEmailAddress(message.from);
    if (!address) return "ignored";
    const contact = await deps.prisma.emailContact.findFirst({
      where: { address },
      orderBy: { updatedAt: "desc" },
    });
    if (!contact) return "ignored";
    if (contact.optedOutAt) return "suppressed";
    const conversation = await deps.prisma.externalConversation.findUnique({
      where: {
        provider_workspaceId_externalKey: {
          provider: EMAIL_OUTREACH_PROVIDER,
          workspaceId: contact.spaceId,
          externalKey: address,
        },
      },
      include: { thread: { select: { id: true } } },
    });
    const threadId = conversation?.thread?.id;
    if (!threadId) return "ignored";

    const text = message.text.trim();
    const sent = await deps.events.sendUserMessage({
      spaceId: contact.spaceId,
      threadId,
      botId: contact.botId,
      userId: contact.userId,
      blocks: text ? [{ kind: "text", text } as MessageBlock] : [],
      prompt: `The person you emailed replied:\n\n${text}`,
      trigger: "messaging",
      clientNonce: `email-reply:${message.providerEventId}`,
    });
    await deps.prisma.emailContact.update({
      where: { id: contact.id },
      data: {
        lastReplyAt: new Date(),
        ...(message.messageId ? { lastMessageId: message.messageId } : {}),
      },
    });
    if (sent.runId) await enqueue(deps, sent.runId);
    return "woken";
  });
}

/** Stop emailing a person. Called from the app, or by their own unsubscribe link. */
export async function suppressEmailContact(
  deps: Pick<EmailOutreachDeps, "prisma">,
  input: { spaceId: string; address: string },
): Promise<void> {
  const address = normalizeEmailAddress(input.address);
  if (!address) return;
  await deps.prisma.emailContact.updateMany({
    where: { spaceId: input.spaceId, address, optedOutAt: null },
    data: { optedOutAt: new Date() },
  });
}

function emailUnsubscribeToken(secret: string, contactId: string): string {
  return createHmac("sha256", secret)
    .update(`email-outreach-unsubscribe:${contactId}`)
    .digest("base64url");
}

export function emailUnsubscribeUrl(origin: string, secret: string, contactId: string): string {
  const url = new URL(EMAIL_UNSUBSCRIBE_PATH, origin);
  url.searchParams.set("contact", contactId);
  url.searchParams.set("token", emailUnsubscribeToken(secret, contactId));
  return url.href;
}

function validUnsubscribeToken(secret: string, contactId: string, token: string): boolean {
  const expected = Buffer.from(emailUnsubscribeToken(secret, contactId));
  const actual = Buffer.from(token);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * A person's opt-out, with no session: the signed link is the whole credential. Runs under a
 * system context because row-level security returns nothing to an anonymous caller.
 */
export async function unsubscribeEmailContact(
  deps: Pick<EmailOutreachDeps, "prisma">,
  input: { contactId: string; token: string; secret: string },
): Promise<boolean> {
  if (!validUnsubscribeToken(input.secret, input.contactId, input.token)) return false;
  await runAsSystem("stop emailing a person who asked us to", () =>
    deps.prisma.emailContact.updateMany({
      where: { id: input.contactId, optedOutAt: null },
      data: { optedOutAt: new Date() },
    }),
  );
  return true;
}

async function enqueue(deps: EmailOutreachDeps, runId: string): Promise<void> {
  // The run reconciler would recover a queued run anyway; this is the fast path.
  await deps.jobs.enqueue(runContinueJob(runId)).catch((error) => {
    getLogger().error("email outreach run enqueue error", error);
  });
}
