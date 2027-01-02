# Summonarr — Docker deployment

Deploy Summonarr from the pre-built GHCR image. Two containers: the Summonarr app (Next.js + internal cron loop) and Postgres 17. This is the **supported install path**.

Prefer building from source? See the root [`docker-compose.yml`](../docker-compose.yml) and the [Building the image yourself](../README.md#building-the-image-yourself) section of the main README.

## Table of contents

1. [Prerequisites](#prerequisites)
2. [Quick start](#quick-start)
3. [First-run checklist](#first-run-checklist)
4. [Environment variables](#environment-variables)
5. [Sub-path deployment (`BASE_PATH`)](#sub-path-deployment-base_path)
6. [Internal cron schedule](#internal-cron-schedule)
7. [Webhooks](#webhooks)
8. [Security hardening (operational)](#security-hardening-operational)
9. [Connecting external services](#connecting-external-services)
10. [Backups & restore](#backups--restore)
11. [Health, observability, troubleshooting](#health-observability-troubleshooting)
12. [Recovery — admin locked out](#recovery--admin-locked-out)
13. [Upgrading](#upgrading)
14. [Common commands](#common-commands)

> **Production deployments should sit behind a TLS-terminating reverse proxy** (Nginx, Caddy, Traefik, …). Configure the proxy to forward `Host`, `X-Forwarded-For` / `X-Real-IP`, and `X-Forwarded-Proto`; then set `AUTH_URL=https://your.domain` and `TRUST_PROXY=true` in `.env`. With `TRUST_PROXY=true` the app port must be reachable **only through the proxy**, and the proxy must **overwrite** `X-Forwarded-For` — see [Reach the app only through the reverse proxy](#reach-the-app-only-through-the-reverse-proxy-trust_proxytrue). Specific proxy configs are out of scope for this README — consult your proxy's documentation.
>
> **Running without a reverse proxy** (`TRUST_PROXY` unset or `false`) puts the app in **local-only mode**, which is appropriate *only* behind network controls or on a genuinely private host — a LAN-only machine, a loopback-bound port, or one firewalled off from the internet. That mode is gated by the client-supplied `Host` header alone, which is spoofable and therefore not a security boundary, so production requires the explicit `SUMMONARR_ALLOW_LOCAL_ONLY=true` acknowledgement and refuses to start without it.

## Prerequisites

You only need two files (`docker-compose.yml` and `.env`) — there's no need to clone the source tree. Before downloading them, get the following ready:

### Tools

- **Docker** 20.10+ with the **Compose v2** plugin (`docker compose …`, not `docker-compose …`)
- A machine with outbound HTTPS so Summonarr can reach TMDB, Plex, Jellyfin, Radarr, Sonarr, MDBList/OMDB (optional), and your OIDC provider (optional)

### TMDB credential (free)

Get one at [themoviedb.org/settings/api](https://www.themoviedb.org/settings/api). Use a **v4 Read Access Token** (`TMDB_READ_TOKEN`).

### Secrets to generate up front

Run these now and keep the output handy — you'll paste each value into `.env` in the next step. **Generate each one independently — don't reuse a value across variables.**

```bash
# NEXTAUTH_SECRET, CRON_SECRET, POSTGRES_PASSWORD, BACKUP_DB_PASSWORD
openssl rand -base64 32

# TOKEN_ENCRYPTION_KEY (must be exactly 64 hex chars / 32 bytes)
openssl rand -hex 32
# or:
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

### Public URL

Decide what URL the app will live at — `http://localhost:3001` for a local trial, or your real hostname (e.g. `https://requests.example.com`) for production. You'll set this as `AUTH_URL`. The app refuses to boot in production without it.

### Optional upstream services

Anything you want to wire up later: Plex, Jellyfin, Radarr, Sonarr, SMTP, an OIDC IdP (Authelia/Authentik/Keycloak/Auth0/Okta/…). None of these need to be ready before first boot — you wire them up in the running app under **Admin → Settings**.

## Quick start

```bash
# 1. Make a directory and download the two files you need
mkdir summonarr && cd summonarr
curl -fsSL -O https://raw.githubusercontent.com/summonarr/summonarr/main/docker-container/docker-compose.yml
curl -fsSL -o .env https://raw.githubusercontent.com/summonarr/summonarr/main/docker-container/.env.example

# 2. Configure
${EDITOR:-vi} .env   # paste in the values you generated above

# 3. Launch
docker compose up -d

# 4. Watch it come up
docker compose logs -f summonarr
```

Open the URL you set as `AUTH_URL` (e.g. <http://localhost:3001>). **The first user to register is auto-promoted to `ADMIN`** — create your account before exposing the app publicly.

Minimum variables you must set in `.env` before the first `docker compose up`:

```dotenv
TMDB_READ_TOKEN=...          # v4 bearer token
NEXTAUTH_SECRET=...          # ≥ 32 chars
AUTH_URL=http://localhost:3001
CRON_SECRET=...              # ≥ 32 chars
POSTGRES_PASSWORD=...
TOKEN_ENCRYPTION_KEY=...     # exactly 64 hex chars (32 bytes)
TRUST_PROXY=false            # set to "true" when behind Nginx/Traefik/Caddy
SUMMONARR_ALLOW_LOCAL_ONLY=true   # required with TRUST_PROXY=false — see below
```

> **`SUMMONARR_ALLOW_LOCAL_ONLY=true` is required for the LAN/localhost setup above.** With `TRUST_PROXY=false` the app runs in **local-only mode**, where the only thing separating it from the internet is the `Host` header the *client* sends — and `Host` is trivially spoofed, so it is **not** an access control. Production refuses to boot in that mode until you acknowledge it with this variable. Set it only if this host is genuinely private: a LAN-only machine, a loopback-bound port, or one firewalled off from the internet. **If you expose Summonarr to the internet, drop this variable, put it behind a reverse proxy, and set `TRUST_PROXY=true`** — the opt-in is not a substitute, and it cannot unlock a public `AUTH_URL` (that combination is refused either way).

Everything else (`BACKUP_DB_PASSWORD`, `OIDC_*`, schedule overrides, …) is optional — see [Environment variables](#environment-variables). Jellyfin is configured in-app (Admin → Settings → Media), not via env var.

## First-run checklist

1. `docker compose up -d`, then watch `docker compose logs -f summonarr` for:
   - `Syncing database schema...` (from `prisma db push`)
   - `Starting Summonarr...`
   - `Cron started. …`
   - `Play history polling started (every 5s)`
2. Browse to `AUTH_URL` (e.g. <http://localhost:3001>). **Register the first account — it is auto-promoted to `ADMIN`.**
3. Open **Admin → Settings** and wire up the services you want:
   - **Plex** — URL + token (or sign in via plex.tv), then pick libraries.
   - **Jellyfin** — paste an API key from the Jellyfin dashboard, then pick libraries.
   - **Radarr / Sonarr** — base URL, API key, default quality profile, and root folder. (No language-profile field — Sonarr v3 dropped it; season monitoring and search-on-add are handled automatically.)
   - **Webhooks** — set a Radarr/Sonarr webhook secret and copy the generated URL into each service's Connect → Webhook settings.
   - **Discord / SMTP / Push** — optional notification channels (all configured in-app, see [Connecting external services](#connecting-external-services)).
4. Click **Resync** on Plex/Jellyfin for the first full library pull. From there the internal cron loop takes over on `SYNC_INTERVAL`.

## Environment variables

The canonical, commented list lives in [`.env.example`](./.env.example) (also viewable on GitHub). Summary table follows.

### Required

The app refuses to boot in production if any of these are missing or invalid.

| Variable               | Constraints                                | Purpose                                                                                                                                                                                  |
| ---------------------- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TMDB_READ_TOKEN`      | v4 bearer token                            | Required TMDB credential. Sent as a header, so the key never leaks into upstream access logs.                                                                                           |
| `NEXTAUTH_SECRET`      | **≥ 32 chars**                             | Signs JWT session tokens. `openssl rand -base64 32`. To rotate it without signing everyone out, see `NEXTAUTH_SECRET_PREVIOUS` under [Rotating `NEXTAUTH_SECRET`](#rotating-nextauth_secret).                     |
| `AUTH_URL`             | Absolute URL incl. scheme                  | Public URL of the app. Pins the app's own base URL (used for redirects, the OIDC callback, trusted-origin/CSRF checks, and cookie-`Secure` detection) and blocks Host-header injection behind a proxy. Use `https://…` in production so session cookies get the `Secure` + `__Host-` treatment. |
| `CRON_SECRET`          | **≥ 32 chars**                             | Bearer token for `/api/sync*` and `/api/cron*`. The internal cron loop reads this from the container environment.                                                                        |
| `POSTGRES_PASSWORD`    | any; `openssl rand -base64 32` recommended | Password for the bundled Postgres. The entrypoint URL-encodes this and derives `DATABASE_URL` from it automatically. Can instead be a file mount — see [Move secrets to file mounts](#move-secrets-to-file-mounts). |
| `TOKEN_ENCRYPTION_KEY` | **exactly 64 hex chars** (32 bytes)        | AES-256-GCM key for encrypting Plex/Jellyfin/Radarr/Sonarr API keys, SMTP passwords, push-subscription tokens, and OAuth accounts at rest. `openssl rand -hex 32`.                       |
| `TRUST_PROXY`          | `"true"` (public) or unset (LAN)           | `true` behind a trusted reverse proxy — enables per-IP rate limiting from `X-Forwarded-For`. Anything else falls back to per-User-Agent rate-limit buckets (a client can change its User-Agent at will) and the spoofable local-only Host guard. **Required for any internet-facing deployment:** when `AUTH_URL` is a public host the app refuses to boot in production without `TRUST_PROXY=true`. Forwarded client-IP headers (`X-Forwarded-For` / `X-Real-IP`) are read **only** when this is exactly `"true"`. With `true`, publish the app port to the proxy only (`"127.0.0.1:3001:3000"`) and have the proxy overwrite `X-Forwarded-For` — see [Reach the app only through the reverse proxy](#reach-the-app-only-through-the-reverse-proxy-trust_proxytrue); the app logs this reminder at every boot. |
| `SUMMONARR_ALLOW_LOCAL_ONLY` | `"true"` to enable; default off      | **Required whenever `TRUST_PROXY` is not `"true"`** — production refuses to boot in local-only mode without it. Local-only mode is gated solely by the client-supplied, spoofable `Host` header, so it is safe only on a genuinely private host (LAN-only, loopback-bound, or firewalled). Set it to acknowledge that your network provides the access control. It cannot unlock a public `AUTH_URL`. |
| `SUMMONARR_DEFAULT_LOCALE` | `en` (default), `es`, `fr`, `de`, `pt` (Brazilian), `it` or `zh` (Simplified) | Default interface language for browsers whose language isn't supported, and for emails, push notifications and Discord messages to users who have never picked a language. A region tag (`pt-BR`, `zh-CN`) is accepted and read on its language part. Each user can still choose their own language from the account menu. |

### Strongly recommended in production

| Variable              | Constraints         | Purpose                                                                                                                                                  |
| --------------------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BACKUP_DB_PASSWORD`  | **≥ 12 chars**      | **Required** to enable the Backup & Restore admin page — export and import return `503` without it. Losing it makes every prior encrypted backup unrecoverable. |
| `BACKUP_MAX_RESTORE_MB` | integer MB, default `4096` | Largest decrypted backup a restore will accept. Restores stream to a temp file, so this bounds disk (`/tmp`) and time, not memory; the restore transaction timeout scales with size. Raise it for very large servers. |
| `RESTORE_TMP_DIR` | path, optional | Where a restore stages the uploaded dump and its statements. Unset, the app picks `/data/temp` (created on demand, on the container disk) or `/tmp`, whichever has more free space (the compose `/tmp` is a 128 MB RAM tmpfs). Needs about twice the dump size free. |
| `AUTH_TRUSTED_ORIGIN` | Comma-separated URLs | Extra origins allowed to make authenticated API calls (staging URL, internal hostname, LAN IP, …).                                                       |

### Sign-in / identity (optional)

| Variable             | Constraints                                                 | Purpose                                                                                                            |
| -------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `OIDC_ISSUER`        | Absolute **https** URL; must serve `.well-known/openid-configuration` (an `http://` issuer is refused and the SSO tab is hidden) | Any OIDC provider (Authelia, Authentik, Keycloak, Auth0, Okta, …). Must be set together with the client id/secret. |
| `OIDC_CLIENT_ID`     | provider-defined                                            | Client ID registered with the IdP.                                                                                 |
| `OIDC_CLIENT_SECRET` | provider-defined                                            | Client secret from the IdP.                                                                                        |
| `OIDC_DISPLAY_NAME`  | free-form; default `SSO`                                    | Optional label shown on the login button.                                                                          |
| `SUMMONARR_ALLOW_OAUTH_FIRST_ADMIN` | `"true"` to enable; default off                 | Lets the first Plex / Jellyfin / OIDC sign-in bootstrap as ADMIN. Off by default — normally the first **local** registration becomes admin. Enable only for OAuth-only deployments. |
| `SUMMONARR_DISABLE_MFA_ENFORCEMENT` | `"true"` to enable; default off                 | Escape hatch for **Admin → Settings → Authentication → Require two-factor for administrators**: switches off the redirect that sends a password-signed-in admin without two-factor to enrollment. It does not remove anyone's existing two-factor — for a locked-out admin use `reset-password.mjs … --reset-mfa` (see [Recovery — admin locked out](#recovery--admin-locked-out)). |
| `SUMMONARR_ALLOW_SETUP_RESTORE` | `"true"` to enable; default off                     | Re-enables the **pre-authentication** first-run database restore (`/api/setup/import*`) on an internet-facing instance (`TRUST_PROXY=true`), where it is disabled by default. That path authenticates with `BACKUP_DB_PASSWORD` alone, so while no admin account exists it is a database-takeover surface — set it only for the duration of a first-run restore and **unset it as soon as the admin account exists** (the app warns at boot while it's on). LAN/loopback deployments don't need it. See [Block `/api/setup/*` until first-run completes](#block-apisetup-until-first-run-completes). |

Plex OAuth is configured inside the app (**Admin → Settings → Plex**), not through environment variables.

### Schedule tuning (optional)

All intervals are in seconds and already have sensible defaults. The compose file passes these through to the container, so you can override any of them via `.env`:

| Variable                     | Default | What it schedules                                                  |
| ---------------------------- | ------- | ------------------------------------------------------------------ |
| `SYNC_INTERVAL`              | `3600`  | Plex + Jellyfin library sync + Radarr/Sonarr wanted refresh.       |
| `UPCOMING_SYNC_INTERVAL`     | `86400` | TMDB upcoming titles.                                              |
| `RATINGS_SYNC_INTERVAL`      | `86400` | Ratings refresh.                                                   |
| `LIST_CACHE_SYNC_INTERVAL`   | `21600` | Discover-page list cache.                                          |
| `WARM_ACTIVITY_INTERVAL`     | `1800`  | Pre-computes the 365-day activity heatmap.                         |
| `WARM_MDBLIST_INTERVAL`      | `86400` | MDBList cache warmer.                                              |
| `WARM_OMDB_INTERVAL`         | `86400` | OMDB cache warmer.                                                 |
| `PLAY_HISTORY_SYNC_INTERVAL` | `5`     | Active-session poll (fast loop, decoupled from the 60s main tick). |
| `PURGE_SESSIONS_INTERVAL`    | `86400` | Expired auth-session purge.                                        |
| `PURGE_NOTIFICATIONS_INTERVAL` | `86400` | Notification inbox retention purge.                              |
| `NOTIFICATION_READ_RETENTION_DAYS` | `90` | Read notifications older than this are deleted (minimum 7, maximum 36500). |
| `NOTIFICATION_RETENTION_DAYS` | `365`  | Any notification, read or not, older than this is deleted (minimum 7, maximum 36500; never below the read value). |
| `SCRUB_AUDIT_PII_INTERVAL`   | `86400` | Audit-log PII scrubber.                                            |
| `TRASH_SYNC_INTERVAL`        | `86400` | TRaSH-Guides quality profile refresh.                              |
| `PLEX_WATCHLIST_SYNC_INTERVAL` | `1800` | Plex watchlist auto-request (a no-op unless *Watchlist auto-request* is enabled in Features). |
| `UPSTREAM_WATCH_SYNC_INTERVAL` | `86400` | Plex/Jellyfin's own watch records for the *Never Watched* report (a no-op while Never Watched and Library cleanup are both off). |
| `WATCH_SYNC_INTERVAL` | `300` | *Watch sync*: keeps each admin-paired Plex and Jellyfin account's watched status in step, in the pair's direction (a no-op while the feature is off). |
| `ARR_WATCH_INTERVAL` | `900` | Radarr/Sonarr monitor: low disk space, failed downloads and downloads newly needing attention, sent to your notification channels (skipped while no Radarr/Sonarr is configured). |
| `ARR_SNAPSHOT_INTERVAL` | `300` | How often the admin Radarr/Sonarr pages are re-read in the background so they open on recent data. Each page keeps its own pace by priority (queue and health every 5 minutes, Missing, history, calendar and titles every 10, Arr System every 15); only pages an admin opened in the last day are re-read. |
| `WARM_RECOMMENDATIONS_INTERVAL` | `43200` | *For You* recommendations rebuild. |
| `WARM_LIBRARY_INTERVAL` | `86400` | Library metadata and suggestion pre-warm. |
| `CRON_RETRY_INTERVAL` | `300` | Wait before retrying a cron job that failed. |

Each job also has a URL override (`SYNC_URL`, `UPCOMING_SYNC_URL`, `RATINGS_SYNC_URL`, … — the `_CRON_JOBS` table in `docker-entrypoint.sh` lists them) for pointing a job at another endpoint. The call follows the URL's scheme, so an override may be `https://…`; the built-in loopback URLs are plain http.

### Advanced / rarely needed

| Variable                       | Constraints                      | Purpose                                                                                                                                                         |
| ------------------------------ | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BASE_PATH`                    | **build-time only**; starts with `/`, no trailing `/` | Serve under a subpath, e.g. `/request`. Baked into the client bundle at build, so a runtime env var can't move the app. Don't set a runtime value that differs from the build value: the server-side redirects, the OIDC callback, the email-confirm link, the cron loop and the health probe read it at runtime and would then point at the wrong prefix. See [Sub-path deployment](#sub-path-deployment-base_path). |
| `TRUSTED_PROXY_HOPS`           | integer; default `1`             | Number of trusted reverse proxies in front of the app. Selects which `X-Forwarded-For` entry (Nth from the right) is the real client IP for per-IP rate limiting. Only relevant when `TRUST_PROXY=true`; raise it if you chain proxies (e.g. Cloudflare → Nginx). Capped at `5`; a value that isn't a whole number from 1 to 5 falls back (a typo to `1`), and the boot log says which value is used. |
| `SUMMONARR_VERSION`            | image tag; default `latest`      | Pin the GHCR image tag. Example: `SUMMONARR_VERSION=0.41.7` (no `v` — the published tags are bare semver).                                                                                                   |
| `SUMMONARR_PRE_UPGRADE_DUMP_DIR` | writable dir in the container; default unset (off) | Take a `pg_dump` here before a schema-changing upgrade. Mount a volume at it. See [Pre-upgrade safety dump](#pre-upgrade-safety-dump-opt-in). `SUMMONARR_PRE_UPGRADE_DUMP_KEEP` (default `3`) and `SUMMONARR_PRE_UPGRADE_DUMP_TIMEOUT` (seconds, default `900`) tune it. |
| `SUMMONARR_ACCEPT_DATA_LOSS`   | `true` to enable; default unset  | Apply schema changes with `--accept-data-loss`. Applies on **every** boot while set (a warning is logged each time) — unset it after the boot that needs it. |
| `DELAYED_JOBS_MAX_PENDING`     | integer; default `500`           | Upper bound on queued+running jobs. Raise only if you see delayed-job drops in the logs.                                                                        |
| `DELAYED_JOBS_MAX_QUEUE`       | integer; default `100`           | Max jobs waiting to be picked up (included in pending).                                                                                                         |
| `DELAYED_JOBS_MAX_CONCURRENCY` | integer; default `4`             | Concurrent workers draining the queue.                                                                                                                          |
| `DATABASE_POOL_MAX`            | integer 1–100; default `5`       | Size of the app's Postgres connection pool. Syncs, cron jobs and interactive transactions share it with web requests; raise it for a busy install (and keep it under Postgres's `max_connections`). Anything that isn't a whole number from 1 to 100 keeps the default. |
| `SSE_MAX_LISTENERS`            | integer; default `500`           | Concurrent real-time (SSE) connection cap; also raises the emitter listener limit so the two stay in lockstep. Raise for large/heavily multi-tabbed deployments. |
| `/run/secrets/cron_secret`     | file mount                       | If mounted (Docker/Swarm secret), the entrypoint reads `CRON_SECRET` from the file so it doesn't appear in `docker inspect`. Takes precedence over the env var. |
| `/run/secrets/postgres_password` | file mount                     | If mounted, the entrypoint (and the `scripts/*.mjs` operator scripts) read `POSTGRES_PASSWORD` from the file. Takes precedence over the env var. See [Move secrets to file mounts](#move-secrets-to-file-mounts). |
| `SUMMONARR_DB_WAIT_SECONDS`    | integer; default `60`            | How long boot waits for the bundled Postgres to answer before carrying on (`db push` then reports the failure). Covers a host reboot, where Docker restarts both containers together and compose's `depends_on` doesn't apply. |

## Sub-path deployment (`BASE_PATH`)

> **`BASE_PATH` is a BUILD-TIME setting.** Next.js inlines it into the client bundle, so it **cannot** be changed by a runtime env var. Don't set `BASE_PATH=` in `.env` for the prebuilt image: the pages stay at the root, while the server-side redirects, the OIDC callback, the email-confirm link, the cron loop and the health probe read the runtime value and would point at the prefix — a value that differs from the build value breaks them. The published image is built **without** a sub-path, so serving under one requires building your own image.

Running Summonarr at `https://example.com/request` instead of a dedicated hostname:

1. Build an image with the prefix baked in, and point your compose service at it:

   ```bash
   docker build --build-arg BASE_PATH=/request -t summonarr:subpath .
   ```

   Then set `image: summonarr:subpath` (or a `build:` block passing the same `--build-arg`) for the `summonarr` service.
2. Set `AUTH_URL=https://example.com/request`, and make sure `.env` has **no** `BASE_PATH` line — not even an empty `BASE_PATH=` (templates before this change shipped one; delete it or comment it out). An empty value overrides the prefix baked into your image.
3. Configure the proxy to forward requests under `/request/` **without stripping the prefix** — Summonarr's router expects to see the full path. Example for Nginx:

   ```nginx
   location /request/ {
     proxy_pass         http://127.0.0.1:3001;
     proxy_http_version 1.1;

     proxy_set_header Host              $host;
     proxy_set_header X-Real-IP         $remote_addr;
     # Overwrite, never pass a client-supplied value through — see
     # "Reach the app only through the reverse proxy" below.
     proxy_set_header X-Forwarded-For   $remote_addr;
     proxy_set_header X-Forwarded-Proto $scheme;
   }
   ```

4. `docker compose up -d --force-recreate summonarr`.

The internal cron loop and the container health probe read `BASE_PATH` from the image env (baked in at build), so they target the prefixed paths automatically — as long as `.env` does not set `BASE_PATH` itself (step 2). **Caveat:** web-push service-worker registration is not sub-path-aware, so push notifications may not work under a sub-path.

## Internal cron schedule

The container runs its own cron loops (see `docker-entrypoint.sh`). They POST to each sync endpoint with `Authorization: Bearer $CRON_SECRET` over `http://localhost:3000`, so the secret never leaves the container. The long jobs (library sync, warm-ups, purges, watch sync) run one after another, so watch sync waits while a long sync or warm-up is running (one run of it may itself take up to 20 minutes); the Radarr/Sonarr monitor and the admin Radarr/Sonarr page refresh run in a second loop, so a long sync can't hold them back. Play history is polled by its own long-lived process every `PLAY_HISTORY_SYNC_INTERVAL`. The `Cron started.` line at boot lists the interval each job actually uses, and a value that isn't a whole number of seconds is logged with the default it falls back to.

Jobs that run on startup to warm caches:

- `/api/sync` — library + Radarr/Sonarr wanted
- `/api/cron/warm-list-cache`
- `/api/cron/warm-activity`

Jobs staggered after startup to avoid a thundering herd:

| Job                    | First run after start |
| ---------------------- | --------------------- |
| Upcoming sync          | +120s                 |
| Ratings sync           | +180s                 |
| MDBList warmer         | +240s                 |
| OMDB warmer            | +300s                 |
| Admin Radarr/Sonarr page refresh | +300s       |
| TRaSH-Guides sync      | +360s                 |
| Plex watchlist sync    | +420s                 |
| For You recommendations | +480s                |
| Auth-session purge     | +600s                 |
| Radarr/Sonarr monitor  | +660s                 |
| Library pre-warm       | +720s                 |
| Watch sync             | +780s                 |
| Notification purge     | +840s                 |
| Audit-log PII scrubber | +900s                 |
| Media servers' watch records | +1020s          |

After the initial staggered fire, each job repeats on its own interval from [Schedule tuning](#schedule-tuning-optional).

Trigger sync manually if you need to:

```bash
curl -X POST \
  -H "Authorization: Bearer $CRON_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"full": true}' \
  http://localhost:3001/api/sync
```

The orchestrator `/api/sync` always runs a full pass and ignores the request body. The `{"full": true}` flag matters only on the **per-source** routes `/api/sync/plex` and `/api/sync/jellyfin` (what the admin **Resync** button calls): `true` does an atomic delete-and-replace; omitting it uses the default `recentOnly` path (insert-only within a 2-hour window). The internal cron loop sends no body at all.

## Webhooks

**Only Radarr and Sonarr have webhook handlers.** They authenticate each request against the configured secret using SHA-256 + `timingSafeEqual`. Configure the secret(s) in **Admin → Settings → Media** (the Radarr/Sonarr panels), then use the **Copy webhook URL** button — it embeds the secret for you.

> **There is no Plex or Jellyfin webhook.** Those routes were removed. Plex real-time activity comes from a Server-Sent Events stream (`/:/eventsource/notifications`) — **no Plex Pass required** — and Jellyfin activity comes from the 5-second play-history poller. Both are automatic once you configure the server URL + token/key under Admin → Settings → Media; there is nothing to register in Plex or Jellyfin.

Each instance reads its own secret (`radarrWebhookSecret`, `sonarrWebhookSecret`, and the 4K variants `radarr4kWebhookSecret` / `sonarr4kWebhookSecret`). A single legacy `webhookSecret` is accepted as a fallback for the HD instances. The supplied token selects which instance the event belongs to, so set a distinct secret per instance if you run separate HD and 4K Radarr/Sonarr.

Two equivalent auth modes are supported — pick whichever the upstream service allows:

```
# Header (accepted)
Authorization: Bearer <WEBHOOK_SECRET>

# Query-string (what Radarr/Sonarr use — their webhook UIs have no header field)
https://requests.example.com/api/webhooks/sonarr?token=<WEBHOOK_SECRET>
```

Endpoints:

| Service | URL                                              |
| ------- | ------------------------------------------------ |
| Sonarr  | `${AUTH_URL}/api/webhooks/sonarr?token=<secret>` |
| Radarr  | `${AUTH_URL}/api/webhooks/radarr?token=<secret>` |

The quickest way is **Admin → Download Queue** (or **Settings → Integrations → Webhooks**): each Radarr/Sonarr instance has a **Set up webhook** button that creates this entry for you — with the right token and triggers, pointed at the Summonarr address you give it (use the address Radarr/Sonarr reach Summonarr on, e.g. `http://summonarr:3000` on a shared Docker network) — and the same panel flags an instance whose webhook is missing, carries an old token, or lacks a trigger. Radarr/Sonarr test the URL before saving, so a successful setup means they reached Summonarr.

To add it by hand instead: in Radarr/Sonarr go to **Settings → Connect → + → Webhook** (method **POST**, leave the header fields blank) and enable **On Import / On Upgrade / On Movie (Series) Delete / On Movie File Delete** (Radarr) **/ On Health Issue / On Health Restored / On Manual Interaction Required**. On Grab is not used. The load-bearing event is the import/grab (`Download`), which flips a request to *Available*. Before applying the flip the handler cross-checks the title against Radarr/Sonarr's own API — but that check is fail-open: if Radarr/Sonarr is unreachable (or the HD/4K variant isn't configured) the flip proceeds optimistically, so the API check is a best-effort guard, not a hard barrier against a forged event. The `?token` secret is the real authentication. The token rides in the URL; see [Security hardening](#security-hardening-operational) for keeping it out of logs. No HMAC payload signing — none of the upstream services sign their bodies.

## Security hardening (operational)

Code-level defenses (CSRF origin checks, SSRF protection via per-request DNS re-resolution, DB-checked session revocation, secrets encrypted at rest, per-IP/-user rate limiting) ship built in. The items below are **deployment-side** hardening that only you can do. None are required for the app to run, but each closes a real exposure on an internet-facing instance.

### Reach the app only through the reverse proxy (`TRUST_PROXY=true`)

With `TRUST_PROXY=true`, Summonarr takes each request's client IP from `X-Forwarded-For` (the `TRUSTED_PROXY_HOPS`-th entry from the right). Per-IP rate limits, audit and device rows, and the machine-session IP allowlist all key on that address. The header is only as honest as the path to the port: **anyone who can reach the app port without going through the proxy writes it themselves**, and gets a fresh rate-limit budget per forged address.

The shipped `docker-compose.yml` publishes `"3001:3000"` on **every** interface. That default is left alone so an existing LAN deployment keeps working, so on an internet-facing host change it yourself:

1. **Publish the port to the proxy only.** When the proxy runs on the same host, bind it to loopback:

   ```yaml
   ports:
     - "127.0.0.1:3001:3000"
   ```

   When the proxy runs in another container, drop `ports:` entirely and put both containers on one Docker network (the proxy then reaches `summonarr:3000`). Either way, check from another machine that `http://<host-ip>:3001` no longer answers.
2. **Have the proxy overwrite `X-Forwarded-For`** with the address that connected to it, so a client-supplied value never reaches the app whatever `TRUSTED_PROXY_HOPS` says. In nginx that is `proxy_set_header X-Forwarded-For $remote_addr;` (not `$proxy_add_x_forwarded_for`), plus `proxy_set_header X-Real-IP $remote_addr;`. Caddy (v2.5+) and Traefik already discard a client-sent `X-Forwarded-For` by default; keep their trusted-proxy lists empty unless another proxy sits in front of them. With chained proxies (e.g. Cloudflare → nginx), only the internet-facing one overwrites; the ones behind it append, and `TRUSTED_PROXY_HOPS` is the number of proxies.

The app logs a reminder of both points at every boot while `TRUST_PROXY=true`.

### Keep webhook tokens out of proxy logs

Radarr/Sonarr webhook UIs have no header field, so the secret rides in the query string (`?token=…`). That value can land in reverse-proxy access logs, WAF logs, and `Referer` headers. The compare is timing-safe and the secret is per-instance, but **treat any logged token as compromised**.

- Don't log the webhook requests (or strip their query string). Nginx:

  ```nginx
  location ~ ^/api/webhooks/ {
      access_log off;                       # these requests carry ?token=
      proxy_pass http://summonarr:3000;
  }
  ```

  If you need the logs, define an `http`-scope `log_format` that uses `$uri` (which excludes the query string) instead of `$request`, and reference it here. Caddy: filter the `request>uri` field or disable access logging on `/api/webhooks/*`. Traefik: don't capture the full request URL in `accessLog.fields`.
- Use a long random per-instance secret and **rotate** it (regenerate in Admin → Settings → Media) if a URL was ever logged or shared.

### Block `/api/setup/*` until first-run completes

The setup/import routes are **intentionally public while the instance has zero users** — that is what lets you restore a backup *before* the first login. On an internet-exposed fresh instance, a weak or leaked `BACKUP_DB_PASSWORD` could let an attacker replace the database before you register.

On an internet-facing deployment (`TRUST_PROXY=true`) the pre-auth restore is therefore **disabled by default**: it returns `403` unless `SUMMONARR_ALLOW_SETUP_RESTORE=true` is set. To restore a backup on a fresh internet-facing instance, set the flag, complete the restore, then **unset it immediately** — the app warns at boot while it's enabled. LAN/loopback deployments (no `TRUST_PROXY`) keep the first-run restore working with no extra configuration.

- **Register the admin immediately after first boot** — the setup surface closes the moment the first admin exists.
- Until then, block the routes at the proxy. Nginx:

  ```nginx
  location ^~ /api/setup/ { return 403; }   # remove once you've registered the admin
  ```
- Use a strong `BACKUP_DB_PASSWORD` (≥ 20 chars).

### Treat `CRON_SECRET` like a root password

`CRON_SECRET` authenticates `/api/sync*` and `/api/cron*`. If you also enable **machine sessions** (`enableMachineSession=true`, Admin → Settings), possession of `CRON_SECRET` can mint a 15-minute **admin** cookie — so the secret is effectively an admin credential.

- Keep `enableMachineSession=false` unless you need API automation that holds an admin cookie.
- If you enable it, **always** set `machineSessionAllowedIps` to the automation host(s) — an empty allowlist accepts any caller IP. (The app now rejects enabling machine sessions with an empty allowlist, but set it deliberately.)
- Prefer the file mount `/run/secrets/cron_secret` so the secret never appears in `docker inspect`.
- **Rotate `CRON_SECRET` immediately if it leaks** (compose files, CI logs, backups).

### Rotating `NEXTAUTH_SECRET`

Changing `NEXTAUTH_SECRET` on its own signs every user out. For a **planned** rotation, keep the old value as `NEXTAUTH_SECRET_PREVIOUS` (≥ 32 chars) and restart:

```bash
NEXTAUTH_SECRET_PREVIOUS=<the current value>
NEXTAUTH_SECRET=<a new value from: openssl rand -base64 32>
```

The previous secret only verifies; nothing new is signed with it. Browser sessions move to the new secret on their next request. **iOS sessions are never re-issued**, so a device signed in before the rotation keeps working only while `NEXTAUTH_SECRET_PREVIOUS` is set — removing it later signs those devices out (they sign in again). The app refuses to boot with a previous secret shorter than 32 characters or equal to `CRON_SECRET` / `TOKEN_ENCRYPTION_KEY`.

**If `NEXTAUTH_SECRET` leaked, do not set `NEXTAUTH_SECRET_PREVIOUS`** — it would keep accepting tokens forged with the leaked value. Change `NEXTAUTH_SECRET` alone and accept the global sign-out.

### APNs relay trust (iOS push)

iOS notifications reach the App Store app through one APNs relay, `summonapns.gadgetusaf.com`, run by the app's publisher. Apple delivers a push to an app only when it is authenticated with a key from that app's developer account, and that key can't ship inside a self-hosted server, so every Summonarr server sends its iOS pushes through this relay. **The relay can't be self-hosted**: a relay without the publisher's key cannot deliver to the App Store app. Leave `apnsRelayUrl` (Admin → Settings → iOS Push Relay) blank — pointing it anywhere else stops iOS push.

What the relay receives with each push:

- the device's **APNs token**, in clear (it needs it to address the push);
- a **generic alert** for the notification's category, such as "Request approved", in the recipient's language — never a media title or a username;
- the notification's **in-app link**: a tab path, or an issue's opaque id;
- once the device has registered its public key, the real title, text and media link as an **end-to-end-encrypted blob** only that device can read. Without the key, the device shows the generic alert;
- the sending server's IP address, and its relay key if one is set.

The relay has no database. In memory it keeps short-lived rate-limit counters and each token's APNs environment, both lost on restart. Its only output is its log: per-minute delivery counts and error messages, which can include the first eight characters of a device token.

- Set `apnsRelayKey` (Admin → Settings) if the relay operator issues you one. Beyond authenticating this server, a key gives it **its own per-device rate-limit budget** on the relay, so another server pushing to the same device can't exhaust yours. Give **each server a distinct key** — servers sharing a key share one budget.
- Nothing reaches the relay until an iOS device registers for push. If you don't want the relay involved at all, turn off the **Web push notifications** feature switch (`feature.integration.push`) — despite its name, it gates iOS push too, so it also turns off browser push. Two buttons still send when pressed: **Send a test notification** (any user, to their own devices) and the admin's **Send update notice to all iOS devices**.

### Move secrets to file mounts

`docker-compose.yml` passes secrets via the `.env` file, which is visible to `docker inspect <container>` and `docker compose config`. To reduce exposure:

- Restrict the env file: `chmod 600 .env`, and keep it out of version control.
- Mount high-value secrets as files where supported — the entrypoint reads `CRON_SECRET` from `/run/secrets/cron_secret` and `POSTGRES_PASSWORD` from `/run/secrets/postgres_password` (Docker/Swarm secrets); prefer those over the env vars, and extend the same pattern to other secrets your orchestrator supports. The Postgres container takes the same file as `POSTGRES_PASSWORD_FILE`, so one secret serves both:

  ```yaml
  services:
    postgres:
      environment:
        POSTGRES_PASSWORD_FILE: /run/secrets/postgres_password   # replaces POSTGRES_PASSWORD
      secrets: [postgres_password]
    summonarr:
      secrets: [postgres_password]   # and remove POSTGRES_PASSWORD from .env
  secrets:
    postgres_password:
      file: ./secrets/postgres_password   # chmod 600; one line, the password
  ```

  The operator scripts (`scripts/reset-password.mjs` and the rest) read the same file, so the recovery commands below work unchanged.
- Avoid running `docker inspect` / `docker compose config` in shared or CI logs where the output is retained.

### HSTS for subdomains (`includeSubDomains`, `preload`)

Over HTTPS the app sends `Strict-Transport-Security: max-age=31536000` — this host only, for a year. It does **not** add `includeSubDomains` or `preload`: on a deployment at your apex or parent domain (`https://example.com/request`) those would force HTTPS on every sibling subdomain for a year, and `preload` declares consent to the browsers' preload list. That is your decision, not the app's. To opt in, **replace** the header at the reverse proxy (browsers read only the first one, so don't add a second). In nginx:

```nginx
proxy_hide_header Strict-Transport-Security;
add_header Strict-Transport-Security "max-age=31536000; includeSubDomains; preload" always;
```

## Connecting external services

All service wiring is done in the running app (**Admin → Settings**) and persisted to the `Setting` table. Secrets are encrypted at rest with AES-256-GCM via `TOKEN_ENCRYPTION_KEY`.

### Plex

1. Admin → Settings → Plex → paste the server URL and either sign in via plex.tv to grab a token or paste one.
2. Choose libraries to ingest.
3. Click **Resync** for the first full pull.

### Jellyfin

1. Admin → Settings → Media → Jellyfin → paste the server URL and an API key from the Jellyfin dashboard. Saving both turns on Jellyfin sign-in (standard + QuickConnect).
2. Pick libraries. Incremental sync uses a 2-hour `MinDateLastSaved` window, so a missed run is survivable.

### Radarr & Sonarr

1. Admin → Settings → Radarr (or Sonarr) → paste the base URL + API key (Radarr/Sonarr → Settings → General → Security → API Key). Saving runs a `/api/v3/system/status` connection test.
2. Pick a default quality profile and root folder from the dropdowns (live-fetched from the instance). Both are optional — if left blank, Summonarr uses the instance's first profile and first root folder. There is **no** language-profile setting (Sonarr v3 removed it).
3. Set a webhook secret and copy the webhook URL into Radarr/Sonarr (see [Webhooks](#webhooks)).
4. Approving a request adds it to Radarr/Sonarr (monitored, with search-on-add for already-released titles); the wanted-items cache and the import webhook then flip the request to *Available*.

Optional **4K instances** use a parallel set of fields (`radarr4kUrl`, `sonarr4kUrl`, …) and their own webhook secrets.

### OIDC / SSO

Summonarr ships a native OIDC client (`openid-client`) — Authorization Code flow with mandatory PKCE (`S256`), `client_secret_post` token auth, and scopes `openid profile email`. The IdP **must** support discovery (`.well-known/openid-configuration`).

1. Register a new confidential application with your IdP. **Callback / redirect URI:** `${AUTH_URL}/api/auth/oidc/callback` (e.g. `https://requests.example.com/api/auth/oidc/callback`; for a sub-path deploy include the prefix, `https://example.com/request/api/auth/oidc/callback`).
2. Ensure the IdP releases `email` and `name`/`preferred_username` **in the ID token** and asserts `email_verified=true` — Summonarr reads these claims from the ID token and **refuses to create or link an account if the email is unverified or missing**. An unverified address is never copied into a user's notification email.
3. Copy the issuer, client ID, and client secret into your `.env`:

   ```dotenv
   OIDC_ISSUER=https://auth.example.com
   OIDC_CLIENT_ID=summonarr
   OIDC_CLIENT_SECRET=...
   OIDC_DISPLAY_NAME=Authentik    # optional; login-button label, defaults to "SSO"
   ```
4. `docker compose up -d --force-recreate summonarr`. OIDC discovery is cached at boot, so env or IdP-metadata changes require this restart. The "Sign in with …" button then appears automatically.

**Who may sign in** — Admin → Settings → Authentication → *Single sign-on (OIDC) allowlist*. Off by default (anyone the IdP authenticates gets in). You can require membership in one of a list of groups (the claim name is configurable, default `groups`; it is read from the ID token, else from userinfo — tick *Request the groups scope* for IdPs such as Authelia that only release it when asked), require an IdP-verified email in one of a list of domains, and/or allow **existing users only** (no account is ever created on an OIDC sign-in). The groups and domain rules apply to every OIDC sign-in, existing accounts included, on the web and in the iOS app; each refusal is written to the audit log as `AUTH_LOGIN_FAILED` with its reason.

> **Disabling someone at the IdP does not sign them out of Summonarr.** Summonarr checks the IdP only at sign-in: a session it already issued stays valid (iOS app sessions never expire), and the allowlist only refuses their *next* sign-in. To cut someone off, also deactivate them in **Admin → Users** — that ends every session they have.

> **Changing `OIDC_ISSUER`.** An OIDC account is bound to the issuer it signed in under (an IdP's user id is only unique within that IdP), so after pointing `OIDC_ISSUER` somewhere else, existing OIDC users are refused until an admin deals with it. If the new issuer is the *same* identity provider under a new URL (same user ids), clear the stored issuer so each account adopts the new one on its next sign-in: `UPDATE "Account" SET issuer = NULL WHERE provider = 'oidc';` — never do this when moving to a different IdP.

> **First admin & OIDC.** The first OIDC sign-in is **not** auto-promoted to ADMIN — bootstrap your admin via local registration first, and keep that local account as a break-glass login (the recovery script can't reset OIDC users). To let an OAuth/OIDC user become the first admin instead, set `SUMMONARR_ALLOW_OAUTH_FIRST_ADMIN=true`. A self-hosted IdP on a private LAN IP is supported; link-local (`169.254.x`) issuers are blocked by the SSRF policy.

### Notifications (Discord, Email, Web Push)

All three are **optional**, configured in **Admin → Settings** (not via environment variables), stored in the database (secrets encrypted at rest), and each is governed by a default-on feature flag.

> **What a feature flag actually disables.** Flags fall into three classes — `page` (a user-facing page or nav item), `integration` (an upstream service: Radarr/Sonarr/Discord/Plex/Jellyfin/push), and `admin`. Today a flag reliably hides the **page / UI surface** it names, but it does **not** uniformly gate the underlying mirror APIs or every integration code path: disabling a `page` flag removes the page and its nav entry while the corresponding `/api/*` endpoint may still respond, and an `integration` flag does not gate every notification/login/interaction path that touches that service. In particular, switching Plex or Jellyfin off stops library sync and badges but leaves sign-in through that server available while it is configured. Switching Radarr or Sonarr off does stop titles being sent to it: an approval returns to pending with the reason. Treat flags as a UI/visibility control, not a hard security or access boundary — to fully cut off a surface, also remove its configuration (clear the relevant `Setting` keys) or block the route at your reverse proxy.

- **Discord** — uses a **Discord bot** (not a webhook URL). Set the bot token, and optionally a client ID + public key (for slash commands / interaction verification), a guild ID, and channel IDs. Slash commands and buttons need the **guild ID**: the bot answers only interactions from that server (never from DMs or another server it was added to), refuses every one until it is set, and registers its commands to that server only, clearing any global set. New requests/issues post to the configured admin channel (with Approve/Decline buttons on requests); per-user approved/declined/available notifications go to a notify channel or DM. Role-sync on account link is also supported.
- **Email** — two backends selectable via `emailBackend`: **SMTP** (set `smtpHost`, optional `smtpPort` [default 587 STARTTLS; 465 = implicit TLS], `smtpUser`/`smtpPassword`, `smtpFrom`) or **Resend** (`resendApiKey`, `resendFrom`). Admin notifications send whenever email is configured; user-facing emails require toggling `enableUserEmails`.
- **Web Push** — VAPID keypairs are **auto-generated** and stored on first use; no admin action and no env var is required. iOS push goes through the app publisher's APNs relay, which can't be self-hosted; notification text is end-to-end encrypted (see [APNs relay trust](#apns-relay-trust-ios-push)).

### Ratings & metadata enrichment (optional)

TMDB (the only required upstream) is set via the `TMDB_READ_TOKEN` env var. Additional ratings/metadata providers are **optional** and configured in **Admin → Settings** (encrypted at rest), not via env vars: **OMDb** (`omdbApiKey`), **MDBList** (`mdblistApiKey`), and **ipinfo.io** (`ipinfoToken`, for play-history geolocation). Leaving them blank simply omits those ratings/columns.

## Backups & restore

With `BACKUP_DB_PASSWORD` set, **Admin → Backup & Restore** enables:

- **Export** — an AES-256-GCM + PBKDF2-SHA256-encrypted `.sql.enc` of the full database.
- **Restore** — upload an encrypted dump and import it.

The password is sourced from the environment (not the UI): a compromised admin account can still *trigger* a backup, but the resulting file is unreadable without shell/env access to the server. **Lose this password and every prior backup is unrecoverable.** Store it in a password manager alongside your other secrets.

For disaster-recovery, also back up the Postgres volume directly:

```bash
# Dump (plain text; pair with BACKUP_DB_PASSWORD-encrypted dumps for defence in depth)
docker compose exec -T postgres pg_dump -U summonarr summonarr > summonarr.sql

# Restore onto a fresh volume
docker compose exec -T postgres psql -U summonarr -d summonarr < summonarr.sql
```

## Health, observability, troubleshooting

- **Health endpoint** — `GET /api/health` returns a lightweight JSON payload. It's the Docker `healthcheck` target: the image's `HEALTHCHECK` and both compose files probe it with busybox `wget` (no Node process per probe). Its start period is 5 minutes, because the database wait, an opt-in pre-upgrade dump and `prisma db push` all run before the server starts; the first passing probe ends it early. If you run the pre-upgrade dump on a large database under Swarm or an autoheal sidecar (anything that restarts an *unhealthy* container), raise `start_period` further. Under a sub-path deployment the probe targets `${BASE_PATH}/api/health` (the image bakes `BASE_PATH` into both the probe and the cron loop), so prefix the path when probing manually. Run the command through the container's own shell (single quotes) so `BASE_PATH` and `PORT` are the container's values, not your host's, and pass `-Y off` so a configured `http_proxy` is not used for the loopback call:
  ```bash
  docker compose exec summonarr sh -c 'wget -Y off -qO- "http://127.0.0.1:${PORT:-3000}${BASE_PATH}/api/health"'
  ```
- **Debug endpoint** — admin-only. `GET /api/admin/debug/arr-state?tmdbId=<id>&type=movie|tv` dumps cache rows, `attachArrPending` output, a live Radarr/Sonarr probe, the tvdb→tmdb mapping, wanted-table counts, and the most recent `LIBRARY_SYNC` audit row. **Start here** when a request is "stuck pending" or a badge looks wrong.
- **Audit log** — **Admin → Audit Log** surfaces every sync run, webhook delivery, admin mutation, and webhook auth failure. PII is scrubbed on `SCRUB_AUDIT_PII_INTERVAL`.
- **Logging convention** — `console.error` and `console.warn` only, namespaced with a `[scope]` prefix. Happy-path success is deliberately silent. If you see nothing in the logs, that's usually good news.

## Recovery — admin locked out

If you've lost access to the only admin account (forgotten password, OIDC provider broke, Plex/Jellyfin OAuth misconfigured, etc.), Summonarr ships a recovery script in the image. It runs against the running database with **shell access to the host** as the only prerequisite — no app login required.

> **What this script can and can't do.** It resets the password (and optionally promotes to ADMIN) for a **local-credentials account** — accounts that log in with email + password against Summonarr's own user table. **It does not work for Plex / Jellyfin / OIDC users**, because their passwords live on the upstream identity provider, not in Summonarr's database. For those, you'd recover by fixing the OAuth/OIDC side and (if needed) creating a fresh local account first via the steps below.

### When to use this

- You've forgotten the password for a local admin account.
- Your OIDC IdP is misconfigured / unreachable and every admin signs in through it.
- A Plex token rotation locked out the only admin who had Plex-based access.
- You're recovering from a botched setup and want to force a fresh admin.

### What the script does

1. Generates a fresh scrypt hash for the password you provide (same parameters as the live app — see [`src/lib/password-hash.ts`](https://github.com/summonarr/summonarr/blob/main/src/lib/password-hash.ts)).
2. Updates the `User.passwordHash` column for the row matching your email (**case-insensitive**).
3. Sets `User.passwordChangedAt = NOW()` — this **invalidates every existing JWT for that user**. Every device they were signed in on gets logged out immediately.
4. Optionally promotes that user to `role = 'ADMIN'` if you pass `--admin`.

If no row matches the email, the script exits with code `2` and **no changes are made** to the database.

### Prerequisites

- The `summonarr` container is **running and healthy** (check with `docker ps`).
- You're on a Summonarr image **≥ `0.11.1`** (the script was added in that release). Pin with `SUMMONARR_VERSION=0.11.1` in `.env`, or run `:latest`.
- You can run `docker exec` against the container — usually means root or membership in the `docker` group.
- The new password is **at least 12 characters** (the same minimum the app enforces). The script refuses anything shorter with exit code `1`.

### Step 1 — Confirm the email you'll reset

Open a psql session on the Postgres container and list every account so you pick the right email:

```bash
sudo docker exec -it summonarr-postgres \
  psql -U summonarr -d summonarr \
  -c 'SELECT email, role, "passwordHash" IS NOT NULL AS has_local_password FROM "User" ORDER BY "createdAt";'
```

Look for the row where `has_local_password` is `t` (true). If your row shows `f` (false), the account is OAuth-only — see the [No local password yet](#no-local-password-yet) section below.

### Step 2 — Reset the password

Run this from anywhere on the host (no compose file needed — the container is targeted by name):

```bash
sudo docker exec -w /app \
  -e PGHOST=postgres \
  -e PGUSER=summonarr \
  -e PGDATABASE=summonarr \
  summonarr \
  sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" node scripts/reset-password.mjs YOUR_EMAIL YOUR_NEW_PASSWORD'
```

Replace **`YOUR_EMAIL`** with the email from Step 1 and **`YOUR_NEW_PASSWORD`** with the password you want to set. Wrap the password in single quotes if it contains spaces or shell metacharacters (`$`, `!`, `&`, `` ` ``, `*`, `(`, `)`).

**To promote to ADMIN at the same time**, add `--admin`:

```bash
sudo docker exec -w /app \
  -e PGHOST=postgres -e PGUSER=summonarr -e PGDATABASE=summonarr \
  summonarr \
  sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" node scripts/reset-password.mjs YOUR_EMAIL YOUR_NEW_PASSWORD --admin'
```

On success, the script prints:

```
Password reset for you@example.com (ADMIN) [id: <cuid>]. All existing sessions invalidated.
```

The role in parentheses is the role **after** the update, so it should show `ADMIN` if you used `--admin`.

**Locked out by two-factor authentication** (lost authenticator app *and* recovery codes, and no other admin to use **Admin → Users → Reset two-factor**)? Add `--reset-mfa`: it also removes the account's authenticator app, passkeys and recovery codes, so the next sign-in is password-only. A plain password reset leaves two-factor in place.

### Stdin variant (recommended for production)

Keeps the password out of your shell history, `ps`, and `docker inspect`:

```bash
echo -n 'YOUR_NEW_PASSWORD' | sudo docker exec -i -w /app \
  -e PGHOST=postgres -e PGUSER=summonarr -e PGDATABASE=summonarr \
  summonarr \
  sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" node scripts/reset-password.mjs YOUR_EMAIL --stdin --admin'
```

The `-i` flag attaches stdin to the container. `echo -n` avoids appending a trailing newline (the script also strips one defensively, but explicit is better).

### Step 3 — Sign in

1. Open Summonarr in your browser and sign out if you're somehow still signed in (close any cached tabs).
2. Sign in with the **email** from Step 1 and the **new password** you just set.
3. The new session bumps `User.passwordChangedAt` already happened in Step 2, so **every other device that was signed in is now logged out** — you'll need to re-sign-in on phones, tablets, other browsers, etc.

### Why a docker-compose form isn't shown

`docker compose exec` only works from a directory containing your `docker-compose.yml`. The plain `docker exec` form above works from anywhere because it targets the container by name (`summonarr`, which you can see in `docker ps`). If you'd rather use compose, `cd` to your compose directory first and replace `docker exec` with `docker compose exec` — every other flag is identical.

The compose file isn't strictly required for this operation: the script needs the database, not the compose project metadata.

### Why these `-e` flags

The recovery script reads either four `PG*` environment variables **or** a `DATABASE_URL` to find the database. The live app constructs `DATABASE_URL` inside `docker-entrypoint.sh` at startup, **but that export does not propagate to `docker exec`** (exec gets a fresh shell from the docker daemon, not a child of the entrypoint). Passing the four `PG*` vars explicitly is the cleanest way to give the script what it needs:

| Flag | Value | Why |
|---|---|---|
| `PGHOST=postgres` | DNS name of the Postgres service inside the docker network | This is what the app entrypoint also points at; `localhost` from inside the app container is **not** Postgres. |
| `PGUSER=summonarr` | Database user the app uses | Created automatically by the Postgres container's init from `POSTGRES_USER`. |
| `PGDATABASE=summonarr` | Database name the app uses | Same — from `POSTGRES_DB`. |
| `PGPASSWORD="$POSTGRES_PASSWORD"` (resolved by `sh -c` inside the container) | The password the Postgres container booted with | `POSTGRES_PASSWORD` is in the container's env (from `env_file: .env` in your compose), so we resolve it **inside** the container via `sh -c` rather than leaking it on the host. With the password in `/run/secrets/postgres_password` instead, this resolves to empty and the script reads the file itself. |

If you've changed `POSTGRES_USER` or `POSTGRES_DB` in your `.env` away from the defaults (`summonarr` / `summonarr`), substitute the values you used.

### Troubleshooting

**`ECONNREFUSED ::1:5432 / 127.0.0.1:5432`** — The script ran without database connection info and fell through to `pg`'s localhost defaults. Either you ran the script on the host directly (run it inside the container with `docker exec`), or one of the `PG*` flags is missing. Re-check the command — all four `-e PG*` flags are required.

**`No user found with email ...`** — The email isn't in the `User` table, or it has a different case than you typed (the script normalises both sides to lowercase, so case shouldn't matter — double-check spelling). Re-run Step 1 to list every account.

**`Password must be at least 12 characters.`** — Exactly that. Use ≥ 12.

**`Cannot parse DATABASE_URL`** (only seen when overriding) — If you bypassed the `PG*` flags and passed your own `DATABASE_URL`, it doesn't match `postgres://user:pass@host:port/db`. Either fix the URL or switch back to the four `PG*` flags.

**It worked but I still can't sign in** — Hard-refresh the login page (your browser may still have an old, now-invalid session cookie). If the form rejects the password, run the reset again with a simpler password (no shell-sensitive chars) to rule out quoting issues.

### No local password yet

If your only admin account is a Plex / Jellyfin / OIDC user — that is, `passwordHash IS NULL` for every row — there's no `passwordHash` column for the script to update. You'll need to give that account a local password first by setting `passwordHash` directly via `psql` (then run the script to re-hash with proper scrypt params), or run the script with a non-existent email argument **after** manually inserting a fresh local user row. Both routes require comfort with raw SQL; if neither sounds safe, file a GitHub issue with the details of your setup before changing anything.

### Audit-log trail

Resetting a password via this script does **not** currently write an entry to `AuditLog` — the script bypasses the application layer entirely. If you want a record, note the action in your own ops journal. (Improving this is a known follow-up; the existing `SETTINGS_CHANGE` action would be the natural fit.)

## Upgrading

```bash
cd /path/to/summonarr   # the directory containing your docker-compose.yml + .env
docker compose pull
docker compose up -d
docker compose logs -f summonarr   # watch prisma db push apply any schema changes
```

> **Upgrading a LAN/localhost deployment (`TRUST_PROXY` unset or `false`)?** Add `SUMMONARR_ALLOW_LOCAL_ONLY=true` to `.env` *before* `docker compose up -d`. Production now refuses to start in local-only mode without that explicit opt-in — see [`TRUST_PROXY` / `SUMMONARR_ALLOW_LOCAL_ONLY`](#environment-variables). The boot log names the exact variable if you hit it. Deployments already running `TRUST_PROXY=true` behind a reverse proxy are unaffected.

> **Sign-in identity binding (since the 2026-10-17 auth hardening).** A Jellyfin account is now bound to the Jellyfin server it was first seen on, and signing in to it through a *different* configured Jellyfin server is refused; an OIDC account is bound to its issuer. Existing accounts are migrated automatically (at boot, or on their next sign-in) — nothing to do. If the boot log reports accounts that "carry a jellyfin-<id>@jellyfin.local address but were not bound", those rows also have a password, a Plex id or an OIDC login, and that Jellyfin user's sign-in is refused until you sort out which account is theirs.

> **Trakt was removed.** The first start of this version permanently deletes the stored Trakt sign-ins, watch history, ratings and app credentials. Nothing to do; delete `TRAKT_SYNC_INTERVAL` from `.env` if you set it. A backup made before this version can't be restored into it.

Schema changes are applied on every container start via `prisma db push` (no migrations directory, no manual step). Destructive schema changes (dropped columns, narrowed types) will **fail fast at boot** instead of silently clobbering data — apply those by hand with explicit intent when they come up.

> **`SUMMONARR_ACCEPT_DATA_LOSS=true` is not a one-time switch.** While it is in `.env`, *every* boot applies schema changes with `--accept-data-loss` (column and table drops included) and prints a `WARNING` line saying so. Set it for the one boot that needs it, then remove it.

### Pre-upgrade safety dump (opt-in)

`prisma db push` has no migration history and no rollback, so the entrypoint can take a `pg_dump` first. It is **off by default**; set `SUMMONARR_PRE_UPGRADE_DUMP_DIR` to a directory inside the container that is backed by a volume — `/data` exists in the image but is **not** a volume, so mount one yourself:

```yaml
# docker-compose.yml, under the summonarr service
    volumes:
      - ./upgrade-dumps:/dumps
```

```dotenv
SUMMONARR_PRE_UPGRADE_DUMP_DIR=/dumps
# SUMMONARR_PRE_UPGRADE_DUMP_KEEP=3       # newest dumps kept (default 3)
# SUMMONARR_PRE_UPGRADE_DUMP_TIMEOUT=900  # seconds before an unfinished dump is abandoned (default 900)
```

```bash
mkdir -p upgrade-dumps && sudo chown 1001:1001 upgrade-dumps   # the app runs as UID 1001
```

- A dump (`summonarr-pre-upgrade-<UTC timestamp>.dump`, `pg_dump -Fc`, mode 600) is written **only when the schema is about to change**: the entrypoint compares the live database with `schema.prisma` first. A boot with nothing to apply, and a brand-new empty database, take none. The dump runs before the entrypoint's own data fix-ups and before `db push`.
- It is **best-effort and never blocks boot.** A missing/unwritable directory, an unreachable database, a failed or timed-out dump each log a `WARNING` and the boot continues without it. Check `docker compose logs summonarr | grep "pre-upgrade dump"` after an upgrade to confirm one was written.
- The dump contains your whole database (password hashes, encrypted tokens, play history). Protect the directory like a backup, and keep `TOKEN_ENCRYPTION_KEY` — encrypted settings in it are unreadable without that key.

### Rolling back an upgrade

If an upgrade misbehaves and you have a pre-upgrade dump (or any `pg_dump -Fc` backup):

```bash
cd /path/to/summonarr
docker compose stop summonarr                      # leave postgres running

# 1. Pin the previous image — bare semver, NO "v" (tags are 0.37.0, not v0.37.0)
#    edit .env:  SUMMONARR_VERSION=0.37.0

# 2. Replace the database with the dump
docker compose exec -T postgres psql -U summonarr -d postgres \
  -c 'DROP DATABASE summonarr WITH (FORCE)' -c 'CREATE DATABASE summonarr OWNER summonarr'
docker compose exec -T postgres pg_restore -U summonarr -d summonarr --no-owner < upgrade-dumps/summonarr-pre-upgrade-<timestamp>.dump

# 3. Start the pinned version
docker compose up -d summonarr
docker compose logs -f summonarr
```

Notes: restoring discards everything written since the dump (requests, votes, play history). Use the dump taken just before the upgrade you are undoing, not an older one. If the restore fails, the database is empty — `pg_restore` errors are printed, and the dump file is untouched, so re-run it. An older image running against a newer schema (without restoring) is **not** supported: `db push` would try to drop the new columns. Keep `SUMMONARR_VERSION` pinned until you are ready to move forward again.

Before upgrading across a minor version, skim the commit history for `feat`/`perf` entries under the `sync`, `plex`, `jellyfin`, or `arr` scopes — those are the changes most likely to affect external-service wiring.

Pin to a specific version instead of `latest` by setting `SUMMONARR_VERSION` in `.env`:

```dotenv
SUMMONARR_VERSION=0.41.7
```

To pick up new variables added to `.env.example` between releases, re-fetch it side-by-side and diff:

```bash
curl -fsSL -o .env.example.new https://raw.githubusercontent.com/summonarr/summonarr/main/docker-container/.env.example
diff .env .env.example.new
```

## Common commands

```bash
# Tail app logs
docker compose logs -f summonarr

# Tail Postgres logs
docker compose logs -f postgres

# Shell into the app container
docker compose exec summonarr sh

# Open a psql session
docker compose exec postgres psql -U summonarr -d summonarr

# Force-recreate after editing .env (docker compose does NOT auto-reload env files)
docker compose up -d --force-recreate summonarr

# Full teardown, keep the data volume
docker compose down

# Full teardown, DELETE the data volume (destroys everything)
docker compose down -v

# Manually trigger a full sync from the host
curl -X POST \
  -H "Authorization: Bearer $(grep ^CRON_SECRET .env | cut -d= -f2)" \
  -H "Content-Type: application/json" \
  -d '{"full": true}' \
  http://localhost:3001/api/sync
```

Editing `.env` does not hot-reload inside a running container. Run `docker compose up -d --force-recreate summonarr` for env changes to take effect.
