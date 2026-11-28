import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";

const unsubscribe = vi.hoisted(() => ({
  unsubscribeEmailContact: vi.fn(),
}));

vi.mock("@unibot/adapters", () => ({
  EMAIL_UNSUBSCRIBE_PATH: "/api/v1/email/outreach/unsubscribe",
  unsubscribeEmailContact: unsubscribe.unsubscribeEmailContact,
}));

const { mountEmailWebhookRoutes, emailOutreachUnsubscribeRoutes } = await import(
  "./email-inbound.js"
);

describe("the email forwarder webhook", () => {
  it("passes a known provider through and answers 404 for an unknown one", async () => {
    const inboundEmail = {
      handleWebhook: vi.fn(async (provider: string) =>
        provider === "email" ? new Response("ok", { status: 200 }) : null,
      ),
    } as never;
    const app = new Hono();
    mountEmailWebhookRoutes(app, { inboundEmail });

    expect((await app.request("/api/v1/email/webhook/email", { method: "POST" })).status).toBe(200);
    expect((await app.request("/api/v1/email/webhook/other", { method: "POST" })).status).toBe(404);
  });
});

describe("the one-click unsubscribe", () => {
  it("confirms on GET and performs the opt-out on POST", async () => {
    unsubscribe.unsubscribeEmailContact.mockResolvedValue(true);
    const pages = emailOutreachUnsubscribeRoutes({
      prisma: {} as never,
      secret: "secret",
    });

    const confirm = await pages.request("/api/v1/email/outreach/unsubscribe?contact=c&token=t");
    expect(confirm.status).toBe(200);
    expect(await confirm.text()).toContain("<form");

    const done = await pages.request("/api/v1/email/outreach/unsubscribe?contact=c&token=t", {
      method: "POST",
    });
    expect(done.status).toBe(200);
    expect(unsubscribe.unsubscribeEmailContact).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ contactId: "c", token: "t", secret: "secret" }),
    );
  });

  it("refuses a forged link", async () => {
    unsubscribe.unsubscribeEmailContact.mockResolvedValue(false);
    const pages = emailOutreachUnsubscribeRoutes({ prisma: {} as never, secret: "secret" });
    const response = await pages.request(
      "/api/v1/email/outreach/unsubscribe?contact=c&token=forged",
      { method: "POST" },
    );
    expect(response.status).toBe(400);
  });
});
