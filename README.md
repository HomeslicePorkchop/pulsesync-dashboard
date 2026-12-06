# pulsesync-dashboard

PulseSync ward dashboard: ward overview, metric history and threshold configuration (React + Vite)

## Development

Requires Node 24+, and the backend running locally (`make up` in [pulsesync-backend](https://github.com/HomeslicePorkchop/pulsesync-backend)), which serves the API through Kong at `http://localhost:8000`.

```sh
npm install
cp .env.example .env.local   # then fill in the Firebase web app's apiKey and appId
npm run dev                  # http://localhost:5173
```

The dev server must stay on port 5173 (and `npm run preview` uses it too): Kong allows browser requests only from the origins in the backend's `DASHBOARD_ORIGINS` and `API_LIVE_ORIGINS` (`localhost:5173` and `127.0.0.1:5173` by default).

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
| `npm run deploy`                  | Build and deploy to Firebase Hosting (see Deployment)              |
| `npm run audit:firebase-cli`      | Check the pinned Firebase CLI for new advisories (see Deployment)  |

CI runs the format check, lint, type check, tests, build and `npm audit` on every pull request and push to `main`, and fails if `src/api/schema.d.ts` doesn't match `api/openapi.yaml`.

## Deployment

The dashboard is hosted on Firebase Hosting in `pulsesync-48c25`, at https://pulsesync-48c25.web.app (and https://pulsesync-48c25.firebaseapp.com). It talks to the back-end on GCP through its HTTPS load balancer (pulsesync-backend#15). Both must be HTTPS: the browser blocks an HTTPS page calling an HTTP API.

Deploys are run by hand, from a clean checkout of `main`, in a POSIX shell (Linux, macOS or WSL):

```sh
git checkout main && git pull
npm ci
npm ci --prefix tools/firebase --ignore-scripts   # the Firebase CLI; npm run deploy also does this
tools/firebase/node_modules/.bin/firebase login   # once per machine
npm run deploy
```

`npm run deploy` (`scripts/deploy.ts`) checks, then installs the dashboard's dependencies and the Firebase CLI from their lockfiles (`npm ci`), builds with `npm run build`, and uploads `dist/` to `pulsesync-48c25` with `firebase deploy --only hosting`. It refuses to deploy:

- from any branch but `main`, from a working tree with changes, or when `main` doesn't match `origin/main` (or can't be checked against it, say offline);
- when a setting is missing, or the API URL isn't `https://`;
- when the Firebase CLI has an advisory that isn't accepted, or can't be audited (see below).

It prints the commit, API URL, Firebase project and app ID it's about to deploy; check they're the ones you expect. The release is labelled with the commit and the API host (Firebase console → Hosting → Release history). It always deploys to the `default` project in `.firebaserc`, whatever `firebase use` says for this folder.

### The Firebase CLI

The CLI is its own package in `tools/firebase/`, pinned to an exact version with a committed `package-lock.json`, so every package in its dependency tree is fixed and reviewed with the lockfile. It isn't a dependency of the dashboard (or an npm workspace) because its tree has `npm audit` findings that would fail CI's audit, which covers only the root package; see Dependency notes. It's installed without install scripts: they'd only build `re2`'s native addon, which the CLI does without.

To update it, change the version in `tools/firebase/package.json`, run `npm install --prefix tools/firebase --ignore-scripts`, then `npm run audit:firebase-cli` (below). Re-check each note in `tools/firebase/audit-known.json` against the new version, since a note's reasoning (say, that a Hosting deploy never calls `tar`) can stop holding while the advisory's ID stays the same. Then commit the changed files.

**Watching it for advisories.** `npm run audit:firebase-cli` audits `tools/firebase/`'s lockfile against the public npm registry, without installing anything. It fails on any advisory, of any severity, that isn't accepted in `tools/firebase/audit-known.json`, or that's now more severe than when it was accepted. It also fails if npm's report isn't in the format it expects, rather than passing. Each accepted advisory records its package, its severity when accepted, and a note on why it's accepted. The moderate ones accepted with the CLI in #45 weren't assessed individually; their notes say so, and they're accepted only until the next CLI update.

It runs:

- in the Firebase CLI audit workflow (`.github/workflows/firebase-cli-audit.yml`): every Monday; on pull requests and pushes to `main` that touch `tools/firebase/` or the audit scripts; and by hand (Actions → Firebase CLI audit → Run workflow);
- in `npm run deploy`, which refuses to deploy if it fails or can't run, since the CLI runs with your Firebase login.

When it fails:

1. Update the CLI if a release fixes the advisory.
2. Otherwise, check whether a Hosting deploy reaches it, and record it in `audit-known.json` with a note saying why it's accepted (or the new severity, for one that became more severe). One that's reached is a reason not to deploy until it's fixed.

It also lists known advisories that are no longer reported, which can then come out of the file. GitHub emails a failed scheduled run to whoever created the workflow, or last changed its `cron` line; turn on Actions failure notifications in your GitHub settings to get them. Scheduled runs only run from `main`, and GitHub can delay or drop them when it's busy. Don't make the workflow a required check: with its path filters it doesn't run on most pull requests, which would then wait for it forever.

### Settings

A production build reads `.env.production`, which is committed, on top of `.env.local`:

- **`VITE_API_BASE_URL`** (in `.env.production`): the load balancer's URL, such as `https://<ip>.sslip.io`. To point the dashboard at another back-end, change it there, commit, and run `npm run deploy` again. Vite builds the value into the bundle and into the page's Content-Security-Policy, so it only changes with a rebuild.
- **`VITE_FIREBASE_AUTH_DOMAIN`** and **`VITE_FIREBASE_PROJECT_ID`** (in `.env.production`).
- **`VITE_FIREBASE_API_KEY`** and **`VITE_FIREBASE_APP_ID`** come from your `.env.local` (see Development). To deploy with different ones, put them in `.env.production.local`. Like every `VITE_*` value the app reads, they end up in the public bundle; they identify the app and aren't secrets.

`.env.production.local` and `VITE_*` variables in the shell override `.env.production` too, but they aren't in the commit; the release label's API host shows when one changed the URL.

The back-end must allow the hosted origins:

```sh
DASHBOARD_ORIGINS=…,https://pulsesync-48c25.web.app,https://pulsesync-48c25.firebaseapp.com   # CORS
API_LIVE_ORIGINS=…,pulsesync-48c25.web.app,pulsesync-48c25.firebaseapp.com                   # live feed (host patterns)
```

`npm run build` uses these settings too. A production build previewed locally can't call the cloud API, since the back-end doesn't allow `localhost` there. To try a build against the local back-end, stop the dev server and build in development mode, which reads `.env`, `.env.local` and `.env.development[.local]` but not `.env.production`: `npx vite build --mode development && npm run preview` (on port 5173, like the dev server).

### Hosting config

`firebase.json` serves `dist/`, and:

- **Every path outside `/assets/` gets `index.html`**, so the app's routes (`/patients/:id` and the rest) load on a reload or a pasted link. A missing file under `/assets/` is a 404 rather than the page.
- **`/assets/` is cached for a year (`immutable`).** Vite puts a content hash in those file names, so a new build gets new names. Everything else, `index.html` included, is `no-cache`, so a new deploy is picked up on the next load.
- **Security headers on everything:** HSTS, no framing (`X-Frame-Options: DENY` and `frame-ancestors 'none'`), `nosniff`, and `Referrer-Policy: strict-origin-when-cross-origin`.

A build's `index.html` also carries a Content-Security-Policy `<meta>` tag (`scripts/csp.ts`, added by `vite.config.ts`): scripts, styles and images only from the site itself, and connections only to it, Firebase Auth's sign-in and token endpoints, and the API and its live feed from `VITE_API_BASE_URL`. If the app gains another origin, add it to `scripts/csp.ts`, or the browser blocks it and logs a CSP error in the console. For example:

- **reCAPTCHA on email/password sign-in** (Authentication → Settings → reCAPTCHA): keep it off or in audit mode. If it's enforced, the Firebase SDK loads `https://www.google.com/recaptcha/enterprise.js` on sign-in, which the policy blocks, and sign-in fails. Turning it on needs `https://www.google.com/recaptcha/` and `https://www.gstatic.com/recaptcha/` in `script-src`, and `https://www.google.com/recaptcha/` in `frame-src`.
- **A sign-in method with a popup or redirect,** such as Google sign-in, needs the auth domain's frames and Google's scripts.

### Firebase console settings

These live in the Firebase and Google Cloud consoles, not in this repo:

- **Restrict the browser API key to the APIs it needs** (Google Cloud console → APIs & Services → Credentials → the key Firebase created for the web app): Identity Toolkit API and Token Service API. Don't add an HTTP-referrer restriction to this key: the back-end's `scripts/firebase-token.sh` uses it without a referrer, and would be refused. A referrer restriction only limits quota abuse anyway, since any non-browser client can send whatever `Referer` it likes; it isn't access control. Use a separate key for the browser if you want one.
- **Self sign-up** (Authentication → Settings → User actions): turn off "Enable create (sign-up)" so only an admin makes staff accounts, and turn on email enumeration protection. The sign-up setting may need the project upgraded to Firebase Authentication with Identity Platform. Either way, the API's staff list is what keeps other accounts out: an account that isn't on it sees "No access".
- **Authorized domains** (Authentication → Settings) only govern popup and redirect sign-in and email action links, not email and password sign-in, so they don't restrict this app today. The two hosted domains and `localhost` are there by default.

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
| `scripts/`                  | `deploy.ts` (`npm run deploy`), the build's Content-Security-Policy (`csp.ts`) and `sync-api.sh`                                                                            |
| `tools/firebase/`           | The pinned Firebase CLI used by `npm run deploy` (see Deployment)                                                                                                           |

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
- **The Firebase CLI in `tools/firebase/` has `npm audit` findings of its own,** including high ones in `tar`, pulled in by `firebase-tools` itself and by `node-gyp` (through `superstatic` → `re2`). Neither affects a Hosting deploy: firebase-tools calls `tar` only to pack source for App Hosting and Cloud Run deploys (`tar.create`), and the advisories concern extracting archives; node-gyp only builds `re2`, which the deploy skips (`--ignore-scripts`). CI's audit doesn't cover `tools/firebase/`; the Firebase CLI audit workflow does, failing only on advisories not listed in `tools/firebase/audit-known.json` (see Deployment). Update the CLI once a release clears them.
- **CI fails on any high or critical `npm audit` finding** (`npm audit --audit-level=high`), but not on moderate or low ones like these. The audit checks the registry's advisories at run time, so a newly published advisory can fail CI on a pull request or on `main` even when nothing changed dependencies; fix it (an update, or an override like the one above) in its own pull request.
