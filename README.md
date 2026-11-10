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
