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

CI runs the format check, lint, type check, tests and build on every pull request, and fails if `src/api/schema.d.ts` doesn't match `api/openapi.yaml`.

## Layout

| Path          | Contents                                                                                            |
| ------------- | --------------------------------------------------------------------------------------------------- |
| `src/api/`    | The typed API client (`client.ts`) and `useApi`, a hook that loads data with it                     |
| `src/auth/`   | Firebase Auth sign-in, `AuthProvider`, and `RequireAuth`, which guards the app's routes             |
| `src/layout/` | The signed-in app's header and navigation                                                           |
| `src/pages/`  | The routes: login, ward overview (`/`), patient detail (`/patients/:id`) and settings (`/settings`) |
| `api/`        | The backend's OpenAPI spec, copied from a pinned backend commit                                     |

## API types

The client's types come from the backend's OpenAPI spec. `api/openapi.yaml` is a copy of the backend's `api/openapi.yaml` at the commit in `api/BACKEND_COMMIT`, and `src/api/schema.d.ts` is generated from it by [openapi-typescript](https://openapi-ts.dev). Don't edit either by hand. To pick up API changes:

```sh
npm run sync:api            # the backend's main
npm run sync:api -- <ref>   # a tag or commit
```

It needs the GitHub CLI (`gh`) signed in with read access to the backend repo. Commit `api/` and `src/api/schema.d.ts` together.
