import { createHmac, timingSafeEqual } from "node:crypto";
import type {
  AdapterDescriptor,
  InboundEmailMessage,
  InboundEmailPlatformDescriptor,
  InboundEmailSurface,
} from "@unibot/adapter-kit";
import { getLogger } from "@unibot/logging";
import { readBoundedText } from "./chat-sdk-surface.js";

/** Header a mail forwarder signs each webhook body with (HMAC-SHA256, hex). */
export const INBOUND_EMAIL_SIGNATURE_HEADER = "x-unibot-signature";
/** A body larger than this is rejected before it is parsed. */
export const INBOUND_EMAIL_MAX_BODY_BYTES = 256 * 1024;

export interface SignedInboundEmailConfig {
  /** The provider label the webhook path uses, e.g. "email". */
  provider: string;
  /** The shared secret both sides sign the raw body with. */
  secret: string;
  maxBodyBytes?: number;
}

/**
 * Inbound email from any forwarder: a mail service (Cloudflare Email Routing, a Mailgun route,
 * Resend, ...) or a small script the owner runs posts each message as JSON, signed with a shared
 * secret. UniBot itself is not reachable from the internet, so the forwarder bridges the gap, and
 * this surface only normalizes what it posts. Nothing here is vendor-specific; a different
 * provider is another surface behind the same interface.
 */
class SignedInboundEmailSurface implements InboundEmailSurface {
  private readonly maxBodyBytes: number;
  private sink: ((message: InboundEmailMessage) => Promise<void>) | null = null;

  constructor(private readonly config: SignedInboundEmailConfig) {
    if (!config.secret.trim())
      throw new Error("EMAIL_INBOUND_SECRET is required for inbound email");
    if (!config.provider.trim()) throw new Error("inbound email needs a provider name");
    this.maxBodyBytes = config.maxBodyBytes ?? INBOUND_EMAIL_MAX_BODY_BYTES;
  }

  describe(): AdapterDescriptor<{ providers: string[] }> {
    return {
      id: "email-inbound",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { providers: [this.config.provider] },
    };
  }

  platforms(): InboundEmailPlatformDescriptor[] {
    return [{ provider: this.config.provider }];
  }

  onInbound(sink: (message: InboundEmailMessage) => Promise<void>): void {
    this.sink = sink;
  }

  async handleWebhook(provider: string, request: Request): Promise<Response | null> {
    if (provider !== this.config.provider) return null;
    const declared = Number(request.headers.get("content-length") ?? 0);
    if (declared > this.maxBodyBytes) return new Response("Payload too large", { status: 413 });
    const body = await readBoundedText(request, this.maxBodyBytes);
    if (body === null) return new Response("Payload too large", { status: 413 });
    if (!this.verify(request.headers.get(INBOUND_EMAIL_SIGNATURE_HEADER), body))
      return new Response("Invalid signature", { status: 401 });
    const message = parseInboundEmail(body, this.config.provider);
    if (!message) return new Response("Bad payload", { status: 400 });
    if (this.sink) {
      try {
        await this.sink(message);
      } catch (error) {
        // A 5xx lets the forwarder retry; the downstream client nonce keeps a partial run safe.
        getLogger().error("inbound email handler failed", error);
        return new Response("Handler failed", { status: 500 });
      }
    }
    return new Response("ok", { status: 200 });
  }

  private verify(header: string | null, body: string): boolean {
    if (!header) return false;
    const provided = header.replace(/^sha256=/i, "").trim();
    const expected = createHmac("sha256", this.config.secret).update(body).digest("hex");
    const actual = Buffer.from(provided);
    const wanted = Buffer.from(expected);
    return actual.length === wanted.length && timingSafeEqual(actual, wanted);
  }
}

export function createSignedInboundEmailSurface(
  config: SignedInboundEmailConfig,
): InboundEmailSurface {
  return new SignedInboundEmailSurface(config);
}

/** One message as a forwarder posts it; unknown fields are ignored. */
interface InboundEmailPayload {
  id?: unknown;
  from?: unknown;
  to?: unknown;
  subject?: unknown;
  text?: unknown;
  html?: unknown;
  messageId?: unknown;
  message_id?: unknown;
  inReplyTo?: unknown;
  in_reply_to?: unknown;
  references?: unknown;
}

export function parseInboundEmail(body: string, provider: string): InboundEmailMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const record = value as InboundEmailPayload;
  const to = text(record.to);
  const sender = parseAddress(text(record.from));
  const messageId = stringOrNull(record.messageId) ?? stringOrNull(record.message_id);
  const providerEventId = stringOrNull(record.id) ?? messageId;
  const content = text(record.text) || stripHtml(text(record.html));
  // No sender, no destination, no body, or no stable id: nothing we can safely act on or dedupe.
  if (!sender || !to || !content || !providerEventId) return null;
  return {
    provider,
    providerEventId,
    from: sender.address,
    fromLabel: sender.label,
    to,
    subject: text(record.subject),
    text: content,
    messageId,
    inReplyTo: stringOrNull(record.inReplyTo) ?? stringOrNull(record.in_reply_to),
    references: stringList(record.references),
  };
}

/** `Name <addr@host>` or a bare address, as mail headers carry them. */
export function parseAddress(value: string): { address: string; label: string | null } | null {
  const angle = value.match(/<([^<>]+)>\s*$/);
  const raw = (angle?.[1] ?? value).trim().replace(/^mailto:/i, "");
  const address = raw.toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) return null;
  const before = angle ? value.slice(0, angle.index).trim().replace(/^"|"$/g, "").trim() : "";
  return { address, label: before || null };
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function stringOrNull(value: unknown): string | null {
  const found = text(value);
  return found || null;
}

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(text).filter(Boolean);
  const single = text(value);
  return single ? single.split(/\s+/).filter(Boolean) : [];
}

/** A forwarder that only has the HTML part still yields readable text. */
function stripHtml(value: string): string {
  if (!value) return "";
  return value
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#39;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
