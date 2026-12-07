#!/usr/bin/env node
// Spawn a watched service with stdin ignored.
//
// tsx watch listens on stdin for its press-Return-to-restart shortcut. Under turbo on Windows that
// inherited handle never delivers and never closes, and the watched service then never reaches its
// entrypoint: no output, no port, no error. These services are non-interactive, so nothing is lost.
// The redirect lives here rather than in the dev scripts because `< NUL` and `< /dev/null` differ.
//
// The service runs under `scripts/dev-ts-loader.mjs`: one TypeScript compiler in the process, not
// a second one resolving every import tsx has already resolved.
import { spawn } from "node:child_process";

const service = process.argv.slice(2);
const child = spawn(
  process.execPath,
  ["--disable-warning=ExperimentalWarning", "--import", new URL("./dev-ts-loader.mjs", import.meta.url).href, ...service],
  { stdio: ["ignore", "inherit", "inherit"] },
);

const onSigint = () => child.kill("SIGINT");
const onSigterm = () => child.kill("SIGTERM");
process.on("SIGINT", onSigint);
process.on("SIGTERM", onSigterm);

child.on("exit", (code, signal) => {
  process.off("SIGINT", onSigint);
  process.off("SIGTERM", onSigterm);
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
