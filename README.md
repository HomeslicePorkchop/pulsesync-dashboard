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

| Path                        | Contents                                                                                                                   |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `src/api/`                  | The typed API client (`client.ts`) and `useApi`, a hook that loads data with it                                            |
| `src/live/`                 | The live feed: the WebSocket client (`LiveFeed.ts`), tile and alert state (`wardState.ts`), and the hook the overview uses |
| `src/auth/`                 | Firebase Auth sign-in, `AuthProvider`, and `RequireAuth`, which guards the app's routes                                    |
| `src/layout/`               | The signed-in app's header and navigation                                                                                  |
| `src/pages/`                | The routes: login, ward overview (`/`), patient detail (`/patients/:id`) and settings (`/settings`)                        |
| `api/`                      | The backend's OpenAPI spec, copied from a pinned backend commit                                                            |
| `vendor/pulsesync-schemas/` | The backend's generated Protobuf types for the live feed, copied from a pinned backend commit                              |

## Live data

The ward overview streams each patient's vitals, alerts and device status over the API's live feed (`GET /v1/live`, a WebSocket; see `api/openapi.yaml`). `src/live/LiveFeed.ts`:

- **Authenticates** with the user's ID token in its first message (never the URL), and sends a fresh one five minutes before the token runs out. Firebase hands out its cached token until 5 minutes before expiry, so a token can be up to 55 minutes old; the refresh counts from the earlier of its remaining time and its whole lifetime, so a wrong workstation clock can only make it earlier, and never more often than once a minute. If a refresh fails (say, Google's token endpoint is unreachable), the connection stays up and it tries again in 30 s.
- **Subscribes** to every ward, and to patients without a ward by ID, leaving out what the API would reject: empty names or IDs, ones over 128 bytes of UTF-8 (not characters), more than 20 wards or 500 patients, or a message over 8 KiB. Tiles left out say "Not live" until an event arrives for them.
- **Reconnects** with exponential backoff (up to 30 s, with jitter) when the connection drops; only a connection that stayed up 30 s resets it, so a failure just after connecting can't retry every second and spend the site's share of Kong's per-IP upgrade limit. After a healthy connection drops (the API restarting, say), the first retry comes at a random point in the next 5 s, so a ward's PCs don't all reconnect at once. Kong allows `API_LIVE_RATE_LIMIT` upgrades per minute per IP (30 by default), shared by every PC behind one address; a site with more PCs than that behind NAT needs a higher limit, or Kong set up to see each client's address (pulsesync-backend#15). Close code 4401 forces a token refresh first. 4403 (not on staff), 4400 (request rejected) and 1009 (message too big) stop it for good, with a message on the page.
- **Closes on any sign-out**, explicit or idle, and handles nothing after.

A tile's state comes from `src/live/wardState.ts`:

- **Critical / Warning** while the patient has an active alert of that severity. The feed sends an alert when a condition opens (and again every 5 minutes while it lasts), but nothing when it ends, so the dashboard mirrors the stream workers: an alert stays active until its vital has been on the safe side of its rule for 60 s. For a windowed rule the vital is averaged over the window, judged only once readings cover 80% of it; while this client hasn't been receiving for long enough to judge (it just connected), the alert stays. When an alert arrives, the patient's thresholds are fetched so both bounds of a two-sided rule count (heart rate below 40 _or_ above 150); they're fetched for every alert (a rule may have been edited since the last one) and apply only to alerts that had arrived when they were requested. Until they arrive, or if they disagree with the threshold the alert says it crossed, only the side the alert crossed counts, and they're fetched again. At most two of these requests run at once per page, a 429 pauses them for a minute, and a patient the API answers 403 or 404 for isn't asked about again. Bounds are exclusive, as in the workers. Changing `WORKERS_ALERT_CLEAR_AFTER` in the backend means changing `ALERT_CLEAR_AFTER_MS` here too.
- **Out of date** while the feed is down after having been up: a banner says so, alerts are kept (they can't clear while nothing arrives), and their 60 s clear clocks restart when it's back. Window averages start again from fresh frames, rather than average across the gap.
- **Warning** also while the patient has a device disconnect alert from the heartbeat detector (pulsesync-backend#13, metric `METRIC_DEVICE_CONNECTION`). The tile and the alerts panel say "Device disconnected — silent N s", counting on from the alert's value. It's kept apart from the vital-sign alerts, so their clear rule doesn't apply: a renotification replaces it, and it goes when the feed's `alertCleared` names it, or once no device of the patient's is disconnected and every one that has sent a frame has sent one since the silence began (a device that never sends doesn't hold it up). The patient history charts leave disconnect alerts out: they're per vital, with no timeline to mark them on.
- **No signal** when no frame has arrived for 10 s while the feed is connected, or when the heartbeat detector reports a device disconnected; a frame from the device afterwards means it's back. Device statuses can arrive out of order or more than once, so each device keeps the status with the latest `lastSeenAt`, and on a tie the disconnected one, unless a frame has brought the device back since (then it's a repeat).
- **Normal** otherwise; **Waiting for data** before the first frame, and **No device** for a patient without one.

**Known gap:** the API reads alerts from the newest record when a page connects and doesn't send conditions that are already open, so a patient who was already in an alert condition shows its alert only when the workers renotify, up to 5 minutes later. The overview says so under the alerts panel. pulsesync-backend#36 would close the gap, and let the client stop mirroring the workers' clear rule.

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
