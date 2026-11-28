import type { InboundEmailSurface } from "@unibot/adapter-kit";
import { EMAIL_UNSUBSCRIBE_PATH, unsubscribeEmailContact } from "@unibot/adapters";
import type { PrismaClient } from "@unibot/db";
import { Hono } from "hono";

export const EMAIL_WEBHOOK_BASE_PATH = "/api/v1/email/webhook";

/**
 * A mail forwarder posts each reply here. The surface verifies the signature; the sink registered
 * on it wakes the bot. Nothing reads a session — the signature is the whole credential.
 */
export function mountEmailWebhookRoutes(app: Hono, deps: { inboundEmail: InboundEmailSurface }) {
  app.all(`${EMAIL_WEBHOOK_BASE_PATH}/:provider`, async (c) => {
    const response = await deps.inboundEmail.handleWebhook(c.req.param("provider"), c.req.raw);
    if (!response) return c.json({ error: "Unknown provider" }, 404);
    return response;
  });
}

/**
 * A person's one-click opt-out. GET only confirms, because link scanners open every URL in an
 * email; mail clients POST (RFC 8058). No session: the signed link is the whole credential.
 */
export function emailOutreachUnsubscribeRoutes(deps: { prisma: PrismaClient; secret: string }) {
  const app = new Hono();
  app.get(EMAIL_UNSUBSCRIBE_PATH, () =>
    page(`<form method="post"><button type="submit">Stop emailing me</button></form>`),
  );
  app.post(EMAIL_UNSUBSCRIBE_PATH, async (c) => {
    const params = new URL(c.req.url).searchParams;
    const ok = await unsubscribeEmailContact(
      { prisma: deps.prisma },
      {
        contactId: params.get("contact") ?? "",
        token: params.get("token") ?? "",
        secret: deps.secret,
      },
    );
    return page(ok ? "You're unsubscribed." : "This link is not valid.", ok ? 200 : 400);
  });
  return app;
}

function page(content: string, status = 200): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>UniBot</title></head><body style="font-family: Arial, sans-serif; max-width: 480px; margin: 48px auto; padding: 0 24px">${content}</body></html>`,
    {
      status,
      headers: { "cache-control": "no-store", "content-type": "text/html; charset=utf-8" },
    },
  );
}
