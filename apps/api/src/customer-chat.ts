import {
  CUSTOMER_CHAT_LINK_UNKNOWN,
  CUSTOMER_CHAT_RATE_LIMITED,
  linkForCustomerChatToken,
  listCustomerChatMessages,
  newVisitorId,
  sendCustomerChatMessage,
} from "@unibot/adapters";
import type { PrismaClient, ThreadEvents } from "@unibot/db";
import { runAsSystem } from "@unibot/db";
import { getLogger } from "@unibot/logging";
import { Hono } from "hono";

/** Where the visitor's browser keeps its place in the chat. Path-scoped to this page. */
export const CUSTOMER_CHAT_COOKIE = "unibot_customer_chat";
const COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365;

export interface CustomerChatRouteDeps {
  prisma: PrismaClient;
  events: Pick<ThreadEvents, "sendUserMessage">;
  /** Secure cookies only where the page is actually served over https. */
  secureCookies: boolean;
}

function visitorIdFrom(header: string | undefined): string | undefined {
  const match = header?.match(
    new RegExp(`(?:^|;\\s*)${CUSTOMER_CHAT_COOKIE}=([A-Za-z0-9_-]{10,64})`),
  );
  return match?.[1];
}

function setVisitorCookie(secure: boolean) {
  return (visitorId: string) =>
    `${CUSTOMER_CHAT_COOKIE}=${visitorId}; Path=/api/v1/customer-chat; HttpOnly; SameSite=Lax; Max-Age=${COOKIE_MAX_AGE_SECONDS}${secure ? "; Secure" : ""}`;
}

/**
 * The public page a customer talks to a bot on, and the two calls the page makes. Nothing here
 * reads a session: the link token is the whole credential, it names one bot, and a visitor only
 * ever sees their own conversation.
 */
export function customerChatRoutes(deps: CustomerChatRouteDeps) {
  const app = new Hono();
  const cookie = setVisitorCookie(deps.secureCookies);
  const chat = { prisma: deps.prisma, events: deps.events };
  const noStore = { "cache-control": "no-store" } as const;

  app.get("/api/v1/customer-chat/:token", async (c) => {
    const link = await linkForCustomerChatToken({ prisma: deps.prisma }, c.req.param("token"));
    if (!link) return c.body(null, 404);
    const bot = await runAsSystem("serve a public customer chat page", () =>
      deps.prisma.bot.findUnique({
        where: { id: link.botId },
        select: { name: true, color: true },
      }),
    );
    const visitorId = visitorIdFrom(c.req.header("cookie")) ?? newVisitorId();
    c.header("set-cookie", cookie(visitorId));
    c.header("content-type", "text/html; charset=utf-8");
    for (const [name, value] of Object.entries(noStore)) c.header(name, value);
    return c.body(
      customerChatPage({
        botName: bot?.name ?? "Assistant",
        botColor: bot?.color,
        token: c.req.param("token"),
      }),
    );
  });

  app.get("/api/v1/customer-chat/:token/messages", async (c) => {
    const visitorId = visitorIdFrom(c.req.header("cookie"));
    if (!visitorId) return c.json({ error: "Open the chat page first." }, 400, noStore);
    // -1 means the page has shown nothing yet; a thread's first message is sequence 0.
    const after = Number(c.req.query("after") ?? -1);
    const result = await listCustomerChatMessages(chat, {
      token: c.req.param("token"),
      visitorId,
      after: Number.isFinite(after) ? after : -1,
    });
    if ("error" in result) return c.json(result, 404, noStore);
    return c.json(result, 200, noStore);
  });

  app.post("/api/v1/customer-chat/:token/messages", async (c) => {
    const visitorId = visitorIdFrom(c.req.header("cookie"));
    if (!visitorId) return c.json({ error: "Open the chat page first." }, 400, noStore);
    const body = (await c.req.json().catch(() => null)) as { text?: unknown } | null;
    const result = await sendCustomerChatMessage(chat, {
      token: c.req.param("token"),
      visitorId,
      text: typeof body?.text === "string" ? body.text : "",
    });
    if ("error" in result) {
      const status =
        result.error === CUSTOMER_CHAT_LINK_UNKNOWN
          ? 404
          : result.error === CUSTOMER_CHAT_RATE_LIMITED
            ? 429
            : 400;
      if (status !== 429)
        getLogger().warn("customer chat message refused", { reason: result.error });
      return c.json(result, status, noStore);
    }
    return c.json({ ok: true as const, seq: result.seq }, 200, noStore);
  });

  return app;
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (character) => {
    const map: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return map[character] ?? character;
  });
}

/** Only a plain hex colour may reach an inline style; anything else falls back to the brand. */
function accentColor(value: string | undefined): string {
  return value && /^#[0-9a-fA-F]{6}$/.test(value) ? value : "#db2777";
}

/**
 * A page with no build step, no session and no external requests: it talks to the two calls
 * above and nothing else. The bot's own colour is the only accent, as in the app.
 */
function customerChatPage(input: { botName: string; botColor?: string; token: string }) {
  const name = escapeHtml(input.botName);
  const accent = accentColor(input.botColor);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex">
<title>${name}</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #fdfdfd;
    --surface: #ffffff;
    --bot: #f2f2f2;
    --ink: #1c1c1c;
    --muted: #6f7073;
    --line: #00000014;
    --field: #ffffff;
    --accent: ${accent};
    --customer: #1c1c1c;
    --customer-ink: #ffffff;
    --shadow: 0 12px 40px -18px rgba(0, 0, 0, .22);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #121212;
      --surface: #181818;
      --bot: #232323;
      --ink: #f4f4f4;
      --muted: #9a9a9e;
      --line: #ffffff1f;
      --field: #1d1d1d;
      --customer: #f4f4f4;
      --customer-ink: #151515;
      --shadow: 0 18px 50px -20px rgba(0, 0, 0, .8);
    }
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--ink);
    font: 15px/1.5 "Inter Tight Variable", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
    display: flex;
    justify-content: center;
  }
  .app {
    width: 100%;
    max-width: 780px;
    height: 100dvh;
    display: flex;
    flex-direction: column;
    background: var(--surface);
    box-shadow: var(--shadow);
    padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
  }
  header {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 16px 20px;
    border-bottom: 1px solid var(--line);
    backdrop-filter: blur(8px);
  }
  .orb {
    width: 38px;
    height: 38px;
    border-radius: 50%;
    flex: none;
    background:
      radial-gradient(120% 120% at 25% 15%, color-mix(in srgb, var(--accent) 55%, #ffffff) 0%, transparent 55%),
      linear-gradient(150deg, var(--accent), color-mix(in srgb, var(--accent) 45%, #111111));
    box-shadow: inset 0 0 0 1px #ffffff2e, 0 4px 14px -6px var(--accent);
  }
  .who { min-width: 0; display: flex; flex-direction: column; gap: 1px; }
  header strong {
    font-size: 15px;
    font-weight: 600;
    letter-spacing: -0.01em;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .status { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--muted); }
  .status i {
    width: 6px; height: 6px; border-radius: 50%;
    background: var(--accent);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 22%, transparent);
  }
  #log {
    flex: 1;
    overflow-y: auto;
    padding: 22px 20px 8px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    scroll-behavior: smooth;
    overscroll-behavior: contain;
  }
  .turn {
    max-width: min(80%, 34rem);
    padding: 10px 14px;
    border-radius: 18px;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    animation: rise .22s cubic-bezier(.22,.61,.36,1) both;
  }
  .bot {
    align-self: flex-start;
    background: var(--bot);
    border-bottom-left-radius: 6px;
  }
  .customer {
    align-self: flex-end;
    background: var(--customer);
    color: var(--customer-ink);
    border-bottom-right-radius: 6px;
  }
  @keyframes rise { from { opacity: 0; transform: translateY(6px); } }
  .empty {
    margin: auto;
    text-align: center;
    max-width: 320px;
    padding: 12px 0 24px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 12px;
  }
  .empty .orb { width: 56px; height: 56px; }
  .empty h1 { margin: 0; font-size: 19px; font-weight: 600; letter-spacing: -0.015em; }
  .empty p { margin: 0; font-size: 13.5px; line-height: 1.55; color: var(--muted); }
  .typing {
    align-self: flex-start;
    display: inline-flex;
    gap: 4px;
    padding: 13px 15px;
    border-radius: 18px;
    border-bottom-left-radius: 6px;
    background: var(--bot);
  }
  .typing span {
    width: 6px; height: 6px; border-radius: 50%;
    background: var(--muted);
    animation: blink 1.2s infinite ease-in-out;
  }
  .typing span:nth-child(2) { animation-delay: .15s; }
  .typing span:nth-child(3) { animation-delay: .3s; }
  @keyframes blink { 0%, 60%, 100% { opacity: .28; transform: translateY(0); } 30% { opacity: 1; transform: translateY(-2px); } }
  .notice {
    align-self: center;
    max-width: 92%;
    text-align: center;
    font-size: 12.5px;
    color: var(--muted);
    padding: 6px 10px;
  }
  .error {
    margin: 0 16px 4px;
    border: 1px solid var(--line);
    border-radius: 12px;
    padding: 9px 12px;
    font-size: 13px;
    color: var(--ink);
    background: color-mix(in srgb, #d92d20 10%, transparent);
  }
  .error[hidden] { display: none; }
  form {
    display: flex;
    align-items: flex-end;
    gap: 10px;
    padding: 10px 14px calc(6px + env(safe-area-inset-bottom));
    border-top: 1px solid var(--line);
  }
  textarea {
    flex: 1;
    resize: none;
    max-height: 160px;
    min-height: 44px;
    padding: 11px 15px;
    border-radius: 22px;
    font: inherit;
    color: inherit;
    background: var(--field);
    border: 1px solid var(--line);
    outline: none;
    transition: border-color .15s ease, box-shadow .15s ease;
  }
  textarea:focus-visible {
    border-color: color-mix(in srgb, var(--accent) 60%, transparent);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 18%, transparent);
  }
  button {
    flex: none;
    width: 44px;
    height: 44px;
    border: 0;
    border-radius: 50%;
    display: grid;
    place-items: center;
    color: var(--customer-ink);
    background: var(--customer);
    transition: transform .12s ease, opacity .12s ease;
  }
  button:active:not(:disabled) { transform: scale(.94); }
  button:disabled { opacity: .4; }
  button svg { width: 19px; height: 19px; }
  .disclaimer {
    margin: 0;
    padding: 0 16px calc(8px + env(safe-area-inset-bottom));
    text-align: center;
    font-size: 11.5px;
    color: var(--muted);
  }
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { animation: none !important; transition: none !important; }
    #log { scroll-behavior: auto; }
  }
</style>
</head>
<body>
<div class="app">
  <header>
    <div class="orb" aria-hidden="true"></div>
    <div class="who"><strong>${name}</strong><span class="status"><i aria-hidden="true"></i>AI assistant</span></div>
  </header>
  <main id="log" role="log" aria-live="polite" aria-label="Conversation"></main>
  <div id="error" class="error" role="alert" hidden></div>
  <form id="composer" autocomplete="off">
    <textarea id="text" rows="1" maxlength="2000" placeholder="Write a message..." aria-label="Message"></textarea>
    <button id="send" type="submit" aria-label="Send">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></svg>
    </button>
  </form>
  <p class="disclaimer">Replies are written by an AI assistant. Do not send card numbers, OTPs, or passwords.</p>
</div>
<script>
(function () {
  // A relative "messages" would resolve against the token itself and drop it, so every call is
  // built from the page's own path.
  var base = window.location.pathname;
  while (base.length > 1 && base.charAt(base.length - 1) === "/") base = base.slice(0, -1);
  var log = document.getElementById("log");
  var form = document.getElementById("composer");
  var box = document.getElementById("text");
  var send = document.getElementById("send");
  var errorBox = document.getElementById("error");
  // A thread's first message is sequence 0, and nothing has been shown yet.
  var after = -1;
  var waiting = false;
  var typing = null;
  var empty = null;
  var pollTimer = null;
  var typingSince = 0;

  function atBottom() { return log.scrollHeight - log.scrollTop - log.clientHeight < 80; }
  function scroll(force) {
    if (force || atBottom()) log.scrollTop = log.scrollHeight;
  }
  function clearEmpty() {
    if (empty) { empty.remove(); empty = null; }
  }
  function showEmpty() {
    if (empty || log.children.length) return;
    empty = document.createElement("div");
    empty.className = "empty";
    var orb = document.createElement("div");
    orb.className = "orb";
    var h = document.createElement("h1");
    h.textContent = "Say hello";
    var p = document.createElement("p");
    p.textContent = "Ask a question, describe what you need, or tell us what you are looking for. A real person can read this conversation.";
    empty.appendChild(orb);
    empty.appendChild(h);
    empty.appendChild(p);
    log.appendChild(empty);
  }
  function turn(role, text, at) {
    clearEmpty();
    var line = document.createElement("div");
    line.className = "turn " + role;
    if (at) {
      line.title = new Date(at).toLocaleString();
      line.dataset.at = at;
    }
    line.textContent = text;
    var nearBottom = atBottom();
    log.appendChild(line);
    scroll(nearBottom);
    return line;
  }
  function notice(text) {
    clearEmpty();
    var line = document.createElement("div");
    line.className = "notice";
    line.textContent = text;
    log.appendChild(line);
  }
  function showError(text) {
    errorBox.textContent = text;
    errorBox.hidden = false;
  }
  function hideError() { errorBox.hidden = true; }
  function think(on) {
    if (on && !typing) {
      typingSince = Date.now();
      typing = document.createElement("div");
      typing.className = "typing";
      typing.setAttribute("aria-label", "Writing a reply");
      for (var i = 0; i < 3; i += 1) typing.appendChild(document.createElement("span"));
      log.appendChild(typing);
      scroll(true);
    }
    if (!on && typing) { typing.remove(); typing = null; }
  }
  function grow() {
    box.style.height = "auto";
    box.style.height = Math.min(box.scrollHeight, 160) + "px";
  }
  function setWaiting(on) {
    waiting = on;
    send.disabled = on || !box.value.trim();
  }

  function poll() {
    window.clearTimeout(pollTimer);
    fetch(base + "/messages?after=" + after, { headers: { accept: "application/json" } })
      .then(function (response) {
        if (!response.ok) throw new Error("HTTP " + response.status);
        return response.json();
      })
      .then(function (data) {
        hideError();
        var found = (data && data.messages) || [];
        for (var index = 0; index < found.length; index += 1) {
          var message = found[index];
          if (message.seq > after) after = message.seq;
          if (message.role === "bot") think(false);
          turn(message.role, message.text, message.at);
        }
        if (typing && Date.now() - typingSince > 90000) think(false);
        pollTimer = window.setTimeout(poll, found.length ? 700 : 1800);
      })
      .catch(function () {
        showError("Reconnecting...");
        pollTimer = window.setTimeout(poll, 4000);
      });
  }

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    var text = box.value.trim();
    if (!text || waiting) return;
    hideError();
    setWaiting(true);
    var bubble = turn("customer", text);
    think(true);
    fetch(base + "/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: text })
    })
      .then(function (response) {
        return response.json().then(function (data) { return { ok: response.ok, data: data }; });
      })
      .then(function (result) {
        if (!result.ok) {
          think(false);
          bubble.remove();
          showError((result.data && result.data.error) || "That did not send. Try again.");
          return;
        }
        box.value = "";
        grow();
      })
      .catch(function () {
        think(false);
        bubble.remove();
        showError("That did not send. Check the connection and try again.");
      })
      .finally(function () {
        setWaiting(false);
        box.focus();
        pollTimer = window.setTimeout(poll, 400);
      });
  });
  box.addEventListener("input", function () { grow(); send.disabled = waiting || !box.value.trim(); });
  box.addEventListener("keydown", function (event) {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      form.requestSubmit();
    }
  });
  showEmpty();
  send.disabled = true;
  poll();
})();
</script>
</body>
</html>`;
}
