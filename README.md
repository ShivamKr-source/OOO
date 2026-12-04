# Field Atlas

Field Atlas is an exploration and crafting game. Walk to reveal a private H3 atlas, earn titles and terrain materials, sculpt keepsakes in a 3D workshop, and join other explorers through territory, contests, alliances, and opt-in chat.

The browser app includes a self-contained Willowmere district and two local accounts. It uses the same authenticated NestJS and PostGIS discovery path as the Flutter app. Explore also has a real-world mode that draws nearby OpenStreetMap geography behind the private fog. Both modes work without a map token.

## Install and launch the web app

Install Git, Node.js **22.12 or newer** with npm, and Docker with Compose v2. Docker Desktop includes Compose on macOS and Windows. Start Docker before running the commands. On Windows, use a Bash shell such as Git Bash or WSL for the examples. The React app runs without a Flutter SDK or map token. [Git](https://git-scm.com/install/) · [Node.js](https://nodejs.org/en/download) · [Docker Compose](https://docs.docker.com/compose/install/)

```bash
git clone https://github.com/ShivamKr-source/OOO.git
cd OOO
npm run dev:up
npm --prefix apps/web ci
npm run web:build
npm run web:serve
```

Open [Field Atlas](http://localhost:8080/) and select **Sign in to explore → Ada Mercer**. Use the `localhost` URL listed here for the fixture sign-in. The hosted test-account chooser runs on port 8081. The API runs on 3000 and PostGIS binds to 54329. [API health](http://localhost:3000/v1/health)

`npm run dev:up` creates `.env.local` on first run, starts PostGIS and the API, applies migrations, and seeds Willowmere. Use `npm run web:dev` in place of the build and serve commands for hot reload. The built preview adds the offline app shell, including the workshop. If a port is already in use, stop the other service on that port before retrying. If the web page loads and sign-in fails, check `npm run dev:logs` and use the `localhost:8080` URL.

For another developer or an AI agent, start with [AGENTS.md](AGENTS.md) and [the architecture handoff](docs/agent-handoff.md).

To host the app on a stable HTTPS URL with automatic GitHub updates and persistent PostGIS, follow the [free phone pilot deployment guide](docs/deployment.md).

### Walk in the real world

1. Sign in and open **Explore → Real world → Start real walk**. Select **Start and load nearby map** and allow location in your browser and operating system.
2. Keep the tab visible and the laptop awake. The walk panel shows the reported location accuracy. Discovery needs 25 meters or better, a stable starting position, and repeated fixes after roughly 30–50 meters of movement.
3. Walk normally. Confirmed cells show available mapped forests, parks, rivers and other water, trails, roads, and buildings. Elevation contours show hills and mountain slopes where terrain data is available. When you cross into a new map area, use **Load map details** if the details are missing.
4. End the walk to stop capture. **Willowmere demo** lets you return to the synthetic district after the walk.

Open the browser app on localhost or HTTPS for location permissions. Laptops that report a broad or drifting position may fail the accuracy threshold. The app sends a coarse 0.05° area request to the map import service. Your walk fixes go to the authenticated Field Atlas API. The map uses published OpenStreetMap data and elevation tiles, with on-map attribution. Imports are user-initiated and cached. A map outage can leave the confirmed cells visible until details are available. [OpenFreeMap](https://openfreemap.org/quick_start/) · [Provider terms](https://openfreemap.org/tos/) · [Mapzen terrain tiles](https://registry.opendata.aws/terrain-tiles/)

Local development enables real-world mode by default. Set `FIELD_ATLAS_ENABLE_REAL_WORLD=false` to disable it. Production requires `FIELD_ATLAS_ENABLE_REAL_WORLD=true` and a managed or self-hosted data source appropriate for its traffic. `FIELD_ATLAS_OVERPASS_URL` configures an optional HTTPS Overpass source.

### Open a temporary phone preview

The phone preview uses a trusted HTTPS address that also works on cellular. It creates a separate PostGIS database and a fresh passphrase each time it starts. It expires after 12 hours.

With the web, API, and issuer dependencies installed, run the following in one terminal using [Cloudflare's `cloudflared` utility](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/):

```bash
cloudflared tunnel --no-autoupdate --url http://127.0.0.1:8091
```

In another terminal, use the HTTPS origin printed by `cloudflared` and a local PostgreSQL maintenance URL for a role that can create databases, roles, and PostGIS extensions. The port below matches the Compose database:

```bash
set -a
source .env.local
set +a
ATLAS_PHONE_ORIGIN=https://YOUR-HOST.trycloudflare.com \
ATLAS_PHONE_POSTGRES_URL="postgresql://field_atlas:${POSTGRES_PASSWORD}@127.0.0.1:54329/postgres" \
npm run web:phone-preview
```

Open the printed link on your phone in Safari or Chrome. Choose **Sign in to explore** and enter the printed passphrase. In **Explore**, tap **Start real walk**, then **Start and load nearby map**. Allow precise location, wait for an accuracy of 25 m or better, and walk across the fog. Keep the browser visible and the phone unlocked. Tap **End walk** when finished. The host needs to stay online and awake. Press Ctrl+C in both terminals when finished. The separate preview database stays on the host.

### Play the district

1. Select **Sign in to explore** and choose **Ada Mercer**. A fresh account starts with a fog-covered atlas.
2. In **Willowmere demo**, choose **Start keyboard walk**. Hold **W**, **A**, **S**, or **D** to move north, west, south, or east. Hold **D** from the starting point for an easy first route. The marker moves as you hold a key. The demo clock runs at 2×, and cells reveal as the simulated fixes reach the normal game validator.
   To try scripted replay, choose **Replay demo walk** and **Replay first steps**. Simulate offline, replay the remaining steps, reconnect, retry, and end the walk. A fresh account reaches three confirmed cells, and retry preserves that count.
3. Select **Replay a gathering walk** to earn wood, water, and rock along validated fixture paths. Open **Journal** to equip an earned title and view inventory.
4. In **Workshop**, select a blank and material, sculpt it, and choose **Save private piece**. You can reopen the saved version, create a new immutable version, or explicitly share a piece in the gallery.
5. For a two-account session, open a separate browser profile or private window and sign in as **Rowan Ellis**. **Territory → Prepare sandbox** gives the signed-in local account the XP, recent visits, and materials required to exercise the social features. It leaves the private atlas under fog until discoveries are confirmed.
6. One explorer claims an available subplot. The other can propose a craft contest for that plot. Accept in **Inbox → Contests** and submit a saved piece from each account. Both submissions lock before scoring. A challenger win transfers the selected plot. A tie retains ownership.
7. Use **Inbox → Messages** to request and accept a conversation, then send text. Use **Territory → Alliances** to create an alliance, invite the second explorer, and offer or revoke the use of a specific piece.

Settings includes public alias preferences, map reload, location withdrawal, reduced motion, export, report appeals, and account deletion. Sign out of both test accounts and run `npm run dev:reset` to reset their local sandbox. This affects the two fixture accounts, including their workshop and social records. Browser-only drafts stay in the local browser until cleared or overwritten.

`npm run dev:logs` streams backend logs. `npm run dev:down` stops the backend and retains its database.

### Run without Docker

Use a local PostgreSQL instance with PostGIS available. Create separate development and test databases using a role authorized to enable PostGIS. Using your connection URLs, run from the root:

```bash
npm --prefix services/api ci
npm --prefix services/fixture-oidc ci
npm run dev:env
set -a
source .env.local
set +a
export DATABASE_URL=postgresql://YOUR_ROLE@127.0.0.1:5432/field_atlas
npm --prefix services/api run migrate
npm --prefix services/api run seed
npm --prefix services/api start
```

Replace `YOUR_ROLE`, port, and other connection settings with your local PostGIS configuration. In a second terminal, run `npm --prefix services/fixture-oidc start`. In a third, run `npm --prefix apps/web ci`, `npm run web:build`, and `npm run web:serve`. To reset the two fixture accounts on this development database, use `node services/api/dist/scripts/reset-fixtures.js` with the same environment.

### Flutter and native development

Use Flutter **3.47 or newer** with Dart **3.13 or newer**. Android builds require JDK 17 and the SDK and NDK versions selected by Flutter. The verified toolchain used Android SDK 36 and NDK `28.2.13676358`, with API 26 as the minimum device version. Run `flutter doctor` to check your installation and `flutter doctor --android-licenses` to accept Android SDK licenses. iOS development requires macOS, Xcode with the iOS platform component, an iOS 18 or newer target, and a signing team for a physical device. [Flutter installation](https://docs.flutter.dev/install) · [Native capture setup and test checklist](docs/stage-1-qa.md)

```bash
cd apps/mobile
flutter pub get
flutter analyze
flutter test
```

With the local backend running and port 8080 free, Flutter's web fixture uses the same test accounts.

```bash
flutter run -d chrome --web-port 8080 --dart-define=FIELD_ATLAS_FIXTURE=true
```

## Tests

```bash
npm --prefix services/api ci
npm --prefix services/fixture-oidc ci
npm --prefix apps/web ci
npm test
npm --prefix apps/web run typecheck
npm run web:build
npm run dev:env
set -a
source .env.local
set +a
npm --prefix services/api run test:integration
npm --prefix services/api run contracts
```

For the integration suite, start the Compose database using `npm run dev:up` or set `TEST_DATABASE_URL` to a separate running local PostGIS test database after sourcing the development environment. To regenerate synthetic district geography and traces from the pinned H3 library, run `npm run fixtures:generate` after the API install.

## Architecture and release gates

- The React web app uses hosted OIDC with S256 PKCE, IndexedDB for account-scoped offline queues and map state, and a service worker for public app assets. Browser location requires a secure context. Genuine browser capture uses the visible tab and pauses when the tab is hidden.
- The API validates ordered walk receipts, intersects accuracy corridors with PostGIS terrain, and writes immutable discovery, XP, inventory, and craft records. The workshop and server share a fixed-size signed-distance shape engine. Social mutations use authorized identities and transaction locks. The worker handles retention, late craft jobs, and contest settlement.
- The fixture web build enables local replay. Build the default web target with `npm --prefix apps/web run build` and configure `VITE_FIELD_ATLAS_API`, `VITE_FIELD_ATLAS_ISSUER`, and `VITE_FIELD_ATLAS_CLIENT_ID` for a real HTTPS environment. Production API settings reject the fixture issuer and replay. Enable real social rollout explicitly with `FIELD_ATLAS_ENABLE_SOCIAL=true`. `FIELD_ATLAS_MODERATORS` is a comma-separated list of trusted issuer subjects.
- A real public release still needs a reviewed pilot and data hosting, a managed identity and hosting environment, physical-device tracking verification, and operating workflows for moderation and privacy. The local fixture uses browser polling for Inbox updates.

[Web QA and evidence](docs/web-qa.md) · [OpenAPI](packages/contracts/openapi.json) · [Original kickoff](codex-kickoff-prompt.md) · [Product blueprint](exploration-game-build-blueprint.md)
