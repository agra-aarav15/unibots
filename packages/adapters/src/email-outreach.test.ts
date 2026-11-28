import { describe, expect, it, vi } from "vitest";
import {
  EMAIL_OUTREACH_ALREADY_STARTED,
  EMAIL_OUTREACH_INVALID_ADDRESS,
  EMAIL_OUTREACH_SUPPRESSED,
  emailUnsubscribeUrl,
  normalizeEmailAddress,
  recordEmailReply,
  startEmailOutreach,
  suppressEmailContact,
  unsubscribeEmailContact,
} from "./email-outreach.js";

interface Contact {
  id: string;
  spaceId: string;
  botId: string;
  userId: string;
  address: string;
  subject: string | null;
  lastMessageId: string | null;
  lastReplyAt: Date | null;
  optedOutAt: Date | null;
  sentCount: number;
  windowStartedAt: Date;
  lastSentAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

function contact(overrides: Partial<Contact> = {}): Contact {
  return {
    id: "contact-1",
    spaceId: "space-1",
    botId: "bot-1",
    userId: "user-1",
    address: "customer@example.com",
    subject: "A note from Sales",
    lastMessageId: null,
    lastReplyAt: null,
    optedOutAt: null,
    sentCount: 0,
    windowStartedAt: new Date("2026-11-17T08:00:00.000Z"),
    lastSentAt: null,
    createdAt: new Date("2026-11-17T08:00:00.000Z"),
    updatedAt: new Date("2026-11-17T08:00:00.000Z"),
    ...overrides,
  };
}

function matches(row: Contact, where: Record<string, unknown>): boolean {
  if ("id" in where && row.id !== where.id) return false;
  if ("spaceId" in where && row.spaceId !== where.spaceId) return false;
  if ("address" in where && row.address !== where.address) return false;
  // `optedOutAt: null` means "not opted out"; any other value means "opted out".
  if ("optedOutAt" in where) {
    if (where.optedOutAt === null && row.optedOutAt !== null) return false;
    if (where.optedOutAt !== null && row.optedOutAt === null) return false;
  }
  return true;
}

function harness(initial: Contact[] = []) {
  const contacts = [...initial];
  const conversations = new Map<string, { id: string; thread: { id: string } }>();
  const sendUserMessage = vi.fn(async () => ({
    messageId: "message-1",
    seq: 3,
    taskId: null,
    runId: "run-1",
  }));
  const enqueue = vi.fn(async (_job: { name?: string }) => undefined);

  const prisma = {
    emailContact: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        contacts.find((row) => matches(row, where)) ?? null,
      create: async ({ data }: { data: Partial<Contact> }) => {
        const created = contact({ ...data, id: `contact-${contacts.length + 1}` });
        contacts.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Partial<Contact> }) => {
        const row = contacts.find((entry) => entry.id === where.id)!;
        Object.assign(row, data);
        return row;
      },
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: object }) => {
        let count = 0;
        for (const row of contacts) {
          if (!matches(row, where)) continue;
          Object.assign(row, data);
          count += 1;
        }
        return { count };
      },
    },
    bot: { findUnique: async () => ({ name: "Sales" }) },
    externalConversation: {
      upsert: async ({
        where,
      }: {
        where: { provider_workspaceId_externalKey: { externalKey: string } };
      }) => {
        const key = where.provider_workspaceId_externalKey.externalKey;
        const existing = conversations.get(key);
        if (existing) return existing;
        const created = {
          id: `conversation-${conversations.size + 1}`,
          thread: { id: `thread-${conversations.size + 1}` },
        };
        conversations.set(key, created);
        return created;
      },
      findUnique: async ({
        where,
      }: {
        where: { provider_workspaceId_externalKey: { externalKey: string } };
      }) => conversations.get(where.provider_workspaceId_externalKey.externalKey) ?? null,
    },
  };
  const withTransaction = {
    ...prisma,
    $transaction: async <T>(run: (tx: typeof prisma) => Promise<T>) => run(prisma),
  };

  return {
    deps: { prisma: withTransaction as never, events: { sendUserMessage }, jobs: { enqueue } },
    contacts,
    conversations,
    sendUserMessage,
    enqueue,
  };
}

describe("starting an email conversation", () => {
  it("records the contact and conversation, then wakes the bot to write the first email", async () => {
    const { deps, contacts, conversations, sendUserMessage, enqueue } = harness();
    const result = await startEmailOutreach(deps, {
      spaceId: "space-1",
      botId: "bot-1",
      userId: "user-1",
      address: "  Customer@Example.COM ",
      brief: "They asked about the 499 plan.",
    });
    expect(result).toEqual({ address: "customer@example.com", seq: 3 });
    expect(contacts).toHaveLength(1);
    expect(contacts[0]).toMatchObject({
      address: "customer@example.com",
      subject: "A note from Sales",
    });
    expect(conversations.size).toBe(1);
    expect(sendUserMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        spaceId: "space-1",
        botId: "bot-1",
        userId: "user-1",
        blocks: [{ kind: "text", text: "They asked about the 499 plan." }],
        prompt: expect.stringContaining("customer@example.com"),
      }),
    );
    // The queued run is enqueued now rather than waiting for the reconciler.
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0]?.[0]).toMatchObject({ name: "run.continue" });
  });

  it("refuses a bad address or an empty brief without touching anything", async () => {
    const { deps, contacts, sendUserMessage } = harness();
    await expect(
      startEmailOutreach(deps, {
        spaceId: "space-1",
        botId: "bot-1",
        userId: "user-1",
        address: "not-an-address",
        brief: "hi",
      }),
    ).resolves.toEqual({ error: EMAIL_OUTREACH_INVALID_ADDRESS });
    await expect(
      startEmailOutreach(deps, {
        spaceId: "space-1",
        botId: "bot-1",
        userId: "user-1",
        address: "a@b.com",
        brief: "   ",
      }),
    ).resolves.toMatchObject({ error: expect.stringContaining("Write a line") });
    expect(contacts).toHaveLength(0);
    expect(sendUserMessage).not.toHaveBeenCalled();
  });

  it("will not start twice for one address, and never emails a suppressed one", async () => {
    const { deps, sendUserMessage } = harness([contact()]);
    await expect(
      startEmailOutreach(deps, {
        spaceId: "space-1",
        botId: "bot-1",
        userId: "user-1",
        address: "customer@example.com",
        brief: "hi",
      }),
    ).resolves.toEqual({ error: EMAIL_OUTREACH_ALREADY_STARTED });

    const suppressed = harness([contact({ optedOutAt: new Date() })]);
    await expect(
      startEmailOutreach(suppressed.deps, {
        spaceId: "space-1",
        botId: "bot-1",
        userId: "user-1",
        address: "customer@example.com",
        brief: "hi",
      }),
    ).resolves.toEqual({ error: EMAIL_OUTREACH_SUPPRESSED });
    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(suppressed.sendUserMessage).not.toHaveBeenCalled();
  });
});

describe("a reply to an outreach email", () => {
  it("finds the conversation by sender, wakes the bot with the words, and remembers the Message-ID", async () => {
    const { deps, contacts, sendUserMessage, enqueue } = harness();
    await startEmailOutreach(deps, {
      spaceId: "space-1",
      botId: "bot-1",
      userId: "user-1",
      address: "customer@example.com",
      brief: "Say hello.",
    });
    sendUserMessage.mockClear();
    enqueue.mockClear();

    const outcome = await recordEmailReply(deps, {
      provider: "email",
      providerEventId: "event-1",
      from: "customer@example.com",
      fromLabel: "Customer",
      to: "sales@example.com",
      subject: "Re: A note from Sales",
      text: "Yes, tell me more.",
      messageId: "<inbound@mail.example>",
      inReplyTo: "<out@example.com>",
      references: [],
    });
    expect(outcome).toBe("woken");
    expect(sendUserMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        botId: "bot-1",
        blocks: [{ kind: "text", text: "Yes, tell me more." }],
        trigger: "messaging",
        clientNonce: "email-reply:event-1",
      }),
    );
    expect(contacts[0]?.lastMessageId).toBe("<inbound@mail.example>");
    expect(contacts[0]?.lastReplyAt).toBeInstanceOf(Date);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("ignores a stranger, and drops a reply from an address that opted out", async () => {
    const { deps, sendUserMessage } = harness([contact({ optedOutAt: new Date() })]);
    await expect(
      recordEmailReply(deps, {
        provider: "email",
        providerEventId: "event-2",
        from: "someone@else.com",
        fromLabel: null,
        to: "sales@example.com",
        subject: "Hi",
        text: "hello",
        messageId: null,
        inReplyTo: null,
        references: [],
      }),
    ).resolves.toBe("ignored");
    await expect(
      recordEmailReply(deps, {
        provider: "email",
        providerEventId: "event-3",
        from: "customer@example.com",
        fromLabel: null,
        to: "sales@example.com",
        subject: "Hi",
        text: "hello",
        messageId: "m",
        inReplyTo: null,
        references: [],
      }),
    ).resolves.toBe("suppressed");
    expect(sendUserMessage).not.toHaveBeenCalled();
  });
});

describe("stopping emails", () => {
  it("the app can suppress an address", async () => {
    const { deps, contacts } = harness([contact()]);
    await suppressEmailContact(deps, { spaceId: "space-1", address: "Customer@Example.com" });
    expect(contacts[0]?.optedOutAt).toBeInstanceOf(Date);
  });

  it("a signed unsubscribe link works and a forged one does not", async () => {
    const { deps, contacts } = harness([contact()]);
    const url = new URL(emailUnsubscribeUrl("https://app.example", "secret", "contact-1"));
    const contactId = url.searchParams.get("contact")!;
    const token = url.searchParams.get("token")!;
    await expect(
      unsubscribeEmailContact(deps, { contactId, token: "forged", secret: "secret" }),
    ).resolves.toBe(false);
    expect(contacts[0]?.optedOutAt).toBeNull();
    await expect(
      unsubscribeEmailContact(deps, { contactId, token, secret: "secret" }),
    ).resolves.toBe(true);
    expect(contacts[0]?.optedOutAt).toBeInstanceOf(Date);
  });
});

describe("addresses", () => {
  it("lowercases and validates", () => {
    expect(normalizeEmailAddress("  A@B.CO  ")).toBe("a@b.co");
    expect(normalizeEmailAddress("nope")).toBeNull();
    expect(normalizeEmailAddress("a@b")).toBeNull();
  });
});
