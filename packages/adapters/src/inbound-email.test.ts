import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  createSignedInboundEmailSurface,
  INBOUND_EMAIL_SIGNATURE_HEADER,
  parseAddress,
  parseInboundEmail,
} from "./inbound-email.js";

const payload = {
  id: "evt-1",
  from: "Customer <Customer@Example.com>",
  to: "sales@example.com",
  subject: "Re: A note",
  text: "Yes, tell me more.",
  messageId: "<in@mail.example>",
  inReplyTo: "<out@example.com>",
  references: ["<out@example.com>"],
};

function sign(secret: string, body: string): string {
  return createHmac("sha256", secret).update(body).digest("hex");
}

describe("inbound email payloads", () => {
  it("normalizes a forwarder payload", () => {
    expect(parseInboundEmail(JSON.stringify(payload), "email")).toMatchObject({
      provider: "email",
      providerEventId: "evt-1",
      from: "customer@example.com",
      fromLabel: "Customer",
      to: "sales@example.com",
      text: "Yes, tell me more.",
      messageId: "<in@mail.example>",
      inReplyTo: "<out@example.com>",
      references: ["<out@example.com>"],
    });
  });

  it("falls back to stripped HTML, and rejects a payload with no stable id", () => {
    const htmlOnly = {
      id: "evt-2",
      from: "a@b.com",
      to: "c@d.com",
      html: "<p>Hello <b>there</b></p>",
    };
    expect(parseInboundEmail(JSON.stringify(htmlOnly), "email")?.text).toBe("Hello there");
    // No `id` and no `messageId` means the reply cannot be deduped, so it is refused.
    expect(
      parseInboundEmail(JSON.stringify({ from: "a@b.com", to: "c@d.com", text: "hi" }), "email"),
    ).toBeNull();
  });

  it("reads Name <address> and a bare address", () => {
    expect(parseAddress("Ann Lee <ann@example.com>")).toEqual({
      address: "ann@example.com",
      label: "Ann Lee",
    });
    expect(parseAddress("ann@example.com")).toEqual({ address: "ann@example.com", label: null });
    expect(parseAddress("nope")).toBeNull();
  });
});

describe("the signed inbound webhook", () => {
  it("accepts a correctly signed body and hands it to the sink", async () => {
    const surface = createSignedInboundEmailSurface({ provider: "email", secret: "s3cret" });
    const sink = vi.fn(async () => undefined);
    surface.onInbound(sink);
    const body = JSON.stringify(payload);
    const response = await surface.handleWebhook(
      "email",
      new Request("http://localhost/api/v1/email/webhook/email", {
        method: "POST",
        body,
        headers: { [INBOUND_EMAIL_SIGNATURE_HEADER]: sign("s3cret", body) },
      }),
    );
    expect(response?.status).toBe(200);
    expect(sink).toHaveBeenCalledWith(expect.objectContaining({ from: "customer@example.com" }));
  });

  it("rejects a bad signature and an unknown provider", async () => {
    const surface = createSignedInboundEmailSurface({ provider: "email", secret: "s3cret" });
    const body = JSON.stringify(payload);
    const forged = await surface.handleWebhook(
      "email",
      new Request("http://localhost/x", {
        method: "POST",
        body,
        headers: { [INBOUND_EMAIL_SIGNATURE_HEADER]: "deadbeef" },
      }),
    );
    expect(forged?.status).toBe(401);
    expect(await surface.handleWebhook("other", new Request("http://localhost/x"))).toBeNull();
  });
});
