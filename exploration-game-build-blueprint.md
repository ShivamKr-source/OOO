# Exploration game build blueprint

**Product brief for design, engineering, QA, and a Codex implementation agent**  
Working title **Field Atlas**. Pilot city, product name, visual assets, and account provider branding are open decisions. Numeric game rules and operating targets below are starting values for a closed pilot.

## 1. Product and feasibility

Field Atlas is a mobile exploration game for iOS and Android. A player signs in to a fog-covered city map, chooses **Start walk**, and discovers real places by moving through them. Their personal atlas persists across devices. The map gradually resembles a miniature landscaped model of the city, with visible water, green spaces, and buildings. Exploration earns XP and titles. On eligible walks, time spent near certain terrain earns materials. Players shape those materials in a 3D workshop and can later use their creations in optional territory contests and alliances.

| Feature | Feasibility and delivery decision |
| --- | --- |
| Personal fog-of-war map | Feasible. Use H3 cells as durable discovery keys, device fixes as evidence, and a separate renderer to draw discovered geography. |
| Screen-off exploration | Feasible during a deliberately started, clearly indicated walk. OS permission, interruptions, and battery policies determine delivery. Sync can catch up after reconnecting or returning to the app. Keep a foreground-only mode available for review and degraded operation. |
| Game-style city map | Feasible for a curated district. First ship a pitched map with painted water, extruded buildings, and approved map features. Add locally placed 3D models and more realistic elevation after proving correct fog at several pitches and device classes. A city-wide custom 3D world is a separate content and rendering investment. |
| XP, titles, and material grants | Feasible with server-side rules and idempotent ledgers. Terrain quality and safe public access require local curation. |
| Two-handed freeform crafting | Feasible with touch-driven animated hands and bounded sculpting. Any shape the player can form within the work volume can be saved. Detecting their physical hands with a camera is a separate interaction project. |
| Territory, messages, battles, alliances | Feasible as asynchronous game systems. A server settles virtual territory and permissions. Moderation and privacy controls gate public rollout. |

**Use device location for gameplay.** IP geolocation is too coarse for walking or hex boundaries. Use an OS permission prompt only after the player starts exploring. Let the player select the pilot area manually for orientation. Sign-in, prior discoveries, account settings, and offline craft drafts can work without a fresh location fix. [Apple Core Location configuration](https://developer.apple.com/documentation/corelocation/configuring-your-app-to-use-location-services) · [Android location permissions](https://developer.android.com/develop/sensors-and-location/location/permissions) · [MaxMind accuracy guidance](https://support.maxmind.com/knowledge-base/articles/maxmind-geolocation-coverage)

**Choose one walkable district before working at city scale.** Select a contiguous area with public paths, a park or wooded area, an accessible shoreline, and data for buildings. Add eligible rock terrain only where a suitable public trail exists. Set operating boundaries in configuration. A synthetic district supports CI and development before a real district is named.

## 2. Experience design

**Core loop.** Start a walk → see fog lift → earn a discovery and progress in the Journal → collect terrain materials → sculpt a keepsake → optionally share it or enter a contest. A quiet walk with the screen off should still feel complete when the player returns and sees a short field report.

### Screens and interaction

| Surface | Design and behavior |
| --- | --- |
| Welcome and sign-in | Briefly show the atlas fantasy. Sign in via a managed identity provider. Land directly on the fog map. Explain precise location in context immediately before the OS prompt. A permission denial leaves previously discovered areas and settings accessible. |
| Explore | Edge-to-edge map with a small tracking chip, recenter button, and bottom navigation. Dark slate fog, warm parchment UI, soft teal ponds, moss-green parks, and matte buildings. The first reveal uses a restrained dissolve and haptic. The optional 2D, north-up view preserves the same discoveries. |
| Walk controls | **Start**, **Pause**, and **End**. Convey finding a fix, recording, screen-off enabled, weak signal, outside pilot coverage, offline queue, permission revoked, session interrupted, and syncing. Pause stops capture and closes the current segment. Resume explicitly starts another. A small end-of-walk summary shows confirmed discoveries and pending uploads. |
| Journal | Map discoveries, earned and equipped titles, next title criteria, and a progress timeline. Avoid precise route history. Later add resource inventory with amount, terrain, and credited duration. |
| Workshop | Full-screen table with a material tray, two animated hands, focused tools, and a private craft gallery. Display save, validation, publishing, and material cost as explicit states. |
| Territory, inbox, and alliance | A parcel sheet inside Explore, then chat requests, challenges, and alliance invitations in a shared Inbox. Show what is at stake and the rules before acceptance. Keep location and discoveries out of social UI. |
| Settings | Tracking controls, permission explanations, privacy/export/deletion, accessibility, provider attribution, and content controls when social features ship. |

Show the player's own location puck only when permitted. Keep map hit testing, labels, roads, roofs, models, and shadows fog-aware. Use labeled icons and texture as well as color. Give every primary action an accessible label and standard native touch target. Provide a screen-reader summary of the current map view and progress, reduced motion, sound and haptics toggles, and a one-finger Workshop mode. Keep the map center clear. Use serif accents for title moments and legible sans-serif for controls. When the player is moving quickly, avoid action prompts and defer summaries until the app is next opened safely.

## 3. Stage 1 — The personal atlas

### Current platform plan

- **iOS.** Use first-party Swift Core Location integration with background Location capability. Start while visible after the player grants When In Use permission. Retain the background activity session for an active walk and let iOS show its indicator. Observe accuracy authorization changes. Use iOS 18 or later for the first native spike if using modern service sessions, then decide the supported minimum from device and distribution goals. [Apple background location](https://developer.apple.com/documentation/corelocation/handling-location-updates-in-the-background) · [Apple authorization behavior](https://developer.apple.com/documentation/CoreLocation/requesting-authorization-to-use-location-services)
- **Android.** Use Kotlin and the fused location provider. Start a `location` foreground service while the activity is visible. Show an ongoing system notification with an End action. Declare the service type and required permissions for the target API. Plan the pilot around this bounded session and foreground location permission. Google Play can review this use as background-equivalent even when the app uses a foreground service. Prepare the disclosure, review video and policy materials where applicable. [Android location permissions](https://developer.android.com/develop/sensors-and-location/location/permissions) · [Android service types](https://developer.android.com/develop/background-work/services/fgs/service-types#location) · [Google Play background location requirements](https://support.google.com/googleplay/android-developer/answer/9799150?hl=en)
- **Both.** Offer screen-off tracking as a clear choice at walk start, retain a visible stop control, and turn off capture on pause, end, sign-out, or permission withdrawal. Use platform lifecycle and authorization events to handle interruption. With approximate access, offer general orientation and prompt for precise access when the player attempts discovery. Show interrupted or stale state when appropriate after OS termination, user force-stop, or device reboot. The product promise is continued recording while the OS permits an enabled walk. Capture has no dependency on rendering or network availability once a walk starts.

### How a walk unlocks the map

1. Sign in. Load the account's discovered cells for the current view and the current discovery revision. A new account has an empty discovery set.
2. Start a walk online to obtain a server-issued session ID, account/device binding, consent epoch, server start reference, and a finite capture lease. For pilot, default to two hours. Offline recording works within that lease. A new walk after a lease ends starts when online.
3. Use a native sampler with an adaptive cadence. Start tests around one moving fix every 5–15 seconds and a lower expected cadence when idle. The OS controls actual delivery. Store source accuracy, monotonic elapsed time, and a capture timestamp along with the fix.
4. Establish a stable anchor from the first two quality fixes. Start with horizontal accuracy at or below 25 m and require the two anchor fixes to be within 30 m of each other. Evaluate a moving fix against the anchor using a starting displacement threshold of `max(30 m, anchorAccuracy + fixAccuracy)`. Establish the anchor once per capture segment. Preserve account discovery throughout pauses.
5. Convert plausible fixes to H3 on the server. After movement qualifies, confirm a candidate with two distinct qualifying fixes in the same cell, at least 5 seconds and at most 45 seconds apart. The first cell may be the anchor cell if the player genuinely moved within it. Subsequent cells use the same candidate stability rule. An implausible jump or inadequate accuracy resets candidate evidence. A long gap starts a fresh baseline for motion and resources. A larger accuracy reading or no fix leaves the last confirmed state intact.
6. Start with H3 resolution **10** for the pilot, averaging about 15,048 m² per hex globally. Compare resolution 11 on the same field traces before locking the first city. Tune thresholds on shaded paths, dense streets, and open parks. Pin resolution and rules per pilot version so a deploy never quietly re-keys existing progress. Store H3 IDs as strings in JSON. Use parent IDs only for grouping. Use observed fix evidence in the initial release, with zero gap filling. An H3 traversal path indicates grid adjacency and cannot establish a GPS route. [H3 cell statistics](https://h3geo.org/docs/core-library/restable/) · [H3 traversal API](https://h3geo.org/docs/api/traversal/)
7. The authoritative transaction inserts the first discovery for `(playerId, cellId)`, updates the player's revision, and records the resulting change. Later stages create XP and the relevant outbox events in that same transaction. The map refreshes via the upload receipt or account sync. Keep the region fogged until confirmed in the first release and show pending count while offline. Offline players can browse previously synced areas and see offline walk status.
8. When the app is backgrounded, the native component captures to its durable queue without running the 3D view. Upload opportunistically when allowed, and drain on foreground/reconnect. Progress surfaces on next render. Stop timers and dispose of maps and Workshop rendering when appropriate for the app lifecycle.

### Capture and sync invariants

- Capture queue rows are ordered by `(sessionId, sequence)`. Allocate the next sequence and commit the row atomically. Queue capacity is bounded, with a visible recording pause if it fills. Store encrypted data in app-private storage using OS-backed key management and keep the queue out of device backups. Delete rows on durable acknowledgement, age limit, or local privacy reset. Avoid plaintext diagnostic logs and coordinate-bearing crash payloads.
- Post contiguous batches, pilot maximum 100 samples and a byte cap. Server validates authenticated player, device binding, consent epoch, lease, coordinate range, accuracy, clock sanity, and plausible movement. Raw timestamps are approximate device evidence. Use elapsed time within a device segment, cross-check it with lease and server receipt, and cut intervals across reboots or clock anomalies. Classify results as confirmed, valid without a change, consumed but rejected, or already processed. Keep a durable contiguous watermark per session. A gap returns the expected sequence. Transient failure leaves rows queued. Permanent invalid rows consume a sequence with a reason so later good samples can proceed.
- A retry of an acknowledged sequence cannot create another discovery or award. One reward-eligible session lease per account. A second device receives a clear conflict and can start when the first ends or expires. Do not allow time to be paid again by starting a new lease with old captures. Upload grace is 24 hours after capture in the pilot. Pause/end stops locally immediately and allows valid previously queued captures to sync; preserve order when closing a segment. Privacy withdrawal, sign-out with queue discard, and deletion require immediate local stop and discard. Revocation or deletion on the account invalidates the server epoch so stale uploads cannot resurrect progress.
- Cache private map state by account, pilot, style version, and viewport. Sync bounded snapshots with `asOfRevision`; apply deltas after that revision, update local cursor transactionally, and resnapshot if the cursor expired. Allow repeated delivery. Clear account cache on sign-out or account change. Treat snapshot, delta, and map-feature authorization as account-scoped even if some underlying geography is publicly available.

### Mapping and 3D

Use the official Mapbox Maps SDK for Flutter behind a small renderer interface. Start from a custom, geography-free slate background with no standard roads, labels, terrain or landmarks. Ingest a small licensed or synthetic dataset. Preprocess geography by cell, clipping road, park, water and footprint geometry at reveal edges, using point membership for labels and props. First serve bounded GeoJSON for discovered cells in the viewport. Keep visual fog and public basemap data separate from private progress. Add revealed ground, painted ponds, tree clusters and extruded buildings in a pitched camera. Use simplified geometry at lower zoom. Retain provider attribution over fog. [Mapbox Flutter Maps SDK](https://docs.mapbox.com/flutter/maps/guides/) · [Mapbox layer types and order](https://docs.mapbox.com/flutter/maps/guides/styles/work-with-layers/) · [Mapbox attribution](https://docs.mapbox.com/help/dive-deeper/attribution/)

Try an original low-poly landmark and pond in the rendering spike. Test placement, clipping, label order, hit testing, edge shadows, bearing, pitch, offline cache, and low graphics. A plain fog polygon over a terrain style can draw below labels. Enable deeper elevation and models when the positive-reveal rule holds on both devices. Add approved models wholly within revealed geometry or gate them on the set of cells they occupy. Keep map downloads bounded, SDK terms and telemetry documented, and everything needed for the synthetic fixture under local control. For scale, consider generic licensed tiles, simplified geometry and vector tiles after measuring payload and draw costs. [Mapbox 3D models](https://docs.mapbox.com/style-spec/guides/using-3d-models/) · [Mapbox offline maps](https://docs.mapbox.com/help/dive-deeper/mobile-offline/) · [PostGIS vector tiles](https://postgis.net/docs/ST_AsMVT.html)

**Stage 1 acceptance.** Two accounts begin independently in fog. A real walk reveals the first cell, then successive cells. The same account can sign in again and see the same discovery set. Standing still, panning, weak GPS, and a simulated jump award zero discoveries. An already started walk can collect data through home/lock on supported real devices. Reconnecting drains the queue and retries without duplicate discoveries. Stop or permission revocation ends capture. A reset of app state still restores server-confirmed progress. Screenshot tests prove no geography bleeds through fog in supported render modes.

## 4. Stages 2 and 3 — Progression and resources

### XP and titles

Start with **10 XP per first unique cell**, and three cumulative titles: **Beginner** at first discovery, **Explorer** at 100 XP, and **Trailblazer** at 500 XP. They are tuning values. Give the player an equip action in the Journal. Title definitions and awards have stable identifiers. A player who crosses multiple thresholds in one upload earns every newly eligible title. Increment the XP balance and create the award record only when the unique discovery insert succeeds. Use unique keys for title unlocks and reward ledger entries. Version thresholds and grant sources. Apply rule changes prospectively and make any explicit reprocessing idempotent.

Acceptance includes offline catch-up, repeated visits, simultaneous valid uploads, an exact threshold, a threshold jump, cosmetic equip/unequip, and retry after a committed transaction whose response was lost. The UI shows what earned XP and the next title criterion.

### Terrain resources

Curate versioned eligible polygons and paths. Derive candidates from licensed land-cover, water polygons, elevation or slope data, and local park and trail information. Precompute candidate zones per H3 bucket and resolve precise eligible geometry in PostGIS. Keep display assets, classification, and reward rules independently versioned. Satellite land cover can be out of date. Human-reviewed public access and exclusions take priority. Unknown terrain can still be explored. Offer water at well-marked public shore paths and rock on eligible rocky trails so nobody needs to enter water or climb for a resource. [ESA WorldCover](https://esa-worldcover.org/en/data-access) · [Overture Base data](https://docs.overturemaps.org/guides/base/) · [Copernicus DEM](https://documentation.dataspace.copernicus.eu/Data/Others/CCM.html) · [PostGIS spatial intersection](https://postgis.net/docs/ST_Intersects.html)

| Verified terrain | Grant |
| --- | --- |
| Public wooded park or trail | Wood |
| Public shoreline route or boardwalk | Water |
| Approved rocky trail | Rock |
| Unknown, disputed, excluded or ordinary urban area | Exploration credit, no special material |

- Evaluate only consecutive usable fixes in the same segment after movement is established. Start with a maximum 45-second interval. Credit time only when both fixes and their accuracy margins resolve to the same eligible zone and the short segment is inside it. Apply exclusions first, then explicit zone priority. Treat equal-priority overlaps, ambiguous fixes, and boundary crossings as uncredited in the pilot. Base grants on captured interval time.
- Start at **one whole unit per 60 credited seconds** per resource. Persist integer credited time in milliseconds per player and resource and mint one unit per 60,000 unconverted milliseconds. Apply caps before conversion. Start with a two-minute stationary credit cap per continuous eligible visit and 30 credited minutes across resources per UTC day. Reset stationary credit only on a credible move to a new visit. Split accepted intervals at UTC midnight. A late upload uses the quota still available for its capture day. Retain enough non-location ledger metadata to detect repeated or overlapping intervals. Keep balance, carry and ledger changes transactional.
- Example. Two batches each contribute 30 verified seconds to the same woodland account. The first carries 30 and the second mints one wood. A tunnel between accepted fixes never contributes the elapsed minutes. A later woodland visit can continue from the player's current carry. Show the material, qualifying duration, and a brief reason when a reward is pending or unavailable.
- Use a versioned allowlist, publish a terrain correction workflow, and let operators disable resource earning in a zone. Respect provider licenses and attribution at ingest and display. A classification dataset is evidence about land cover and still requires validation of public access.

**Stage 3 acceptance.** Public woods, shoreline, rock, overlapping zones, mixed accuracy, stationary dwell, UTC cap rollover, clock drift, and multi-batch carry all exercise explicit fixtures. Replaying or racing batches leaves every balance and fractional carry unchanged.

## 5. Stage 4 — Workshop and craft inventory

Build a separate, lazily loaded 3D scene. The player selects wood or stone, places a blank on the table, and shapes it. Add water-based mixing and molds after the first sculpting loop works. Use a turning stool view angled toward the work surface. A dominant hand carries the tool to the contact point and the support hand braces or rotates the piece. Provide mirrored hands and a reduced-motion option that keeps tool feedback. Use original low-poly GLB models for the hands, table props, and tools.

| Interaction | Control |
| --- | --- |
| Sculpt | Select Add, Carve, or Smooth. Drag over the workpiece. Raycast to the surface, snap to the editable volume, and preview brush size. |
| Rotate and zoom | Explicit Rotate mode for drag orbit, with rotate buttons as a one-finger alternative. Pinch zooms the camera. Taking a second contact during a stroke ends or cancels that stroke consistently. |
| Change material or tool | Tap a readable drawer control. Display cost before saving a craft. Hold-to-repeat or step-based placement can support users who cannot drag continuously. |
| Edit history | Undo/redo at stroke boundaries. Autosave a dated local draft after each complete stroke. Resume safely after interruption. |
| Save and share | Finalize a private immutable craft. Sharing requires a distinct deliberate action and applicable moderation. A saved craft stays owned by its creator. |

**Implementation.** Start with a fixed 48 × 48 × 48 signed-distance volume for one object, basic primitive blanks, and three bounded brushes. Build a deterministic TypeScript package shared by the app's Workshop bundle and the backend worker. Use integer grid coordinates and fixed-point updates, clamp all parameters, and define stroke ordering, rasterization, tie rounding, and smoothing input from a pre-stroke snapshot. Persist `formatVersion`, material, primitive, bounded operation list, and checkpoints. A draft is editable state. A finalized craft version includes a canonical shape hash and generator/rules version. Benchmark a maximum of 500 brush operations, a compressed input size cap, and a preview mesh budget before committing those limits for players.

Use Three.js in a full-screen Flutter WebView with the bundled local scene and assets, subject to a device spike for WebGL2 support, memory, touch latency, lifecycle recovery, and accessibility. Use a narrow, schema-validated bridge for draft state, scene controls, and preview events. Restrict navigation and asset loads to the bundled origin. Keep identity, network calls, rewards and inventory in the Flutter/API layers. Maintain the editing data format if the renderer later moves to a native scene. Benchmark low-graphics settings, background/restore, and GL context loss. [Flutter WebView package](https://pub.dev/packages/webview_flutter) · [Three.js WebGLRenderer](https://threejs.org/docs/pages/WebGLRenderer.html) · [Khronos glTF registry](https://registry.khronos.org/glTF/)

**Finalization.** Post an idempotent finalize request that pins the draft version and recipe. A worker checks size, count, bounds, and material, then replays operations and validates resulting volume and mesh budgets. Apply execution and memory limits. Generate a sanitized mesh and thumbnail from trusted data, with no external URLs or arbitrary uploads. Write to a private temporary/content-addressed object location. In a single DB transaction, lock the inventory balance, check material, debit the recipe cost, create the immutable craft version, and mark the job complete. Only committed versions may be read. Garbage collect unreferenced objects from failed jobs. A retry returns the prior job/result. An insufficient balance keeps the draft editable. Pilot recipe example is two wood for a wooden sculpture or two rock for a stone sculpture, pinned by recipe version. Future water-enabled molds may consume a documented material recipe.

**Stage 4 acceptance.** Sculpt, rotate, undo, restart, restore, finalize, and re-open a version on both platforms. An identical operation stream has the same authoritative shape hash under test on mobile and server. Stale edits, oversized strokes, unsupported versions and tampered finalization requests are rejected with recoverable messages. Concurrent finalize requests cannot overspend. Measure responsiveness on the lower-tier supported device and test the accessible controls. Private crafts are invisible to another account.

## 6. Stage 5 — Territory, chat, contests, and alliances

### Territories and visiting

Territory is a virtual game rule over curated public parcels. Each parcel contains a small set of immutable, explicitly eligible base H3 subplots. Assign each subplot at most one owner. Validate geography against public-access rules, exclusions, and pilot coverage. Use exact eligible place geometry when checking visits. Keep existing territories affected by source corrections recoverable through moderator actions.

A qualified recent visit grants a short-lived server eligibility record for the player and parcel. For the pilot, require two validated fixes in the eligible geometry, with the second uploaded within 15 minutes. Eligibility lasts 24 hours from that fix and can be earned on a repeat visit. A player can use it from a safe place afterward. Simply entering a parcel causes no exposure of the visit. Unlock claiming at **500 XP**, with one active initiated claim per account and an operator-configurable cooldown before another claim. Claim a disclosed set of eligible unowned subplots, with a fixed cap. Lifetime XP is cumulative. Validate threshold, recent eligibility, exclusions, and current ownership inside the claim transaction. A territory sheet can list the proprietor's chosen public alias and virtual bounds under their visibility settings. Private trails and real-time player positions remain inaccessible to opponents.

### Connect

Send a chat request from the parcel sheet. Open text chat only after acceptance. Enforce membership and block lists on every send and read, including on the socket if introduced. Use durable messages, paginated history, opaque notification payloads and idempotent sends. Include rate limits, report, mute, and block from inside the chat. Start with text only, with image and location attachments excluded from the first social release. Account deletion and moderation takedowns have defined behavior for previously sent messages and appeals.

### Craft battle

1. **Proposed.** Challenger selects an eligible parcel and sees the specific contest and one eligible boundary subplot at stake. A proposal has an expiration. The defender gets a quiet inbox item and can decline.
2. **Accepted.** Both players explicitly opt into the contest rules, submission window, and possible transfer. Snapshot the affected ownership versions and choose a versioned theme. Reject self-matches, blocked users, repeat farming and overlapping contests for the same staked subplot.
3. **Locked.** Each player selects one eligible immutable craft version they own or are authorized to use. Both submissions are hidden until lock. Lock both versions, relevant permissions and the rubric atomically when the final valid submission is made. A submission that lost permission before lock must be replaced. No fixed location or simultaneous presence is required for a submission.
4. **Settled.** A worker computes a deterministic score. Example theme is a bridge silhouette, with **60 points** from voxel silhouette intersection-over-union against a named target, **25** for meeting the dimensional band, and **15** for the material/volume budget of an eligible submission. Document axes, scale, rounding and exact rules in the versioned rubric. This scores a known challenge constraint while freeform craft is available in the workshop. A higher challenger score can transfer the agreed subplot. A defender win, tie, decline, or expiry keeps ownership. Lock the row during settlement, verify the version and eligibility, and settle once. If the subplot changed before settlement, close as canceled and record the reason. The rest of the original territory stays with the defender. Keep score details and the outcome auditable.
5. **Expired or canceled.** Apply server deadlines, cancellation on account deletion or verified abuse, and an appeal route for moderation. Match state updates and notification jobs can be retried. A wrong-state or stale write returns a conflict.

### Alliance

An alliance starts with invitation and acceptance. A craft owner manually adds specific immutable craft versions to the alliance pool. A member receives a use grant for eligible matches, bounded by role, membership and optional expiry. No inventory is transferred. Free editing remains with the owner. Revocation or departure blocks new submissions and invalidates selections before lock. A locked match uses the recorded version unless moderation requires removing it. Handle concurrent invitation acceptance, membership removal, grant revocation and match lock in transactions.

**Stage 5 acceptance.** Competing claims produce one owner. Replayed settlement produces one result and at most one transfer. Test tie, expiration, stale ownership, block enforcement, revoked loans, an account deleting during a match, and two players exploring the same area without seeing each other's personal map. Validate report handling, moderation staffing, removal and appeal before enabling public sharing and text chat. [Apple App Review Guidelines, including user-generated content](https://developer.apple.com/app-store/review/guidelines/) · [Google Play user-generated content policy](https://support.google.com/googleplay/android-developer/answer/9876937?hl=en)

## 7. System design

### Technology and boundaries

| Area | Proposed starting choice |
| --- | --- |
| Mobile | Flutter and Dart for navigation, UI, consent, upload orchestration and local discovery cache. Swift and Kotlin location components own background capture and the durable queue so capture works independently of the Flutter view. Use typed platform channels for commands and status. Keep one owner for each queue. |
| Map | Official Mapbox Flutter SDK and an original custom style. A deterministic fixture renderer supports credential-free development and automated visual tests. Real-device Mapbox tests are a separate acceptance gate. |
| Workshop | TypeScript, Vite, Three.js and bundled assets. Shared deterministic craft engine available to the server. Full-screen scene on demand. |
| Service | TypeScript and NestJS modular monolith with REST, versioned OpenAPI, and one separately runnable worker using the same modules. Modules own write access to their tables. Introduce separate services only when measured resource contention or ownership requires them. |
| Data and delivery | PostgreSQL with PostGIS, H3 library pinned to a compatible version, transactional outbox, and private object storage for craft assets. Static licensed content can use a CDN. Keep account data out of shared caches. |
| Identity and infrastructure | Managed OIDC using hosted sign-in with authorization code and PKCE. Reference production option is Cognito, ECS Fargate, RDS PostgreSQL/PostGIS, S3, and centralized secrets and logs. Use Docker Compose for local DB/API/worker and a local OIDC issuer. Keep cloud project and deployment decisions explicit. [AWS Cognito PKCE](https://docs.aws.amazon.com/cognito/latest/developerguide/using-pkce-in-authorization-code.html) |

```mermaid
flowchart LR
    OS["iOS Core Location / Android location service"] --> Q["Encrypted native capture queue"]
    Q --> M["Flutter exploration and sync"]
    M --> R["Private map renderer"]
    M --> W["Local 3D workshop"]
    M --> API["REST API"]
    I["OIDC identity provider"] --- M
    API --> DB[("PostgreSQL / PostGIS")]
    DB --> B["Outbox and job worker"]
    B --> DB
    B --> S[("Private craft object storage")]
    B --> P["Opt-in push notifications"]
    G["Versioned terrain and map data"] --> DB
```

Mobile starts and stops capture and provides feedback. The API is authoritative for discoveries, XP, inventory, craft existence, ownership and social rights. The map reads discovery entitlements and displays them. The worker handles craft validation, push delivery, deletion, curation jobs and scheduled challenge expiry/settlement. Use permanent outbox event IDs and idempotent consumers, DB-backed job leases and retries with bounded backoff. Keep location coordinates out of ordinary outbox payloads. Start with polling/sync for the map and Inbox. Add sockets only for a measured chat requirement, with REST as the recovery path.

### Storage model

| Domain | Important records and constraints |
| --- | --- |
| Identity | `players` with unique IdP subject, settings and `consent_epoch`; `devices`; a protected `deletion_jobs`/tombstone record for old-subject replay and disaster recovery. |
| Exploration | `walk_sessions` with account, device, lease, rules version, status, sequence watermark and evaluator checkpoint; short-lived encrypted `location_evidence`; `discovered_cells` unique on player+H3; monotonic `discovery_changes` per account with time-limited deltas. |
| Geography | `pilot_regions`, `map_features`, `terrain_zones`, `exclusion_zones` with versions and spatial indexes. `parcel_defs` pairs immutable subplots with their current approved eligibility. |
| Economy | Append-only `xp_ledger` and `inventory_ledger` with unique source keys; `player_progress`; `player_titles`; per-resource carry/balance; credited time counters and source IDs prevent repeated computation. Positive or compensating ledger events support correction. |
| Craft | `crafts`, immutable `craft_versions`, `craft_jobs` with unique request key and payload fingerprint, access grants and private asset keys. |
| Social | `parcel_ownership` unique by subplot with version; `challenges`, `challenge_submissions`, unique settlement event; `alliances`, `memberships`, `craft_use_grants`; `threads`, `thread_members`, `messages`, `blocks`, `reports`, `moderation_actions`. |
| Reliability | `outbox`, operation idempotency, job deadline and lease bookkeeping, audit events without raw coordinates. |

Use UTC on the server and store geometry SRID and coordinate ordering explicitly. GeoJSON uses longitude, latitude; H3 library calls should use a tested adapter for latitude and longitude order. Use database constraints plus transactions for invariants. Lock affected resources in stable order for multi-row changes. An asynchronous worker failure must never leave a debit, ownership change, or job marked complete by itself. Use row locks and unique source keys as correctness boundaries. [PostgreSQL row locks](https://www.postgresql.org/docs/current/explicit-locking.html) · [PostgreSQL insert and conflict behavior](https://www.postgresql.org/docs/current/sql-insert.html)

### API contract outline

| Endpoint | Contract |
| --- | --- |
| `GET /v1/me`, `GET /v1/pilots` | Profile, consent state and supported areas. Store location permission itself on device. |
| `POST /v1/walks`, `POST /v1/walks/{id}/end` | Idempotent start or close. Return lease timing, session and version. Ordered close specifies last queued sequence. Server enforces capture deadlines and grace independently. |
| `POST /v1/walks/{id}/samples:batch` | Body has `schemaVersion`, ordered samples with `seq`, `capturedAt`, `elapsedMs`, `lat`, `lng`, `horizontalAccuracyM` and supported source metadata. Server binds the authenticated account and checks the session. Response includes watermark, rejection summaries and latest discovery revision. Gaps return a conflict with expected sequence. |
| `GET /v1/exploration/cells?pilot=&bbox=`, `GET /v1/exploration/changes?cursor=` | Bounded snapshot and paginated delta for the signed-in account. Use bbox/zoom bounds and pagination. Return `asOfRevision` and a stable continuation token, or a cursor-expired error with recovery. |
| `GET /v1/map/features?pilot=&bbox=&zoom=` | Private response containing display geography for confirmed eligible cells in the view. Style/data versions and discovery revision drive cache invalidation. |
| `GET /v1/progress`, `PUT /v1/profile/equipped-title`, `GET /v1/inventory` | Return accepted XP, reason-coded grants, earned titles and balance. Validate ownership when equipping. |
| `POST /v1/crafts:finalize`, `GET /v1/craft-jobs/{id}`, `GET /v1/crafts` | Start a replay and finalize job with an idempotency key, poll its state and list authorized crafts. Filter private versions and use time-limited asset URLs or authenticated access. |
| `GET /v1/parcels`, `POST /v1/parcels/{id}/claim`, `POST /v1/challenges` | Expose curated parcel view subject to fog and privacy. Mutations enforce scoped eligibility, version checks, unique idempotency and game rules. Add explicit accept/submit/cancel, alliance, chat and report routes as those features ship. |
| `POST /v1/privacy/location:withdraw`, `POST /v1/account:delete` | Withdrawal invalidates capture authorization. Deletion revokes sessions and starts an audited purge workflow. Support exports and a web deletion entry for the Android store submission. |

API details belong in generated OpenAPI and contract tests. Mutations use server-derived identity and require an idempotency key where meaningful. For a repeated key with a different payload, return conflict. Version cursor and error formats; pair stable machine-readable error codes with accessible user-facing copy. Use bounded retries on network errors and rate limits. Maintain older mobile client compatibility through additive changes or explicit API deprecation. Store only coarse aggregate operational metrics.

### Repository outline

```text
apps/mobile/          Flutter iOS and Android app and native location adapters
apps/workshop/        Bundled browser-based 3D workshop
services/api/         NestJS domain modules, REST entry, worker entry
packages/contracts/   OpenAPI schema and generated types/clients or generation config
packages/craft-core/  Deterministic edit and scoring algorithms when Stage 4 begins
tools/geodata/        Reproducible pilot import/curation and attribution manifest
fixtures/             Synthetic geometry, device traces, and test vectors
infra/                Local Compose, deployment definitions when needed
docs/                 Architecture decisions, QA matrices, runbooks and release notes
```

Create directories when their features begin. Capture identity/provider selection, H3 resolution, location lifecycle, data retention, and fog renderer in architecture decision records. Keep one command to boot the local backend and one per supported platform to run the simulator or emulator. Provide tooling that creates test players, clears fixture progress, and replays synthetic walks in development.

## 8. Privacy, reliability, and release operations

**Location data.** Keep collection tied to the active walk. Persist only the evidence and evaluator checkpoints required for capture validation. Protect them in a restricted encrypted store and start with a live retention maximum of 24 hours after processing. Document bounded backup retention and verify evidence expiry also applies on a restore. Keep only private discovered cells, application state, and aggregate ledger facts afterward. Cut an interval on missing evidence or a long gap. Raw and derived data have separate deletion paths, including cache and storage artifacts. A restored backup must replay deletions and epoch invalidations before serving traffic. Restrict support to minimum data access with a reason and audit trail. Use TLS, encryption at rest, secrets management and least-privilege roles. Log request IDs, counts, timings and reason codes. Exclude coordinates, stable map cells, paths, authorization tokens and message contents from routine logs and analytics.

**Screen lock and sync.** Test that the queue and SQLite sidecar files stay protected and writable while the device is locked after first unlock. Keep a dedicated Keychain key with first-unlock accessibility on iOS when needed for capture. Keep unrelated credentials under stricter access settings. If credentials are unavailable while locked, defer network upload until available. On account change, cancel native listeners and prevent any stale worker from sending using the next account's credentials. [Apple Keychain accessibility](https://developer.apple.com/documentation/security/restricting-keychain-item-accessibility) · [Apple first-unlock file protection](https://developer.apple.com/documentation/foundation/fileprotectiontype/completeuntilfirstuserauthentication)

**Trust and public access.** Add a report and removal flow for places, users, messages and crafts. Keep eligibility opaque to other users, protect account-scoped endpoints with authorization tests, and require operator MFA and auditable administrative actions. Treat implausible motion, repeated competitive outcomes and unsupported source signals as reasons to hold or reject awards. Avoid incentives to trespass, enter water, visit at a particular hour or confront a player. Prepare retention and data-use disclosures, store demos, direct deletion paths, dataset notices and SDK telemetry disclosures. Store policies vary by use and target. Google Play weighs walking-game background access during review, so keep a foreground-only feature flag and a release plan. [Apple App Review Guidelines](https://developer.apple.com/app-store/review/guidelines/) · [Google Play background permissions](https://support.google.com/googleplay/android-developer/answer/9799150?hl=en) · [Google Play account deletion](https://support.google.com/googleplay/android-developer/answer/13327111?hl=en) · [OpenStreetMap attribution guidelines](https://osmfoundation.org/wiki/Licence/Attribution_Guidelines)

**Operations.** Separate development, staging and production. CI runs formatting, type checks, dependency and secret checks, DB migrations in an ephemeral PostGIS instance, deterministic traces and API tests. Ship signed mobile builds to internal TestFlight and Play testing first. Use gradual rollout and independent kill switches for screen-off capture, terrain zones, sharing, claims, chat, and contests. Use additive migrations and rehearse restores. Alert on upload backlog, reject reasons, sequence gap rate, worker delay, API errors, award drift and moderation queue aging. Define owners for incidents and review store submissions before public launch. Set initial service targets of 99.5% monthly availability for core API during pilot, with a production target of 99.9%, backup recovery point within 15 minutes, and restore within four hours once measured in staging.

**Capacity example.** 10,000 daily explorers × 20 minutes × one fix per 10 seconds yields **1.2 million fixes/day**. With 500 simultaneously moving explorers, budget around 50 fixes/second before reconnect bursts. Test 150 fixes/second sustained plus a reconnect burst and representative map viewport traffic. Track DB writes and I/O, payload size, row growth and queue delay. Use bounded batches, indexes, precomputed clipped features, and evidence TTL first. Introduce partitioning, generic tiles, a queue service, or more workers when bottlenecks are measured. Use provider cost calculators with expected map-active users, storage/egress, database compute, telemetry volume, moderation headcount and asset production. Review both monthly cost and per-launch district data/QA effort. [Mapbox pricing](https://www.mapbox.com/pricing)

**Testing matrix.**

| Test case | Expected evidence |
| --- | --- |
| First and repeat walks | Synthetic truth traces plus public field routes. Measure time to first reveal, missed cells and false reveals. Start with a median under two minutes on usable outdoor routes. |
| Locked devices and stale permissions | Recent and lower-tier Android devices and representative iPhones. Cover lock, app switch, user stop, force-stop, reboot, low power, denied/reduced precision, revoked permission and network loss. Verify explicit status and bounded capture. |
| Battery and rendering | Repeat 60-minute walks with tracking on and off. Record battery and heat on matched devices; start with a target of at most five additional percentage points per hour on tested devices, then adjust based on evidence. Target 30 fps during normal map and sculpt interactions on the designated lower-tier device. Test low-memory recovery. |
| Data correctness | Retries before and after commit, reordered batches, overlapping leases, timezone boundaries, source version changes, simultaneous claims, revoked grants, and account isolation. |
| Visual and accessibility | Fog at supported camera modes and zoom, shoreline boundaries, no leaked labels or props, tracking copy, touch target sizing, screen reader and reduced motion. |
| Privacy and moderation | Capture stop, deletion, stale batch rejection, restore rehearsal, audit trail, login switch, report/block/takedown, cancellation of a compromised contest. |

## 9. Delivery plan and release gates

Assume three engineers with mobile, backend/geospatial and 3D experience, plus part-time design, QA and operations. Ranges estimate focused implementation weeks per stage. Field testing, approvals, terrain licensing and moderation can move the schedule. Work may overlap after a stage's dependencies are stable. Stage 1 is the minimum usable product. Release Stages 1 and 2 together if the first-walk experience benefits from progression. Keep later features behind flags until their gates pass.

| Phase | Work | Exit gate | Planning range |
| --- | --- | --- | --- |
| 0. De-risk | Test native screen-off sampling, encrypted queue, H3 resolution and 3D fog with fixture geometry on both physical platforms. Review store path and provider terms. Start licensed data selection and the visual system. | Recorded device results, a working foreground fallback, isolated test harness, and a pilot scope decision. | 1–2 weeks |
| 1. Explore | Sign-in, session lifecycle, offline replay, first and repeat discovery, personal map sync, original map style, permission states, settings and early telemetry. | A real user completes and recovers a walk on iOS and Android, with correctly isolated maps. | 5–8 weeks |
| 2. Progress | XP, titles, journal and activity summary. | Ledger replay, cross-device consistency and meaningful first-walk payoff. | 2–3 weeks |
| 3. Gather | Data import/curation, safe-zone validation, resource eligibility and inventory. | Field-checked grants and repeatable time accounting. | 3–5 weeks |
| 4. Craft | Scene and device spike, sculpting, save/finalize, gallery and limited sharing tests. | Responsive two-hand interaction, deterministic shape replay, stable draft recovery and inventory consistency. | 6–10 weeks |
| 5. Social | Claims, inbox, opt-in chat, alliances, craft contests, moderation workflows and controlled pilot. | Concurrency, privacy, moderation and rollback exercises complete. | 8–12 weeks |
| Public release | Performance hardening, store materials, operations readiness and rollout. | Store path confirmed, recovery drilled, monitoring and staffed moderation in place. | 3–5 weeks |

Day-one work should produce one walking vertical slice from a small synthetic district and two fixture accounts. Add a native field-test harness early. A founder can supply the city, store accounts, provider credentials, and branding later without blocking that slice. Leave production deployments, public store submissions and public multiplayer rollout as separate milestones. The companion **Codex kickoff prompt** converts the first milestone into concrete implementation instructions.

