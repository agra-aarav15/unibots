This is a fork of [Rakazo](https://github.com/elie222/rakazo).

# UniBot

![UniBot](docs/readme-hero.png)

## What I changed from Rakazo

- Renamed the project to UniBot and added a UniBot hero image.
- Removed five upstream workflows that did not work in this fork: `model-catalog-bump`, `publish-playwright-report`, `release-desktop`, `review-bot` and `weekly-dependencies`, plus `OPENCODE_PLAN.md`.
- Removed three tests that pinned those removed workflows.

## What I ran on this fork

- `pnpm install --frozen-lockfile` — exit 0. Node 24 must be 24.15.0 or newer: the `engines.node` floor is `^24.15.0` to match `jsdom@30.1.3`.
- `pnpm run check` — exit 0, 22 tasks successful.
- `pnpm --filter @unibot/api day2:slice <DATA_DIR>` — boots the API in-process with the scripted runtime and fake sandbox, signs up a throwaway user, creates a bot, sends one message, writes one artifact, approves it, and reads the approval back from Postgres.
- `artifacts-approval` (4 cases) and `artifacts` tests — 27 passed.

The full trace is in [docs/DAY2-EVIDENCE.md](docs/DAY2-EVIDENCE.md), and the scope and gaps are in [docs/DAY2-SLICE.md](docs/DAY2-SLICE.md). This proves the artifact and approval path only. No real model was called, the web UI was not clicked through, and the desktop and mobile apps were not run.

## Releases

Desktop app (v0.4.4) and the Android APK `unibots.apk` are attached to the [v0.4.4 release](https://github.com/agra-aarav15/unibots/releases/tag/v0.4.4). The older [android release](https://github.com/agra-aarav15/unibots/releases/tag/android) still has the same APK.

## Upstream features and docs

The long feature list, stack, quick start, self-hosting guides and development commands are upstream Rakazo material. See the [upstream Rakazo README](https://github.com/elie222/rakazo#readme) for all of it.

## License

UniBot is licensed under the [Apache License 2.0](./LICENSE).
