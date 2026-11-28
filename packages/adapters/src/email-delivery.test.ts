import { describe, expect, it, vi } from "vitest";
import { drainEmailOutbound, mirrorEmailOutbound } from "./email-delivery.js";
import { EmailEmulator } from "./email-emulator.js";

interface OutboxRow {
  id: string;
  idempotencyKey: string;
  contactId: string;
  subject: string;
  body: string;
  inReplyTo: string | null;
  status: string;
  attempts: number;
  nextAttemptAt: Date | null;
  messageId: string | null;
  sourceMessageId: string | null;
  createdAt: Date;
}

function harness(options: { provider?: string; optedOutAt?: Date | null } = {}) {
  const contactRow = {
    id: "contact-1",
    spaceId: "space-1",
    botId: "bot-1",
    userId: "user-1",
    address: "customer@example.com",
    subject: "A note from Sales",
    lastMessageId: null as string | null,
    lastReplyAt: null,
    optedOutAt: options.optedOutAt ?? null,
    sentCount: 0,
    windowStartedAt: new Date("2026-11-17T08:00:00.000Z"),
    lastSentAt: null as Date | null,
    createdAt: new Date("2026-11-17T08:00:00.000Z"),
    updatedAt: new Date("2026-11-17T08:00:00.000Z"),
  };
  const outbox: OutboxRow[] = [];
  const email = new EmailEmulator();
  const enqueue = vi.fn(async () => undefined);

  const prisma = {
    run: { findUnique: async () => ({ id: "run-1", threadId: "thread-1" }) },
    thread: { findUnique: async () => ({ externalConversationId: "conv-1" }) },
    externalConversation: {
      findUnique: async () => ({
        provider: options.provider ?? "email",
        spaceId: "space-1",
        externalKey: "customer@example.com",
      }),
    },
    emailContact: {
      findUnique: async () => contactRow,
      update: async ({ data }: { data: Record<string, unknown> }) => {
        const target = contactRow as unknown as Record<string, unknown>;
        for (const [key, value] of Object.entries(data)) {
          if (typeof value === "object" && value !== null && "increment" in value) {
            target[key] = Number(target[key] ?? 0) + (value as { increment: number }).increment;
          } else {
            target[key] = value;
          }
        }
        return contactRow;
      },
    },
    message: {
      findMany: async () => [{ id: "msg-1", blocks: [{ kind: "text", text: "Hello from Sales" }] }],
    },
    emailOutbound: {
      createMany: async ({ data }: { data: Array<Omit<OutboxRow, "id" | "status">> }) => {
        for (const row of data) {
          if (outbox.some((existing) => existing.idempotencyKey === row.idempotencyKey)) continue;
          outbox.push({
            ...row,
            id: `out-${outbox.length + 1}`,
            status: "pending",
            attempts: 0,
            nextAttemptAt: null,
            messageId: null,
            createdAt: new Date(),
          } as OutboxRow);
        }
        return { count: data.length };
      },
      findMany: async () =>
        outbox
          .filter((row) => row.status === "pending")
          .map((row) => ({ ...row, contact: contactRow })),
      update: async ({ where, data }: { where: { id: string }; data: Partial<OutboxRow> }) => {
        const row = outbox.find((entry) => entry.id === where.id)!;
        Object.assign(row, data);
        return row;
      },
      findFirst: async () => {
        const row = outbox.find((entry) => entry.status === "pending");
        return row ? { nextAttemptAt: row.nextAttemptAt } : null;
      },
    },
  };
  const withTransaction = {
    ...prisma,
    $transaction: async <T>(run: (tx: typeof prisma) => Promise<T>) => run(prisma),
  };

  return {
    deps: {
      prisma: withTransaction as never,
      email,
      from: "sales@example.com",
      origin: "https://app.example",
      secret: "secret",
      jobs: { enqueue },
    },
    contact: contactRow,
    outbox,
  };
}

describe("mirroring a run into the email outbox", () => {
  it("copies the bot's message with the thread's subject", async () => {
    const { deps, outbox } = harness();
    await mirrorEmailOutbound(deps, "run-1");
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({
      idempotencyKey: "email:msg-1",
      contactId: "contact-1",
      subject: "A note from Sales",
      body: "Hello from Sales",
      inReplyTo: null,
    });
  });

  it("does nothing for a conversation that is not an outreach email, or for an opted-out contact", async () => {
    const other = harness({ provider: "customer-page" });
    await mirrorEmailOutbound(other.deps, "run-1");
    expect(other.outbox).toHaveLength(0);

    const optedOut = harness({ optedOutAt: new Date() });
    await mirrorEmailOutbound(optedOut.deps, "run-1");
    expect(optedOut.outbox).toHaveLength(0);
  });
});

describe("draining the email outbox", () => {
  it("sends a threaded email with an unsubscribe header, then records the Message-ID", async () => {
    const { deps, contact, outbox } = harness();
    await mirrorEmailOutbound(deps, "run-1");
    await drainEmailOutbound(deps);

    const sent = deps.email.sent[0]!;
    expect(sent.to).toBe("customer@example.com");
    expect(sent.subject).toBe("A note from Sales");
    expect(sent.text).toContain("Hello from Sales");
    expect(sent.headers?.["Message-ID"]).toMatch(/^<.+@example\.com>$/);
    expect(sent.headers?.["List-Unsubscribe"]).toContain("/api/v1/email/outreach/unsubscribe");

    expect(outbox[0]).toMatchObject({ status: "sent" });
    expect(contact.lastMessageId).toBe(sent.headers?.["Message-ID"]);
    expect(contact.sentCount).toBe(1);
  });

  it("cancels a row whose contact opted out before it was sent", async () => {
    const { deps, contact, outbox } = harness();
    await mirrorEmailOutbound(deps, "run-1");
    contact.optedOutAt = new Date();
    await drainEmailOutbound(deps);
    expect(deps.email.sent).toHaveLength(0);
    expect(outbox[0]?.status).toBe("cancelled");
  });
});
