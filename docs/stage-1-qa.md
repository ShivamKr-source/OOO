# Stage 1 architecture and QA

## Decisions

| Area | Decision |
| --- | --- |
| Identity | Local OpenID Connect via a hosted test-account chooser and authorization code with S256 PKCE. The API verifies signed access tokens, issuer, and audience. It derives the account from issuer and subject. The development issuer has ephemeral session state and signing keys. Production configuration rejects fixture mode, the fixture issuer, and fixture tokens. |
| Geography | Willowmere is original synthetic geography. H3 JavaScript 4.3.0, resolution 10, and discovery rules version 1 are pinned. GeoJSON orders coordinates longitude then latitude. PostGIS clips park, water, road, and building polygons by cell during seeding. |
| Fog | The Flutter renderer starts from blank slate and accepts only confirmed cell boundaries and clipped features. The renderer interface can host a Mapbox implementation. This slice uses a north-up, pan-and-recenter fixture map with synthetic attribution. |
| Capture | Online start grants a two-hour, account/device-bound lease. Capture and upload use ordered sample sequences. Native storage uses platform-backed keys and encrypted journals. A stop closes the segment locally before draining pending samples. |
| Storage | The database enforces one discovery per account and H3 cell. The evaluator’s encrypted checkpoint is the retained location evidence and is cleared when the walk drains, is revoked, or reaches the retention deadline. A retention worker checks every minute. Standalone API startup runs the same cleanup in-process by default. Discovery deltas are retained for seven days. The private map can recover from a snapshot. |
| Scope | The fixture trace is served to authenticated test accounts only. Debug native capture can use the local issuer with genuine device fixes. No map token is needed for either fixture rendering or native capture QA. |

## Local verification

Node.js 22.23.0 on Apple Silicon, PostgreSQL 17.12 and PostGIS 3.5.6 from a temporary Postgres.app instance. Docker is absent on this host. SQL migrations and seeding use the same scripts as Compose. Flutter 3.50.1 and Dart 3.14.0 are the app toolchain.

| Check | Result |
| --- | --- |
| Hosted identity | Two tests passed for PKCE, signature, issuer and audience, two distinct subjects, one-use authorization codes, and a production startup guard. |
| Discovery evaluator and API | Six unit tests and four HTTP integration tests passed. Coverage includes invalid accuracy, stationary jitter, gaps, jumps, ordered close, wrong device, live and expired leases, revocation, cursor recovery, clipped map features, native-format samples, duplicate replay, and independent account state. |
| Retention | Standalone worker connected to PostGIS, ran the startup pass, and stopped cleanly on SIGTERM. |
| Flutter web | Static analysis, two Flutter tests, and both the fixture and default web builds passed. The default bundle excluded fixture replay controls and the fixture trace endpoint. |
| Browser playtest | Chrome at 1280 × 800 and 390 × 844. Ada started at zero and panning sent no samples. One cell revealed first. With browser networking disabled, four samples queued and the map stayed at one cell. Reconnect revealed two more. Byte-for-byte replay returned four already-processed results, zero discoveries, and revision three. Rowan started at zero. Clearing browser storage and signing in again restored Ada’s three cells. Withdrawing permission while Rowan was offline cleared four queued samples immediately and preserved an empty map after reconnect. |

The host has Xcode 26.2 with the iOS 26.2 SDK. Simulator inventory was empty and no connected iOS or Android device was found. Swift capture and bridge type-checked for iOS 18 against the iOS 26.2 SDK and Flutter framework. The full unsigned iOS build had no eligible destination because the iOS 26.2 platform component was unavailable. Kotlin capture and bridge compiled against Android API 36, Flutter embedding, and Play Services Location 21.3.0. The APK build reached Gradle configuration and requires NDK 28.2.13676358 and license acceptance. The Android minimum is API 26. Physical permission, lock screen, and battery behavior remain to be checked on both platforms.

## Device launch and pending checks

First bring up the local backend. On a trusted development network, set `FIELD_ATLAS_BIND_IP` to your development machine’s LAN IP and set `OIDC_ISSUER` to its matching HTTP issuer URL before starting Compose. The development issuer can be reached by anyone on the bound network, so bind it to the required interface for the duration of this test. On iOS, configure the Runner signing team in Xcode and enable Developer Mode on the phone. On Android, enable USB debugging and check that the phone appears in `adb devices -l`.

```bash
export FIELD_ATLAS_BIND_IP=192.0.2.10 # replace with the development machine’s LAN IP
export OIDC_ISSUER="http://$FIELD_ATLAS_BIND_IP:8081"
npm run dev:up
cd apps/mobile
flutter devices
flutter run -d <device-id> \
  --dart-define=FIELD_ATLAS_LOCAL_AUTH=true \
  --dart-define=FIELD_ATLAS_API="http://$FIELD_ATLAS_BIND_IP:3000" \
  --dart-define=FIELD_ATLAS_ISSUER="$OIDC_ISSUER"
```

For physical tests outside Willowmere’s synthetic coordinates, capture, permission, queue, and stop behavior can be exercised with an empty atlas. Confirmation with genuine fixes requires a curated pilot matching the field route. The simulator fixture replay verifies the protocol and map, while home and lock behavior require connected devices.

| Pending physical check | Steps and expected evidence |
| --- | --- |
| iOS and Android permission flow | Sign in and open the atlas before starting. Start a walk, deny location, and check the visible denial state. Try approximate access and check that capture requires precise access. Grant it and start again. |
| iOS and Android foreground fallback | Leave screen-off recording off and start while the map is visible. Walk, go Home, lock, and return. Record the displayed interruption and check that no new samples were collected in the background. |
| iOS active screen-off walk | Enable screen-off recording, start while visible, and grant precise When In Use access. Walk with the screen locked. Observe the system location indicator, return to the app, and verify that the watermark advances on sync. |
| Android active screen-off walk | Enable screen-off recording and start while visible. Confirm the ongoing location notification shows **End**. Go Home, lock the screen, walk, then return and verify that the watermark advances. Repeat and use **End** in the notification. Verify no new samples are accepted afterward. |
| iOS and Android reconnect and stop | Start online, disconnect network, walk, and confirm the queue shows pending samples on return. Reconnect and verify the pending count drains, a repeated upload creates zero new discoveries, and a stop ends capture. |
| iOS and Android withdrawal and recovery | Withdraw precise permission in OS settings while walking. Reopen and verify a visible stopped state. Repeat with in-app withdrawal and check that a prior epoch cannot upload. Check force-stop, reboot, and storage availability after first unlock. |
| Provider rendering | With development Mapbox credentials and approved pilot data, integrate the renderer and verify shoreline and extruded building clipping over fog at supported pitches. Check attribution, rotation, hit testing, and cached maps. |
| Field readiness | Measure reveal latency, false and missed cells, battery and heat on representative devices. Capture sign-in, first reveal, reconnect, and private account recovery for both platforms. |

For device evidence, record the OS, app and SDK versions, status text, pending count, and server watermark or revision. Keep location coordinates and token contents out of recordings and logs. The first release gate is a real walk that confirms and restores private progress on both platforms through an interruption.
