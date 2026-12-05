# Day 2 evidence

Every line below was produced by a command run on the machine that holds the checkout, in the
order shown, after the Day 2 changes. Placeholders stand in for machine-specific paths; nothing
here identifies a person, a machine or an account.

`<DATA_DIR>` is the throwaway directory handed to the slice runner. `<NODE>` is the repository's
pinned Node build, placed first on `PATH` because the lockfile requires it.

## 1. Install and the untouched baseline

```
pnpm install --frozen-lockfile      exit 0
pnpm run check                      exit 0    Tasks: 22 successful, 22 total
```

The baseline was recorded before any Day 2 change, so the result in section 5 is comparable.

## 2. The slice, run through the documented command

```
pnpm --filter @unibot/api day2:slice <DATA_DIR>
```

The runner boots the API in-process (`WAKEUP_DRIVER=memory`, `SANDBOX_PROVIDER=fake`,
`AGENT_RUNTIME=scripted`), signs up a throwaway user, creates a bot, sends one message, waits for
the run to settle, approves the artifact, and prints what actually exists. Milestone lines from
the run:

```
0.4s app up
2.1s signed up
2.4s bot <bot id>
2.8s message sent; waiting for the run
4.2s 1 artifact row(s)
4.2s deliverable before approval: no
4.3s approved by <user id> at <timestamp>
4.3s persisted approval read back: <same timestamp>
ARTIFACT result.txt text/plain rowSize=61 bytesOnDisk=61 file=<DATA_DIR>/artifacts/<space>/<id>
```

Read that as the four claims it is making, in order: the run finished (`run.finished run.outcome=
completed` appears in the same process log), the artifact row exists, its bytes are on disk, and
the approval was written and read back from the database rather than echoed from the request.

## 3. The artifact is real

```
size on disk      61 bytes
first bytes       41 74 74 61 63 68 20 61 20 6e 6f 74 65 20 74 6f     ("Attach a note to")
sha256            3F69C574FAF85AD3661C97456F432FD98513A2C7CE21BEF714C633B0E9ACA046
```

Independent filesystem listing of the run's data directory:

```
<DATA_DIR>/artifacts/<space id>/<artifact id>     61
```

One row, one file, non-zero bytes. The file's content is the message text the scripted runtime
was handed, which is what that runtime is specified to write; this proves the artifact path, not
model output.

## 4. The gate, proven by state rather than assertion

Same run, before and after the approval call:

```
deliverable before approval      no      (deliveryApprovedAt is null on the row)
artifacts/approve               returns the approving user id and an ISO timestamp
read back from the database     the same ISO timestamp, so it persisted
```

The approval RPC is tenant-scoped: it updates only a row whose `spaceId` and `userId` match the
caller, so approving someone else's artifact is not possible. The offline unit test
(`apps/api/src/artifacts-approval.test.ts`, four cases) covers the unscoped-attempt case and the
first-approval-wins behaviour.

## 5. Tests

```
tsc --noEmit, @unibot/api                                     exit 0
vitest run artifacts-approval + artifacts                    27 passed (27)
pnpm run check, whole repository                              see below
```

Every protected RPC family is also enumerated in
`packages/testkit/src/authorization.test.ts`, a compile-time exhaustive list that fails the build
when a route is added without an unauthenticated-rejection case. Adding `artifacts/approve` broke
that build until the route was listed, which is the guard working as intended.

## What this evidence does not cover

- No real model was called. The artifact path is proven; answer quality is not.
- The web UI was not clicked by a human. The status and the approval were read over the same RPC
  the UI calls.
- Desktop and mobile were not run.
- One machine, one Windows console, one local Postgres.