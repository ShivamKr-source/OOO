# Working on Field Atlas

Read [README.md](README.md) to run the app, then [docs/agent-handoff.md](docs/agent-handoff.md) for the current architecture, invariants, and feature entry points. Read [the product blueprint](exploration-game-build-blueprint.md) for design intent and [the kickoff prompt](codex-kickoff-prompt.md) for the first milestone's acceptance criteria. The running implementation and its contracts describe what is available today.

## Where to work

- Use `apps/web` for the main React game. Use `apps/mobile` for Flutter, device permissions, and native capture.
- Keep authorization, walk validation, state changes, and terrain clipping in `services/api`. Schema changes belong in new numbered SQL migrations under `services/api/migrations`.
- Update the consumer and [OpenAPI contract](packages/contracts/openapi.json) when changing a public endpoint. Generate the contract with `npm --prefix services/api run contracts`.
- Keep workshop geometry deterministic across the browser and server. They share `packages/craft-core`.
- Use original synthetic data in `fixtures/` for repeatable tests. The Willowmere fixtures and development identity provider are for local development.

## What to preserve

- The signed token determines the account. Private cells, route evidence, and queued samples are scoped to that account. A repeated batch must preserve the confirmed count and rewards.
- A genuine walk must use the same capture, validation, confirmation, and rendering path exercised by tests. Camera movement only changes the viewport. Fixture keyboard walks submit simulated positions through the walk validator.
- Keep real-world provider queries coarse and preserve source attribution. Render map details only within the signed-in player's confirmed cells.
- Keep secrets, raw GPS samples, local database dumps, build output, and QA artifacts out of commits, fixtures, and logs. Use a separate test database for integration tests and fixture resets.

## Before handing off a change

Run `npm test` for issuer, evaluator, map-source, and browser logic. Run `npm --prefix apps/web run typecheck` and `npm run web:build` for web changes. Run `npm --prefix services/api run test:integration` with `TEST_DATABASE_URL` for API, schema, replay, privacy, economy, or social changes. For native changes, run `flutter analyze` and `flutter test` from `apps/mobile` and follow the [physical-device checklist](docs/stage-1-qa.md) where applicable.

Report which entry points you tested, how to retry the result, and whether any location or native-device checks remain. Treat browser geolocation simulation and a physical GPS walk as separate checks.
