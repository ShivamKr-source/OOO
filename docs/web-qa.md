# Field Atlas web QA

## Environment and verification

Node.js 22.23.0, PostgreSQL 17.12, PostGIS 3.5.6, Chrome, and the local hosted OIDC issuer were used on Apple Silicon. Browser playtesting used a separate fixture database. Exploration progress in the existing local database was preserved.

| Area | Verification |
| --- | --- |
| Identity and evaluator | Eight tests passed for PKCE, signed authorization, production fixture gating, H3 movement, input rejection, and account-bound cursors. |
| PostGIS and account flows | Fifteen tests passed for replay-safe discovery, progression, terrain caps, crafting and material debit, concurrent claims, conversation consent, block controls, loans, contest settlement, reports and appeals, export, deletion, and scoped fixture reset. |
| Web build | TypeScript checks passed. Both the local fixture and default builds compiled. The browser receives the Three.js workshop as a separate chunk. |
| Flutter regression | Two existing tests passed for fog clipping and private offline replay. |
| Local operations | The retention and job worker completed a startup pass and stopped cleanly. Compose configuration was parsed. Docker was unavailable on this host, so the API ran directly against PostGIS. |

## Browser playtest

Chrome passed the full local flow at 1440 × 900, with the second account also checked at 390 × 844.

- Ada signed in to fog. Camera controls sent no samples. After the first cell, four more fixes were queued, persisted through a reload with networking disabled, and synced on reconnect. The exact retry returned zero new cells at a total of three.
- The longer route earned two wood, one water, and two rock. The journal showed 30 XP and the Beginner title. The workshop rendered both hands, applied a carve, ran undo and redo, and saved a private piece using two wood. Sharing made that version available to the other account.
- Rowan’s atlas stayed empty. Rowan claimed a plot and accepted Ada’s chat request. Rowan sent a message. The accounts formed an alliance, offered a specific craft version, and used it as a loan. Both entries scored 46 in the browser contest and the plot owner retained it.

## Real-world map

The OpenFreeMap provider returned actual OpenStreetMap data for Golden Gate Park. A Chrome test used simulated browser location fixes in the public park and revealed two real-world H3 cells, including one with mapped forest. The same account still showed its prior three Willowmere cells. The browser sent a coarse area-band request for the map, and PostGIS integration verified that the live geography stayed private and clipped to confirmed cells across accounts. The walking path also continued during a cold map import.

The update passed 30 Node tests, including vector tile decoding, provider request bounds, terrain validation, real-world discovery during a provider failure, and demo separation. Reported accuracy on a physically carried laptop remains to be verified.

## Live offline walk and keyboard demo

A fresh isolated Chrome test simulated a two-cell walk in Golden Gate Park. Real OpenFreeMap geography included mapped forest. Two fixes queued while Chrome was offline. The map stayed at one cell during the outage, then revealed the second on reconnect.

A second isolated browser test verified all four WASD directions in Willowmere. Standing still kept the map at zero discoveries. Holding D revealed a first cell, and further movement while offline revealed the second after reconnect. The requests used contiguous fixture samples, stopping ended capture, and switching to the real world kept the atlases separate.

The fixture web build and all 34 automated tests passed together, including 18 PostGIS integration cases. Both browser runs used separate QA databases.

## Phone preview and elevation

A mobile-sized Chromium test used the temporary HTTPS preview. A wrong passphrase returned 401. The correct passphrase opened an empty private atlas. Simulated browser GPS revealed a cell in Golden Gate Park, and the map response included forest, water, and elevation contours. A fresh preview was subsequently checked for sign-in and an empty atlas without GPS input.

The working setup passed 20 issuer, server, and web unit tests and 18 PostGIS integration tests. These covered river lines, Mapzen elevation decoding, confirmed-cell clipping, replay, and account separation. A physical outdoor phone walk remains the device check. [Phone preview setup](../README.md#open-a-temporary-phone-preview)

## Fixture art

The welcome illustration is a fictional landscape used for the cover and journal. The map draws only confirmed server geography.

Built-in ImageGen produced [the atlas cover](../apps/web/public/atlas-cover.jpg) from this prompt:

> Use case: illustration-story. Art only, no text. Create a landscape 4:3 editorial illustration cover for Field Atlas, an original contemplative walking game. A hand-painted aerial axonometric view of a small European-inspired fictional rural village in a lush valley, with a curved blue green pond, poplar woodland, tawny paths and small warm stone houses, a soft moss green hill in foreground. Refined gouache and fine-grain printmaking on slightly warm handmade paper, understated botanical palette with forest moss, sage, olive, warm ivory and occasional brick orange. The perspective is from high up, like an actual hand-drawn atlas plate. The richly detailed scene fills the frame with an atmospheric expanse of green. Timeless tasteful book-cover art, authentic painterly strokes, controlled color, clear composition. This is a fictional editorial illustration distinct from any in-game map. No text, no labels, no borders, no badges, no interface, no typography, no watermark.

## Public release gates

The localhost fixture includes the browser gameplay in a synthetic district. The separate real-world mode imports published map data on demand. A public release needs an approved pilot and provider capacity, managed OIDC and HTTPS deployment, and moderation and privacy operations. Native background and lock-screen capture remain physical-device checks. [Native device QA](stage-1-qa.md)
