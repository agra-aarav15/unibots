// `pnpm --filter @unibot/api day2:slice`: one real run, start to artifact on disk, with no
// model key and no Docker. It boots the API in-process with the in-memory job queue (so this
// process is also the worker), the fake sandbox and the scripted runtime, sends one message
// that makes the agent write a file and attach it, then prints the run status and the bytes
// the artifact store wrote under the data directory.
import { statSync } from "node:fs";
import path from "node:path";
import { loadRootEnv } from "@unibot/core/node/load-root-env";
import { runAsSystem } from "@unibot/db";
import { createApp } from "../app.js";
import { loadEnv } from "../env.js";

const ORIGIN = "http://127.0.0.1:5173";
const PROMPT = "Attach a note to the thread that says: Day 2 slice artifact.";
const TERMINAL = ["completed", "failed", "cancelled"];
const started = Date.now();

function step(message: string) {
  process.stdout.write(`${((Date.now() - started) / 1000).toFixed(1)}s ${message}\n`);
}

const dataDir = path.resolve(process.argv[2] ?? ".day2-slice");
loadRootEnv();
loadEnv();
step("env loaded");

step("creating app");
const handles = await createApp({
  dataDir,
  sandboxProvider: "fake",
  agentRuntime: "scripted",
  wakeupDriver: "memory",
});
step(`app up; data dir ${dataDir}`);

const app = handles.app;
async function rpc<T>(cookie: string, procedure: string, body: unknown = {}): Promise<T> {
  const response = await app.request(`/rpc/${procedure}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie, origin: ORIGIN },
    body: JSON.stringify({ json: body }),
  });
  const text = await response.text();
  let parsed: { json?: T; error?: { message?: string } };
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    throw new Error(`${procedure} ${response.status}: ${text.slice(0, 200)}`);
  }
  if (response.status >= 400 || parsed.error) {
    throw new Error(`${procedure} ${response.status}: ${parsed.error?.message ?? text.slice(0, 200)}`);
  }
  return parsed.json as T;
}

const signup = await app.request("/api/auth/sign-up/email", {
  method: "POST",
  headers: { "content-type": "application/json", origin: ORIGIN },
  body: JSON.stringify({
    email: `day2-slice-${Date.now()}@unibot.test`,
    password: "test-password-123",
    name: "Day 2",
  }),
});
if (signup.status >= 400) throw new Error(`sign-up ${signup.status}: ${await signup.text()}`);
const cookie = (signup.headers.getSetCookie?.() ?? [])
  .map((entry) => entry.split(";")[0])
  .join("; ");
step("signed up");

const bot = await rpc<{ id: string }>(cookie, "bots/create", {
  name: "Day 2",
  title: "Day 2",
  description: "",
  instructions: "",
  notifyOnFinish: false,
});
step(`bot ${bot.id}`);

await rpc(cookie, "threads/send", { botId: bot.id, text: PROMPT });
step("message sent; waiting for the run");

type Snapshot = { run?: { id: string; status: string } | null };
let snapshot: Snapshot | undefined;
for (let attempt = 0; attempt < 600; attempt++) {
  snapshot = await rpc<Snapshot>(cookie, "threads/get", { botId: bot.id });
  // A settled thread has no current run, and that also means the run is done.
  if (!snapshot.run || TERMINAL.includes(snapshot.run.status)) break;
  await new Promise((resolve) => setTimeout(resolve, 200));
}
const status = snapshot?.run?.status ?? "completed";
step(`run ${snapshot?.run?.id ?? "(settled)"} status ${status}`);

// A slice runner is not a tenant request, so reads go through the named system
// escape hatch the row-level security policies expect.
const artifacts = await runAsSystem("day 2 slice evidence", () =>
  handles.prisma.artifact.findMany({
    where: { botId: bot.id },
    select: { id: true, name: true, size: true, mimeType: true, storageKey: true, spaceId: true },
  }),
);
step(`${artifacts.length} artifact row(s)`);

// An artifact is deliverable only after a human approves it; before that the row has no
// approval timestamp at all, so the difference is observable rather than asserted.
const target = artifacts[0];
if (!target) {
  step("no artifact to approve");
  await handles.stop();
  process.exitCode = 1;
  process.exit();
}
const before = await runAsSystem("day 2 slice evidence", () =>
  handles.prisma.artifact.findFirst({
    where: { id: target.id },
    select: { deliveryApprovedAt: true, deliveryApprovedBy: true },
  }),
);
step(`deliverable before approval: ${before?.deliveryApprovedAt ? "yes" : "no"}`);
const approval = await rpc<{ id: string; deliveryApprovedAt: string; deliveryApprovedBy: string }>(
  cookie,
  "artifacts/approve",
  { id: target.id },
);
const after = await runAsSystem("day 2 slice evidence", () =>
  handles.prisma.artifact.findFirst({
    where: { id: target.id },
    select: { deliveryApprovedAt: true, deliveryApprovedBy: true },
  }),
);
step(`approved by ${approval.deliveryApprovedBy} at ${approval.deliveryApprovedAt}`);
step(`persisted approval read back: ${after?.deliveryApprovedAt?.toISOString() ?? "none"}`);

let bytesOnDisk = 0;
for (const artifact of artifacts) {
  const file = path.join(dataDir, "artifacts", artifact.spaceId, artifact.storageKey);
  let bytes = -1;
  try {
    bytes = statSync(file).size;
    bytesOnDisk += bytes;
  } catch {
    bytes = -1;
  }
  process.stdout.write(
    `ARTIFACT ${artifact.name} ${artifact.mimeType} rowSize=${artifact.size} bytesOnDisk=${bytes} file=${file}\n`,
  );
}

await handles.stop();
const approved = Boolean(after?.deliveryApprovedAt && after.deliveryApprovedBy);
process.exitCode =
  status === "completed" && artifacts.length > 0 && bytesOnDisk > 0 && approved ? 0 : 1;