# Day 2 vertical slice

One honest path through UniBot, from a message to a file on disk, with every hop named.
This document is a trace of the code as it exists, not a plan. Where something is missing it says
so and names the gap.

## Scope

In scope: one input, one job record, one worker execution, one artifact written to disk, the
status readable over the API the web app uses, and one human approval step before the artifact
counts as deliverable.

Out of scope, deliberately: billing, payouts, sign-up polish, marketing pages, voice, computer
streaming, mobile, and anything that needs a paid provider key.

## The one job type

`run.continue` is the only background job that produces an artifact, so it is the slice. The
handler map that registers it is `createBackgroundJobHandlers()` in
`packages/adapters/src/background-job-handlers.ts`; it also carries the other sixteen job types
(`email.deliver`, `messaging.deliver`, `routine.wakeup`, `computer.update`, `purchase.poll`, and
so on), all of which are tenant-scoped.

## The path, hop by hop

1. Input. `POST /rpc/threads/send` (contract in `packages/contracts/src/rpc.ts`, handler in
   `apps/api/src/content.ts`). The user's message is stored on the thread.
2. Job record. Sending writes a `runs` row and publishes a `run.continue` job through the
   `JobPublisher`. Which publisher is used depends on `WAKEUP_DRIVER`:
   `graphile` in production, `memory` when the API process is also the worker. The in-memory
   queue is constructed in `apps/api/src/app.ts` where the driver is read, and the handlers are
   wired a few hundred lines below it.
3. Worker executes. `run.continue` calls `continueRun()` in `packages/adapters/src/executor.ts`.
   It takes a lease with a fence (`where: { id, status: "running", leaseOwner, leaseFence }`), so
   two processes cannot run the same run.
4. The agent turn. `AGENT_RUNTIME` selects the runtime. `scripted`
   (`packages/adapters/src/scripted-runtime.ts`) turns a prompt into a fixed tool sequence, which
   is what makes this slice deterministic and offline. Its `attach` branch maps
   "attach ... to the thread" onto `write_file` followed by `attach_file`; a prompt it does not
   recognise still writes and attaches `notes/result.txt`.
5. The tools. `write_file` and `attach_file` are registered in
   `packages/adapters/src/builtin-tools.ts`. A `write_file` needs a computer, so the run asks for
   one; with `SANDBOX_PROVIDER=fake` that is the in-process fake, and the run log records
   `computer.requested` and `computer.provisioned`.
6. Artifact written. `attach_file` reaches `attachWorkspaceFileToThread()`
   (`packages/adapters/src/thread-artifacts.ts`), which calls `artifacts.put()`
   (`packages/adapters/src/artifacts.ts`). The local store writes bytes to
   `<DATA_DIR>/artifacts/<spaceId>/<id>`, seals them with the space content key unless
   `CONTENT_ENCRYPTION=off`, then a transaction inserts the `artifacts` row and appends the
   message block that shows the file in the thread.
7. Status readable. `POST /rpc/threads/get` returns the thread snapshot: messages, their blocks
   (including the artifact block), and the current run with its status. That is the same call the
   web app makes, so the status the slice prints is the status the UI shows.
8. Approval. See the next section.

## The approval gate

Before this slice, an artifact was deliverable the moment it was written: the row had no notion
of a human decision, and nothing in the codebase used the word. The gate is therefore new state,
not new plumbing:

- `artifacts.deliveryApprovedAt` and `artifacts.deliveryApprovedBy` are nullable columns
  (additive, so the previous release keeps working during a rolling deploy).
- `artifacts/approve` is a tenant-scoped RPC: it can only approve a row in the caller's space and
  owned by the caller.
- An artifact with no `deliveryApprovedAt` is not deliverable. The slice prints both states so the
  difference is visible rather than asserted.

## The exact commands

From the repository root, with node from `.tools/` first on `PATH`:

```
pnpm install --frozen-lockfile
pnpm run check
pnpm --filter @unibot/api day2:slice <data dir>
```

The slice command boots the API in-process with `WAKEUP_DRIVER=memory`, `SANDBOX_PROVIDER=fake`
and `AGENT_RUNTIME=scripted`, signs up a throwaway user, creates a bot, sends the message that
triggers the attach branch, waits for the run to settle, approves the artifact over the RPC, and
then prints the artifact row next to the bytes actually present on disk. It exits non-zero unless
the run completed, the artifact row exists, its bytes are on disk, and the approval was persisted.

## What the trace found

- **There was no way to run the slice.** Nothing outside the test suite drove this path end to
  end; the attachment test needs `VERIFY_DATABASE=1` and a database, and no command existed for a
  person to run it. `apps/api/src/cli/day2-slice.ts` is that command.
- **Runs are visible, transcripts are not, to anything outside a tenant context.** `messages`,
  `threads` and `artifacts` carry row-level security policies. A plain SQL client sees zero rows
  in them while the API sees everything, which reads like data loss during debugging. Reads from
  inside a script must go through `runAsTenant()` or the named `runAsSystem()` escape hatch.
- **The default path is not scripted.** `AGENT_RUNTIME` in the environment decides, so a slice
  that wants determinism has to set it, and a run started without it goes to a real model.
- **Empty `artifacts` was the status quo.** Before this slice the development database held 955
  runs and no artifact at all, so "the pipeline works" was a claim that had not been exercised
  here.

## Not claimed

- The desktop and mobile surfaces were not run.
- No real model was called by the slice; the scripted runtime stands in for it, so this proves the
  artifact path, not answer quality.
- The web UI was not clicked through by a human; the status was read over the same RPC the UI
  uses.