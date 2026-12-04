# Codex kickoff prompt — Field Atlas

Put this file and **exploration-game-build-blueprint.md** in the application repository. Open Codex in that repository and give it this instruction:

> Read `codex-kickoff-prompt.md` and `exploration-game-build-blueprint.md`. Use the blueprint as the product and architecture specification. Execute the kickoff milestone in the repository and verify the result.

---

## Assignment

Build Field Atlas, a mobile exploration game for iOS and Android. The map starts entirely covered in fog. Players deliberately start a walk. Credible device location reveals private H3 cells. Covered areas remain visually blank. The same account sees its discoveries again after sign-in. A walk may continue with the app backgrounded or the screen locked when device settings and the OS permit it. Durable capture and resumable sync preserve progress through a temporary loss of network.

The product roadmap continues with XP and equippable titles, proportional terrain material grants, a touch-driven 3D workshop with two animated hands, and asynchronous territory claims, chat, craft contests and alliances. Use the companion blueprint for the complete working rules, interaction design, data and API boundaries, release gates and sources. This milestone is **the Phase 0 harness and the first working Stage 1 slice**. Leave Stages 2–5 for their own milestones.

## Start from the repository

Read applicable repository instructions, inspect the existing implementation and preserve useful conventions. In an empty repo, create the smallest working monorepo from the blueprint. Use Flutter for the app and first-party Swift/Kotlin capture adapters for real location. Use a TypeScript/NestJS API, PostgreSQL with PostGIS and a pinned H3 library. Provide Docker Compose for local backend dependencies. Use a local OIDC issuer and two deterministic fixture accounts through the normal authenticated path. Make production settings reject the fixture issuer and disable the synthetic capture path. Keep credentials out of the repository.

Use a small original synthetic district with two parks, a pond, buildings and several adjoining H3 cells. Choose H3 resolution 10. Write deterministic fixture traces from generated geometry and times. The fixture renderer must work without a vendor token. Keep the interface ready for the official Mapbox Flutter SDK and the blueprint's positive-reveal rendering strategy. If a Mapbox token is available for development, test a custom style with an extruded building and shoreline under fog. Preserve attribution. Show renderer-specific status and keep the fixture runnable with zero map credentials.

## Implement in this order

1. **Scaffold and run.** Add local setup and repeatable commands for migrations, data seeding, API startup, and mobile launch. Create an authenticated fog-map home screen, walk controls and basic account settings. Keep the map playable and uncluttered. If the environment has only one runnable mobile target, maintain both source targets and record exactly which one was verified.
2. **Implement the actual discovery path.** Add session leases, device binding, consent epoch and ordered ingestion. Persist discoveries under a unique player/cell key. Apply blueprint validation, movement threshold, candidate stability and durability rules. Use an explicit elapsed-time test clock. Reject stale or implausible data without stalling a contiguous batch. Ensure retry after a lost response cannot change progress twice. Add viewport snapshots, a cursor-based sync path and a clear recovery for expired cursors.
3. **Wire end to end.** Start an authenticated session from the mobile Explore screen. Run a local fixture walk through the same sample contract and server validators used by native capture. Keep the map fogged until confirmation. Display first reveal, later reveals, offline pending, reconnect, and end states. Save confirmed discoveries on-device and restore them from the server after local state is cleared. Keep status and storage separated by account.
4. **Exercise the background integration through the app or a dedicated internal harness.** Create Swift Core Location and Kotlin foreground-service lifecycle paths with explicit start, pause/end, permission handling, visible status, encrypted queue write and sync-on-return. Keep native capture independent of Flutter rendering. Validate device APIs against the deployment targets. Where signing, SDKs or a physical device are absent, finish the runnable fixture and contract tests, list the specific missing prerequisite, and provide the exact device test steps and expected evidence. Never represent simulator replay as proof of lock-screen tracking.
5. **Verify and document.** Run builds and tests available in this environment. Include real PostgreSQL integration coverage for session ordering, offline replay, idempotency and account isolation. Supply screenshot or recording evidence when UI tooling is available. Record assumptions, exact commands, tested device/simulator and SDK environment, remaining gates and known failures in the README or a short QA note. Keep the development fixtures out of normal release builds.

## Definition of done for the kickoff milestone

- A new fixture player signs in and sees fog with no revealed roads, buildings, water, labels or territory.
- A complete ordered test walk reveals one cell and then at least one more, through the server's normal validation path. A stationary jitter trace, invalid accuracy, a gap and a jump produce no false reveal. A camera pan changes viewport only.
- The same walk can queue through an offline interval, then retry the exact same upload. The expected unique cells appear once. Batches with a sequence gap recover deterministically. An expired or revoked session cannot publish new progress.
- A second player gets independent discoveries. A first player who signs in again gets their server-backed state. Cache contents and screenshots show no bleed between accounts.
- Stop and permission changes have visible states, and the queue stops accepting fresh captures. Where hardware is available, collect evidence for iOS and Android home/lock, foreground return, permission withdrawal, offline replay and user stop. Mark physical behavior pending on every untested target.
- A developer can start the fixture flow from a fresh checkout using documented commands. No production cloud resources, store submissions, public messages or privileged location rollout are required for this milestone.

If part of the hardware or provider track is blocked, continue on the fixture and backend track and report which acceptance criteria remain unverified. On completion, summarize what works, the relevant files, test results, decisions made and the first remaining release gate.

