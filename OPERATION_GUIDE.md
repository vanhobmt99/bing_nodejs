# Operation Guide

Commands below run from the repository root in a Bash-compatible shell. Use [docs/usage.md](docs/usage.md) for the full settings reference, [docs/control-api.md](docs/control-api.md) for HTTP operations, and [docs/monitoring.md](docs/monitoring.md) for monitoring setup.

## Development Setup

Install Node.js 24 or newer and npm. Git is needed for a clone; Nix and Docker are optional alternatives.

```bash
node --version
npm ci --include=dev --ignore-scripts
npm run check
```

This uses the committed lockfile and runs build, API type checking, automated tests, lint, and formatting checks. These checks do not need a live Microsoft account or a Chromium download. Build output goes into `dist`; the build recreates that directory.

For the five root onboarding documents, the focused formatting check is:

```bash
./node_modules/.bin/prettier --check AGENTS.md CODING_CONVENTION.md OPERATION_GUIDE.md CODEBASE.md RULE.md
git diff --check
```

## Prepare an Account Run

Create `.env` from [env.example](env.example) if it does not exist. Keep an existing file and add only the settings needed. Example account entries:

```dotenv
ACCOUNT_1_EMAIL=user@example.com
ACCOUNT_1_PASSWORD=replace-with-your-password
```

The password can be omitted for supported passwordless sign-in. Account slots can have gaps. See the usage guide for TOTP, recovery email, locale, and proxy options. Keep `.env`, stored sessions, and diagnostic captures private; a Git ignore rule does not encrypt their contents.

Install the matching Chromium revision and build:

```bash
npm run install:browser
npm run build
```

On Linux, if Chromium system libraries are missing, the supported installer is `npx patchright install --with-deps chromium`; installing system packages may require administrator access. A visible browser requires a graphical display. Chromium is also used to sign in for API rewards mode.

Inspect the existing root `config.json`. To add missing built-in defaults while retaining existing settings:

```bash
node dist/config/ConfigSync.js sync --patch
```

The synchronizer creates a missing config, and patching an existing config creates a `.bak` backup. Without `--patch`, an existing config is inspected for missing defaults, but a missing file is still created.

Configuration is validated using built-in defaults and supported `CONFIG_*` overrides. Shell environment values take precedence over values loaded from `.env`. Project-file lookup checks the working directory before root, `dist`, and `src` fallbacks; running from the root avoids ambiguity.

## Check the configuration

After building, run `npm run check:config` from the project root. It checks the effective config, selected accounts, writable storage locations, free space and the integrity of an existing SQLite session store. This command does not launch a browser or a job. Missing settings use their defaults. Correct invalid or unknown settings if the check exits nonzero.

Startup checks storage before opening a browser. Less than 500 MiB free triggers a warning. A failed SQLite check stops startup. Preserve the database and its WAL files and investigate permissions or corruption before retrying.

One job at a time may use a session directory. This includes direct and tracked rewards runs, session generation, manual login, opening a session and deleting sessions. Workers inside one job share access. A persistent `sessions.db.lock` file is normal. SQLite releases ownership when the holder exits. Close the active job before retrying and leave the lock file in place.

## Run and Sign In

Set `rewardsMode` to `browser` or `api` in configuration, or use `CONFIG_REWARDS_MODE`. Browser mode uses rendered pages for browser tasks; API mode signs in with Chromium, saves cookies, closes sign-in browsers, and performs rewards tasks over HTTP. Both modes can use shared app/API actions.

```bash
npm start
npm run start:tracked
```

`npm start` runs a direct rewards job for configured accounts. `npm run start:tracked` runs the same job through `ProcessManager` so CLI or batch runs also persist summaries to `config/run-history.json`, search diagnostics to `diagnostics/search/events.jsonl`, and plain-text logs to `diagnostics/runs/`. `npm run ts-start` and `npm run dev` also execute the bot; they are not passive compilation or watch commands. Stop a foreground process with Ctrl+C and allow cleanup to finish.

`run.bat` uses the tracked CLI. Both accept terminal input for prompts. Piped input requires `INTERACTIVE_STDIN=true`. Jobs started by the Control API keep stdin detached. The tracked CLI and batch launcher return zero for completed and partial runs and a nonzero code for interrupted, cancelled or failed runs.

The CLI and Control API share `API_RUN_HISTORY` (default 20) and the same history file. The API detects changes on the next history or metrics request. The adjacent `run-history.json.lock` coordinates writers. If an update fails, the writer attempts to save a private summary under `config/run-history.json.pending/`. Preserve a damaged history file before repairing it. Pending summaries are merged by run ID on the next tracked startup or save, subject to retention. If both writes fail, the tracked CLI exits nonzero and the API can only retry from memory until it exits.

The rewards account timeout defaults to two hours including sign-in. Set `CONFIG_ACCOUNT_TIMEOUT=0` to disable it. On expiry the runner signals cancellation, closes the browser and waits for cleanup before reusing the worker. Code that ignores cancellation can delay cleanup. The budget excludes the delay between accounts and login-only jobs.

Each worker reports its account results individually. The final `RUN-END` line includes counts by status and `unverifiedPoints` counts accounts whose credit could not be verified. This count can overlap any status. `ACCOUNT-RESOURCES` reports elapsed time, Node process RSS and average CPU relative to one core every 30 seconds and at account end. `BROWSER-RESOURCES` tracks connected browsers per worker. Browser subprocess memory and CPU are excluded. An expiry warning means no usable saved cookies remained after cleanup.

For interactive sign-in without running rewards tasks:

```bash
npm run manual-login -- user@example.com --platform both
```

This needs a graphical desktop. `--fresh` skips restoring saved cookies; failed or cancelled verification preserves existing sessions. To inspect a saved session in a browser:

```bash
npm run open-session -- user@example.com --platform desktop
```

## Control API

The Control API is a separate server that works with either rewards mode. After building, generate a token:

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Set the generated value and local binding in `.env`:

```dotenv
API_TOKEN=replace-with-generated-token
API_HOST=127.0.0.1
API_PORT=3010
```

Start the server with `npm run api`, or rebuild and start it with `npm run dev:api`. Local API startup waits for requests and starts neither a rewards run nor a scheduler. The default local URL is `http://127.0.0.1:3010`.

An authenticated Bash request, using the same token configured for the server:

```bash
API_TOKEN='replace-with-generated-token'
curl -H "Authorization: Bearer $API_TOKEN" http://127.0.0.1:3010/health
```

`X-API-Key` is also supported. A non-loopback binding requires a token; use an HTTPS reverse proxy for access across machines. Config writes, schedule writes, config reveal, and per-job environment overrides have separate capability flags, disabled by default. Enable only the capabilities required for the intended operation.

| Endpoint                           | Operational use                                                               |
| ---------------------------------- | ----------------------------------------------------------------------------- |
| `GET /status`                      | Check the active job and previous exit before retrying a run-control request. |
| `GET /plan`                        | Inspect the effective execution plan.                                         |
| `GET /logs`, `/errors`, `/history` | Inspect retained logs and completed-run summaries.                            |
| `POST /start`, `/stop`, `/restart` | Control the rewards job.                                                      |
| `POST /sessions/regenerate`        | Create login sessions without rewards tasks.                                  |
| `POST /shutdown`                   | Stop the job and shut down the API.                                           |

The API manages one rewards or session-generation job at a time. Start, restart, stop, and regeneration operations return asynchronously; inspect status/events for completion. After a lost response, check `/status` before retrying. See the API guide for request bodies, authentication, SSE events, and error codes. Restart the API after changing its environment settings.

## Docker

Review [compose.yaml](compose.yaml) before starting. Its current defaults run a job immediately (`RUN_ON_START: 'true'`) and schedule daily work at `0 7 * * *` in `Asia/Ho_Chi_Minh`.

The default service pulls `ghcr.io/vanhobmt99/bing_nodejs:latest` from GHCR. Its `pull_policy: always` checks the registry whenever Compose starts the service. The `latest` tag stays the same; Docker uses the image digest to detect a changed build and Compose recreates the container when needed. This does not poll the registry while a container is running. If the package is private, authenticate Docker to `ghcr.io` with an account that can read it before starting.

For manual API-only operation, enable `API_MODE`, configure `API_TOKEN`, set `RUN_ON_START: 'false'`, clear `CRON_SCHEDULE`, and disable any persisted schedule. `API_MODE` enables the server; `CONFIG_REWARDS_MODE` selects the rewards transport. Saved scheduling settings take precedence over the initial cron environment setting.

### Configuration Persistence

The image bundles the build-time root `config.json` as `config.default.json`. On startup, [scripts/docker/entrypoint.sh](scripts/docker/entrypoint.sh) copies `config.default.json` to `config/config.json` only when the persisted file is missing or empty, retaining existing mounted settings and changes saved through `PUT /config` or `PATCH /config` across restarts before running config synchronization and `CONFIG_*` environment overrides.

`CONFIG_AUTO_SYNC` adds newly introduced built-in defaults to an existing `config/config.json`, while explicit `CONFIG_*` environment variables override their corresponding keys on every startup. To reset a persisted Docker config to bundled defaults, remove `config/config.json` while stopped and start the container again.

Validate without printing the resolved credentials, then start the deployment when ready to run its configured services and jobs:

```bash
docker compose config --quiet
docker compose up -d --pull always --no-build
docker compose ps
docker compose logs -f
```

Persist the `config`, `sessions`, and `diagnostics` bind mounts. Docker runs Chromium headlessly. If exposing the API on the host, use the documented loopback mapping `127.0.0.1:3010:3010`.

### Interactive Stdin in Docker

[compose.yaml](compose.yaml) enables `stdin_open: true`, `tty: true`, and `INTERACTIVE_STDIN: 'true'` by default so login prompts (email verification codes, recovery emails, or TOTP codes) can be answered while the container runs with `API_MODE=false` (including `RUN_ON_START`, scheduled cron jobs, and multi-cluster runs):

```bash
# Send input to an active prompt without attaching to container stdout
docker exec -it microsoft-rewards-script scripts/docker/send_input.sh

# Or pipe input directly
echo "123456" | docker exec -i microsoft-rewards-script scripts/docker/send_input.sh

# Or attach directly to the container terminal (detach with Ctrl+P, Ctrl+Q — Ctrl+C stops the container)
docker attach microsoft-rewards-script
```

To fail fast instead of waiting for manual input during unattended cron runs, set `INTERACTIVE_STDIN: 'false'` in [compose.yaml](compose.yaml). Interactive stdin forwarding applies to direct Docker runs (`API_MODE=false`) and `docker compose run --rm -it`; background runs spawned by the Control API (`API_MODE=true`) keep stdin detached.

Use `docker compose stop` to stop the stack and allow its graceful shutdown. The supplied 60-second stop grace period accommodates API and browser cleanup. For a monitoring deployment, use the same Compose file combination for startup, status, logs, and shutdown.

For development with a local image instead of GHCR, add the build override:

```bash
docker compose -f compose.yaml -f compose.build.yaml up -d --build
```

Add monitoring overlays after these files when developing with the monitoring stack.

## Publish a Docker Image to GHCR

The `Build and Push Docker` GitHub Actions workflow runs on pushes to `main` and can also be started manually from the Actions tab on `main`. It runs the shared validation workflow before building and publishing `linux/amd64` and `linux/arm64` images with the repository's `GITHUB_TOKEN`; no personal registry token is required.

Images are published as `ghcr.io/<owner>/<repository>:latest` and `ghcr.io/<owner>/<repository>:sha-<full-commit-sha>`. Use the commit tag or the digest recorded in the run summary to select an exact build. Versioned release images remain managed by the separate `Release and Docker Push` workflow on `v3`, `v4`, and `v5`.

For this repository, trigger and inspect a run with:

```bash
gh workflow run docker-publish.yml --ref main
gh run list --workflow docker-publish.yml
```

## Nix

With Nix flakes enabled and account/configuration files prepared:

```bash
bash scripts/nix/run.sh
bash scripts/nix/run.sh api
bash scripts/nix/run.sh manual-login user@example.com --platform both
```

These are alternatives: the first executes rewards work, the second starts the Control API, and the third starts interactive login. The launcher installs locked dependencies and Chromium and rebuilds before starting the selected command. It stages the flake definition separately to keep account files and `node_modules` out of the Nix store.

## Monitoring

For local Grafana, set `API_TOKEN` and `GRAFANA_ADMIN_PASSWORD` in `.env`, review startup-run and scheduling settings, and use:

```bash
docker compose -f compose.yaml -f compose.monitoring.yaml config --quiet
docker compose -f compose.yaml -f compose.monitoring.yaml up -d --pull always --no-build
```

The overlay adds Prometheus, Grafana, Loki, and a log collector. Grafana defaults to `http://127.0.0.1:3000/d/rewards-accounts`; search diagnostics use `/d/rewards-search-diagnostics`. Set `GRAFANA_PORT` if 3000 is occupied. Grafana initializes its administrator credentials on first startup; changing `.env` later does not reset an existing stored password.

To update the application and the complete local monitoring stack, run:

```bash
git pull --ff-only
docker compose -f compose.yaml -f compose.monitoring.yaml up -d --pull always --no-build
```

Monitoring images also use `pull_policy: always`, while retaining their explicit version tags. Pulling checks those tags; upgrading Grafana or another monitoring component to a different version requires changing its image tag. Dashboard JSON and provisioning files are bind-mounted from `monitoring/grafana`, so `git pull` updates those files separately from images. The dashboard provider reloads dashboard JSON every 30 seconds; restart Grafana after changing provisioning configuration. Keep the named monitoring volumes when updating.

Grafana Cloud uses the metrics overlay `compose.grafana-cloud.yaml` and optional logs overlay `compose.grafana-cloud-logs.yaml`. Follow [docs/monitoring.md](docs/monitoring.md) for credentials, collector setup, and the dashboard installation commands. Those installers write to Grafana Cloud.

The account metrics and persisted search diagnostics track work managed through the Control API. Unknown points and quotas remain distinct from known zeroes. Session-generation jobs do not replace rewards observations. Monitoring overrides retain the application's existing startup-run and scheduling settings.

## Persistence and Maintenance

| Location                  | Contents                                                                                                  |
| ------------------------- | --------------------------------------------------------------------------------------------------------- |
| `.env`                    | Local credentials and environment settings.                                                               |
| `config.json`             | Local runtime settings; Docker links this to its mounted config.                                          |
| `config/config.json`      | Docker's persisted runtime settings, initialized on first start and subject to `CONFIG_*` overrides.      |
| `config/schedule.json`    | Default saved schedule location.                                                                          |
| `config/run-history.json` | Completed Control API or `start:tracked` run summaries.                                                   |
| `sessions/sessions.db`    | Default SQLite session store, with cookies, fingerprints, region metadata, and search completion records. |
| `diagnostics/`            | Failure captures and Control API-managed search diagnostic logs.                                          |
| Named monitoring volumes  | Grafana, Prometheus, Loki, and collector state.                                                           |

The session directory is configurable through `sessionPath`; database WAL files can exist alongside `sessions.db`. Stop jobs and services using the store before taking an offline backup, and preserve its private permissions. Back up configuration and required runtime state before an update. Avoid `docker compose down -v` when retaining monitoring data.

Session maintenance commands have explicit scopes:

```bash
npm run clear-sessions -- list
npm run clear-sessions -- email user@example.com
npm run clear-sessions -- all
```

The last two delete saved login state; stop active runs first. `npm run clear-diagnostics` deletes the entire root diagnostics directory, including search logs, so retain evidence needed for troubleshooting before using it.

## Troubleshooting

| Symptom                                        | First checks                                                                                                |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Missing compiled entry point or stale behavior | Run `npm run build`; API JavaScript is copied into `dist`.                                                  |
| No configured accounts                         | Check `ACCOUNT_N_EMAIL` entries and the working directory without printing credentials.                     |
| Chromium missing or fails to launch            | Reinstall the matching browser revision; check Linux libraries and display/headless settings.               |
| Background login requires an interactive code  | Complete manual login on a graphical desktop, then reuse its saved sessions.                                |
| API rejects requests or cannot bind            | Check the matching token, binding/origin rules, and port availability; choose another `API_PORT` if needed. |
| Docker changes reset on startup                | Check `CONFIG_*` environment overrides, which re-apply on every container startup.                          |
| Grafana shows Unknown or no observations       | Check API-managed run history, scraper authentication, and collector health; unknown does not mean zero.    |
| Search diagnostic file is absent               | Confirm runs are API-managed and inspect diagnostics directory permissions and disk space.                  |

Treat captures and logs as sensitive: account identifiers and page content may still be present even where credentials are redacted. Share only the minimum redacted evidence needed to diagnose the issue.
