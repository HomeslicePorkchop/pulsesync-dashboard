# pulsesync-dashboard

PulseSync ward dashboard: ward overview, metric history and threshold configuration (React + Vite)

## Development

Requires Node 24+, and the backend running locally (`make up` in [pulsesync-backend](https://github.com/HomeslicePorkchop/pulsesync-backend)), which serves the API through Kong at `http://localhost:8000`.

```sh
npm install
cp .env.example .env.local   # then fill in the Firebase web app's apiKey and appId
npm run dev                  # http://localhost:5173
```

The dev server must stay on port 5173: Kong allows browser requests only from the origins in the backend's `DASHBOARD_ORIGINS` and `API_LIVE_ORIGINS` (`localhost:5173` and `127.0.0.1:5173` by default).

Sign in with a Firebase Auth email and password account. The API also needs the account on its staff list; anyone else sees "No access" after signing in. To add one, run `make seed-staff` in the backend (see its `infra/README.md`).

### Sessions

The dashboard runs on shared ward PCs, so sign-ins don't outlast their user:

- **15 minutes without input signs you out.** Clicks, key presses, scrolling and touches count; moving the pointer doesn't, so a jittery mouse can't keep a session alive. After 14 minutes a warning hides the page and counts down the last minute; only its "Stay signed in" button keeps the session. The login page then says why you were signed out, and whoever signs in next starts at the ward overview. The limits are `IDLE_TIMEOUT_MS` and `IDLE_WARNING_MS` in `src/auth/idle.ts`.
- **The idle clock survives with the session.** Firebase keeps the session in the tab's session storage (`browserSessionPersistence`), which survives a reload and comes back when a tab is reopened (Ctrl+Shift+T), restored after a crash, reloaded after the browser discarded it, or duplicated. The time of the last input is kept next to it, so in every one of those cases a tab idle for 15 minutes is signed out before it shows anything. A tab brought back within 15 minutes of its last input is still signed in.
- **Laptops and hidden tabs.** Idle time is measured by the clock, so a laptop that sleeps past the timeout is signed out as soon as it wakes. Browsers check hidden tabs less often (Chrome about once a minute), so a hidden tab may be signed out up to a minute late; it's checked again the moment it's shown.
- **There's no maximum session age yet,** and signing out doesn't revoke the session's tokens. The API accepts a valid ID token however long ago its user signed in.

| Command                           | Does                                                               |
| --------------------------------- | ------------------------------------------------------------------ |
| `npm run dev`                     | Start the dev server                                               |
| `npm run build`                   | Type-check and build into `dist/`                                  |
| `npm test`                        | Run the tests (Vitest) once; `npm run test:watch` to keep watching |
| `npm run lint`                    | ESLint                                                             |
| `npm run typecheck`               | `tsc -b`                                                           |
| `npm run format` / `format:check` | Prettier                                                           |
| `npm run sync:api -- [ref]`       | Update the API spec from the backend (see below)                   |

CI runs the format check, lint, type check, tests, build and `npm audit` on every pull request and push to `main`, and fails if `src/api/schema.d.ts` doesn't match `api/openapi.yaml`.

## Layout

| Path                        | Contents                                                                                                                                                                    |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/api/`                  | The typed API client (`client.ts`) and `useApi`, a hook that loads data with it                                                                                             |
| `src/live/`                 | The live feed: the WebSocket client (`LiveFeed.ts`), the session's one connection (`LiveSession.ts`), tile and alert state (`wardState.ts`), and the hook the overview uses |
| `src/auth/`                 | Firebase Auth sign-in, `AuthProvider`, and `RequireAuth`, which guards the app's routes                                                                                     |
| `src/layout/`               | The signed-in app's header and navigation                                                                                                                                   |
| `src/pages/`                | The routes: login, ward overview (`/`), patient detail (`/patients/:id`) and settings (`/settings`)                                                                         |
| `api/`                      | The backend's OpenAPI spec, copied from a pinned backend commit                                                                                                             |
| `vendor/pulsesync-schemas/` | The backend's generated Protobuf types for the live feed, copied from a pinned backend commit                                                                               |

## Live data

The ward overview streams each patient's vitals, alerts and device status over the API's live feed (`GET /v1/live`, a WebSocket; see `api/openapi.yaml`), and a patient's page their vitals and alerts. `src/live/LiveFeed.ts`:

- **Authenticates** with the user's ID token in its first message (never the URL), and sends a fresh one five minutes before the token runs out. Firebase hands out its cached token until 5 minutes before expiry, so a token can be up to 55 minutes old; the refresh counts from the earlier of its remaining time and its whole lifetime, so a wrong workstation clock can only make it earlier, and never more often than once a minute. If a refresh fails (say, Google's token endpoint is unreachable), the connection stays up and it tries again in 30 s.
- **Subscribes** to every ward, and to patients without a ward by ID, leaving out what the API would reject: empty names or IDs, ones over 128 bytes of UTF-8 (not characters), more than 20 wards or 500 patients, or a message over 8 KiB. Tiles left out say "Not live" until an event arrives for them. It sends at most one subscribe a second on a connection, the API's limit: a page change within a second of the last subscribe waits for the second to pass, and only the latest of the changes meanwhile is sent. That keeps each connection within its limit, but not the user's across connections (5 a second), which only many tabs changing page together could pass. A reply over 16 KiB comes in parts (`more`), collected into one before it's used.
- **Reconnects** with exponential backoff (up to 30 s, with jitter) when the connection drops; only a connection that stayed up 30 s resets it, so a failure just after connecting can't retry every second and spend the site's share of Kong's per-IP upgrade limit. After a healthy connection drops (the API restarting, say), the first retry comes at a random point in the next 5 s, so a ward's PCs don't all reconnect at once. Kong allows `API_LIVE_RATE_LIMIT` upgrades per minute per IP (30 by default), shared by every PC behind one address; a site with more PCs than that behind NAT needs a higher limit, or Kong set up to see each client's address (pulsesync-backend#15). Close code 4401 forces a token refresh first. 4429 (over the API's limits on requests, or on a user's live connections) waits 60–90 s before reconnecting, saying why on the page until it's live again; 4409 (a connection that had stopped answering, superseded) reconnects as usual. 4403 (not on staff), 4400 (request rejected) and 1009 (message too big) stop it, with a message on the page: for good after 4403, and after the others until a page with a different subscription opens, or at once if a page already open had replaced the rejected subscription.
- **Closes on any sign-out**, explicit or idle, and handles nothing after.
- **Is shared** by every page in a session (`src/live/LiveSession.ts`): it connects when the first page with live data opens and stays connected until sign-out, so moving between wards and patients opens no new connection against Kong's upgrade limit. It subscribes to what all the open pages want at once (between pages, nothing), and each subscribe reply goes to the pages it was sent for. A page gets events from its own reply on (the API answers a subscribe before any event for it), so the previous page's don't reach it; events don't say which ward they're for, so a page keeps its own patients'.

A patient's page keeps each range of history it has loaded and folds live frames into it, so choosing a range loaded in the last 5 minutes shows it again without a request; after the feed has been down, ranges load afresh. While a newly chosen range loads, the previous one's charts stay on screen, marked as updating.

A tile's state comes from `src/live/wardState.ts`:

- **Critical / Warning** while the patient has an open alert of that severity. The alerts are the server's: an alert condition (a patient, metric, severity and window) opens with an `alert`, a renotification every 5 minutes replaces its latest alert, and an `alertCleared` naming that latest alert closes it (a clear naming an earlier one changes nothing). Each subscribe reply carries the latest alert of every open condition of the covered patients (`openAlerts`), and they replace those patients' alerts (alerts still open are kept as they are; a patient the reply doesn't cover has left the subscription: what's held for them is dropped, and their tile shows they're not live until an event for them arrives), so a page shows conditions already open when it connects straight away, and a reconnect corrects anything missed while the feed was down. Alerts and clears travel apart, so an alert can land after a newer one of its condition; it doesn't replace one detected after it. An alert already open when the page subscribed counts its age from its `detectedAt`.
- **Out of date** while the feed is down after having been up: a banner says so, and alerts are kept until the reconnect's open alerts replace them.
- **Warning** also while the patient has a device disconnect alert from the heartbeat detector (pulsesync-backend#13, metric `METRIC_DEVICE_CONNECTION`). The tile and the alerts panel say "Device disconnected — silent N s", counting on from the alert's value. Like a vital-sign alert, it's replaced by a renotification and ends with its `alertCleared`, or when a subscribe reply covering the patient doesn't list it. Until then, frames don't hide it, since the alert doesn't say which device is silent and a healthy sibling device's frames would. The detector keeps one alert per patient, so one device's return clears it while another may still be silent. After the clear, it stays while one of the patient's devices is still in the silence it was disconnected in at the clear, saying only "Device disconnected" (the seconds would be the returned device's). That can include the device that came back, briefly, until its return reaches the page. The patient history charts leave disconnect alerts out: they're per vital, with no timeline to mark them on.
- **No signal** when no frame has arrived for 10 s while the feed is connected, or when the heartbeat detector reports a device disconnected; a frame from the device afterwards means it's back. Device statuses can arrive out of order or more than once, so each device keeps the status with the latest `lastSeenAt`, and on a tie the disconnected one, unless a frame has brought the device back since (then it's a repeat).
- **Normal** otherwise; **Waiting for data** before the first frame, and **No device** for a patient without one.

## API types

The REST client's types come from the backend's OpenAPI spec, and the live feed's from its generated Protobuf package. `api/openapi.yaml` is a copy of the backend's `api/openapi.yaml`, and `vendor/pulsesync-schemas` of its `gen/ts` (`@pulsesync/schemas`, installed as a `file:` dependency), both at the commit in `api/BACKEND_COMMIT`. `src/api/schema.d.ts` is generated from the spec by [openapi-typescript](https://openapi-ts.dev). Don't edit any of them by hand. To pick up backend changes:

```sh
npm run sync:api            # the backend's main
npm run sync:api -- <ref>   # a tag or commit
```

It needs the GitHub CLI (`gh`) signed in with read access to the backend repo. Commit `api/`, `vendor/`, `src/api/schema.d.ts` and `package-lock.json` together.

## Dependency notes

- **`overrides` in `package.json`: `@grpc/grpc-js` ≥ 1.13.6 under `@firebase/firestore`.** The `firebase` package depends on Firestore, which pins gRPC at `~1.9.0`, a version with two advisories (GHSA-m9gg-hp2v-232j and GHSA-f596-whhp-79r4; see #18). Neither was reachable here: the app imports only `firebase/app` and `firebase/auth`, Firestore's gRPC code is in its Node build alone, and both advisories concern gRPC servers. The override clears `npm audit` all the same. Remove it once `@firebase/firestore` depends on 1.13.6 or later itself. If the app ever uses Firestore, check it works with the overridden gRPC first.
- **`npm audit` still reports moderate `minimatch` findings** (GHSA-g3hv-75wg-m249) through ESLint and typescript-eslint. They're development tooling only, fed patterns from this repo's own config. They clear once typescript-eslint allows `minimatch` 11 and ESLint is updated.
- **CI fails on any high or critical `npm audit` finding** (`npm audit --audit-level=high`), but not on moderate or low ones like these. The audit checks the registry's advisories at run time, so a newly published advisory can fail CI on a pull request or on `main` even when nothing changed dependencies; fix it (an update, or an override like the one above) in its own pull request.
