# Summonarr

Self-hosted media request aggregator. Browse TMDB (trending, popular, discover, upcoming), request movies and TV, vote on requests, and file issues. Admins approve requests and auto-fulfill via Radarr/Sonarr. Summonarr ingests Plex and Jellyfin libraries plus play history, so users see availability, active sessions, and watch activity in one place.

> **Status:** v0.41.5 — stable and running in production. Found a problem? See [Feedback](#feedback).

## Install

**The supported install path is Docker Compose from [`docker-container/`](./docker-container/).** It pulls the pre-built image from GHCR — no build step required.

👉 **[Deployment guide: `docker-container/README.md`](./docker-container/README.md)** (env vars, reverse proxy, webhooks, backups, upgrading, troubleshooting).

Quick taste:

```bash
git clone https://github.com/summonarr/summonarr.git
cd summonarr/docker-container
cp .env.example .env
${EDITOR:-vi} .env
docker compose up -d
```

Then open <http://localhost:3001>. The first user to register is auto-promoted to `ADMIN`.

## Features

- TMDB-powered browse: trending, popular, discover, upcoming
- Movie and TV requests with voting and issue tracking
- Admin approval with automatic fulfillment through Radarr and Sonarr
- Plex and Jellyfin library + play-history ingestion (including active sessions)
- GitHub-style 365-day activity heatmap and per-user stats
- Watch sync: admin-paired Plex and Jellyfin accounts keep their watched status in step, either or both ways (including past history) — add-only
- Local, Plex OAuth, Jellyfin (standard + QuickConnect), and OIDC sign-in
- Per-device session tracking, Web Push notifications, optional SMTP email
- AES-256-GCM encryption at rest for provider secrets and push/OAuth tokens
- Encrypted, password-protected database backups (export/import via the admin UI)
- Radarr and Sonarr webhooks for instant request fulfillment (Plex activity via a real-time SSE stream, Jellyfin via a 5-second poller — no Plex/Jellyfin webhook needed)
- Optional Discord (bot), SMTP/Resend email, and ratings providers (OMDb, MDBList, Trakt) — all configured in-app
- Radarr and Sonarr managed from inside Summonarr: Download Queue (with import, blocklist and grab actions), Missing and cutoff-unmet lists with searches, an Arr Calendar, Download History and Blocklist, Arr System (tasks, indexers, clients, storage), a per-title manager on every movie and show, one-click webhook setup, and a monitor that alerts on low disk, failed downloads and stuck imports
- Admin debug endpoint (`/api/admin/debug/arr-state`) for inspecting the Radarr/Sonarr pipeline end-to-end

## Architecture at a glance

The compose stack runs two containers:

| Service     | Image                                | Role                                                                                  | Port (host → container) |
| ----------- | ------------------------------------ | ------------------------------------------------------------------------------------- | ----------------------- |
| `summonarr` | `ghcr.io/summonarr/summonarr:latest` | Next.js app **plus** an internal cron loop that drives sync jobs (no sidecar needed). | `3001 → 3000`           |
| `postgres`  | `postgres:17-alpine`                 | Primary database. Persisted to the `postgres-data` named volume.                      | not exposed to host     |

Everything Summonarr needs at runtime — schema sync (`prisma db push`), library sync, TMDB refresh, play-history polling, cache warmers, audit-PII scrubbing — runs inside the `summonarr` container.

```
                   ┌───────────────────────┐
      browser ───▶ │   Reverse proxy       │ ───▶ summonarr:3000
                   │  (optional, TLS)      │       │
                   └───────────────────────┘       │
                                                   ▼
                                             postgres:5432
                                                   │
                                                   ▼
                                         postgres-data  (named volume)
```

## Building the image yourself

The root [`docker-compose.yml`](./docker-compose.yml) builds from source using the local `Dockerfile` and reads `.env.local` (not `.env`):

```bash
git clone https://github.com/summonarr/summonarr.git
cd summonarr

cp .env.example .env.local
${EDITOR:-vi} .env.local

docker compose build
docker compose up -d
docker compose logs -f summonarr
```

Compose reads `POSTGRES_PASSWORD` for the Postgres container from `.env.local` through its `env_file`, so no `--env-file` flag is needed.

The Dockerfile is a five-stage build (deps → prisma-gen → builder → migrate-deps → runner), produces a Next.js standalone bundle, runs as non-root `nextjs:nodejs` (UID 1001), and strips `npm`/`npx` from the final image to eliminate npm-bundled CVEs.

The set of required env vars is the same as the GHCR deploy — see [`docker-container/README.md`](./docker-container/README.md#environment-variables) for the full reference.

## Local (non-Docker) development

Docker is the supported deployment. For development against a local Postgres:

```bash
git clone https://github.com/summonarr/summonarr.git
cd summonarr
npm install

cp .env.example .env
# Set DATABASE_URL directly when running Postgres yourself, e.g.:
#   DATABASE_URL=postgresql://summonarr:password@localhost:5432/summonarr
# Then fill in the boot-required secrets:
#   NEXTAUTH_SECRET       (≥ 32 chars)
#   CRON_SECRET           (≥ 32 chars)
#   TOKEN_ENCRYPTION_KEY  (exactly 64 hex chars — `openssl rand -hex 32`; the app
#                          exits at boot without it)
#   AUTH_URL, TMDB_READ_TOKEN, TRUST_PROXY
# Optional sign-in: OIDC_ISSUER / OIDC_CLIENT_ID / OIDC_CLIENT_SECRET (see
# docker-container/README.md → Connecting external services → OIDC / SSO).

npx prisma db push    # apply schema (no migrations folder)
npx prisma generate   # regenerate client (outputs to src/generated/prisma)
npm run dev
```

App runs at <http://localhost:3000> in dev mode.

Available scripts:

```bash
npm run dev                # next dev
npm run build              # next build
npm run start              # next start (production)
npm run lint               # eslint
npm run typecheck          # native TS 7 (tsgo) type-check
npm run typecheck:classic  # classic TS 6 — the compiler `next build` uses
npm test                   # node:test unit suite (tests/*.test.mts)
npm run audit:deps         # custom TypeScript dep audit
```

The unit suite (`npm test`) uses Node's built-in `node:test` runner and covers
the pure/in-memory surfaces of `src/lib` (auth, crypto, network policy, leaf
logic). It never touches a live database or the network — sync/webhook/DB/route
behaviour is exercised by the CI end-to-end crawl instead.

## Project structure

```
src/app/(app)/       user-facing pages + admin subtree (users, activity,
                     library, backup, audit-log, stats, issues)
src/app/api/         REST routes (sync, webhooks, auth, requests, issues,
                     ratings, play-history, profile, push, discord,
                     cron, health, admin/debug/…)
src/lib/             integrations: plex, jellyfin, jellyfin-availability,
                     arr, cron-auth, play-history, prisma, tmdb-types
src/components/      feature components; primitives under ui/
src/generated/prisma generated Prisma client (never edit by hand)
prisma/              schema.prisma (schema-first, no migrations folder)
public/              static assets
scripts/             build-time helpers (audit-deps, smoke-test-security, …)
Dockerfile              multi-stage standalone Next build, non-root user
docker-compose.yml      app + Postgres 17, builds from source, reads `.env.local`
docker-container/       ready-to-deploy setup pulling the GHCR image, reads `.env`
  README.md             deployment guide (env vars, proxy, webhooks, backups)
  docker-compose.yml    pulls ghcr.io/summonarr/summonarr:latest
  .env.example          annotated env template
docker-entrypoint.sh    schema sync, dedupe, cron loops, play-history poll
```

See [`CLAUDE.md`](./CLAUDE.md) and [`AGENTS.md`](./AGENTS.md) for the architecture brief and Next 16 / contribution conventions.

## Security

Please report security issues privately per [`SECURITY.md`](./SECURITY.md). In short:

- Provider secrets, OAuth tokens, and Web Push subscription tokens are encrypted at rest with AES-256-GCM when `TOKEN_ENCRYPTION_KEY` is set.
- Database backups are encrypted with AES-256-GCM + PBKDF2-SHA256 using `BACKUP_DB_PASSWORD`.
- Webhook payloads are authenticated with a constant-time compare against the configured secret.
- All `/api/sync*` and `/api/cron*` endpoints gate on `CRON_SECRET` (or an admin session).
- The container runs as non-root (`nextjs:nodejs`, UID 1001), with `npm`/`npx` removed from the runtime image.
- Security headers (HSTS, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`) are applied to every response; `/api/*` responses set `Cache-Control: private, no-store` + `Vary: Cookie`.
- For internet-facing deployments, follow the operational hardening checklist — proxy log redaction for webhook tokens, blocking `/api/setup/*` until first-run completes, `CRON_SECRET` / machine-session handling, APNs relay trust, and file-mounted secrets — in [`docker-container/README.md`](./docker-container/README.md#security-hardening-operational).

## Privacy

Summonarr is self-hosted and the developer collects no data. The one server the developer runs is the push relay for iOS notifications, which can't be self-hosted and never sees media titles or usernames (see [APNs relay trust](./docker-container/README.md#apns-relay-trust-ios-push)). The iOS app itself talks only to the server you run and to TMDB's image CDN for artwork. See [`PRIVACY.md`](./PRIVACY.md) for the full policy (also used as the App Store privacy policy URL).

## Changelog

### v0.41.5

**Changed**

- Faster admin Statistics, play statistics, Wrapped and watch-history pages: fewer statements run at once and repeated scans are folded together. New indexes on issue threads and the watch-sync queues are added automatically on upgrade.
- The play-history poller no longer re-resolves continuing sessions or rewrites its run record every tick, and session "last seen" writes are throttled.

**Fixed**

- Cross-site requests can no longer start a Radarr/Sonarr release search or import-target listing.
- The fix-match thumbnail proxy, Discord `/status` and `/request` picks, and the public notification-email confirm link are rate-limited.
- Release names shown to request managers are capped and masked; a watchlist auto-request from Trakt re-checks the user's permissions and active state first.
- Editing a user's permissions from an out-of-date view is refused (409) instead of silently undoing a change made meanwhile.
- A Plex unmatch that times out is no longer reported as "did not land".
- The calendar warm no longer starves season episode lists.
- The compose healthcheck ignores `http_proxy`; `create-user` refuses reserved email domains.

### v0.41.4

**Changed**

- Maintenance release, CI tooling only: the dependency review action 5.0.1. The runtime image is the same as v0.41.3.

### v0.41.3

**Changed**

- Maintenance release: jose 6.2.19, the library that signs and verifies session tokens. No behaviour change.
- Development and CI tooling only: eslint 10.16.0, playwright 1.65.2 and the CodeQL actions 4.39.5. None of these are in the runtime image.

### v0.41.2

**Fixed**

- A member newly shared on a Plex server is no longer signed out because of a stale cached member list; a cached miss is confirmed against a fresh read before any session is revoked.
- A user whose role was lowered is now demoted on their next request instead of being signed out: a 403 or a redirect home still delivers the refreshed session cookie.
- Plex auto-play: an event naming the next item no longer overwrites the previous item's playhead, so an auto-played episode is recorded as completed.
- Library sync: a Plex listing shorter than the total the server reported, an incomplete legacy-agent id resolution, or a short Jellyfin episode walk now counts as a failed read and replaces nothing.
- Removing a Plex, Jellyfin, Radarr or Sonarr instance revokes users' grants for it, and grant edits keep only registered instances.
- An account purge also deletes the account's cached Plex tokens, and the session purge job sweeps expired verification tokens.
- A kept Radarr/Sonarr API key is refused once the instance's address has been cleared.
- In the admin request queue, an open confirm or reply box closes when the request it belongs to changes.
- Security: the runtime image requires libssl3/libcrypto3 3.5.9-r1 or newer, clearing five medium- and low-severity OpenSSL advisories (CVE-2026-95691, CVE-2026-95692, CVE-2026-107496, CVE-2026-88822, CVE-2026-88823).
- Security: minimatch 11.0.10 (GHSA-cf2h-pxjq-68xw) and cross-spawn 7.1.2 (GHSA-ghv9-86vm-4v8m). Both are development-only and not in the runtime image.

**Changed**

- Runtime image moved to Node 26.13.1 (Alpine 3.23).
- Dependencies: jose 6.2.18; ESLint 10.15.0, Playwright 1.65.1 and type packages (dev).
- CI actions: github/codeql-action 4.39.4, ossf/scorecard-action 2.6.0, zizmorcore/zizmor-action 0.9.2.

### v0.41.1

**Fixed**

- `effect`, which the Prisma CLI loads for the boot-time schema push, is held at 3.22.4 through an npm override, clearing the high-severity advisory (GHSA-7589-6fvf-x4pw, a ReDoS in `Schema.TemplateLiteral`) that blocked v0.41.0 from publishing. Prisma pins 3.20.0; 3.22.4 is the newest patched release that is more than a few days old. v0.41.0 was never published as an image; use v0.41.1.
- A calendar-feed test used fixed dates that fell out of the feed's 30-day window on 2026-11-20 and began failing; its dates are now relative to the day it runs.

### v0.41.0

**Added**

- "Watch on Plex" / "Watch on Jellyfin" buttons on movie and TV detail pages: a title in the library gets one button per media server you can see. Plex opens in app.plex.tv, or in the Plex app on an iPhone or iPad; Jellyfin opens in the server's web client, or in Swiftfin when you have an account on that server.
- A per-server Jellyfin "Public URL" setting: the address a browser uses for those links, falling back to the connection URL.
- `GET /api/media/{type}/{tmdbId}` returns the same links as `watchLinks` (additive).

**Changed**

- The library sync stores each server's identity (Plex machine id, Jellyfin server id) so the watch links need no call to the server when a page renders.
- Runtime image moved to Node 26.13.0 (Alpine 3.23).
- Dependencies: Next.js and eslint-config-next 16.4.6, jose 6.2.17, Playwright 1.65.0 (dev).
- CI actions: github/codeql-action 4.39.3, docker/login-action 4.8.0.
- The project brief lists the current Node and Next.js versions.

**Fixed**

- Notices still owed from an earlier run are redelivered on every sync run.
- A request comment or issue reply is still announced when its author's account has since been disabled.
- The episode cache is not rewritten for a media server that is not configured.
- A dead initial value removed from the admin server-user policy push.

### v0.40.1

**Fixed**

- The release image is rebuilt with the patched `libpq` (18.7-r0), clearing the 76 high-severity PostgreSQL client advisories that blocked v0.40.0 from publishing. v0.40.0 was never published as an image; use v0.40.1.

### v0.40.0

**Added**

- Notices are no longer lost to a restart: "now available", approve/decline, request comments, issue replies, grab-complete pushes and vote-threshold alerts are queued with the change that causes them, and failed sends are retried.
- Watch sync covers every partial watch per pair.
- A "keep sessions" option on the first-run setup restore, for moving to a new server.
- Live Activity count on the admin nav, and a queue count that follows Radarr/Sonarr webhooks.
- A native-client activity users list (API contract v6).
- Radarr/Sonarr's own reason is logged when a release grab fails with a 5xx.

**Changed**

- The sync orchestrator moved out of its route file; Jellyfin library and episode walks stop when the sync loses its lock.

**Fixed**

- A pending Jellyfin offboarding survives a restart.
- The page no longer scrolls into an empty area below the app shell.
- Backup export column-kind query casts `pg_type` columns to text.
- Auth, API route and UI page gaps found in the endpoint, route and page scans, plus 27 defects from the full-tree review.
- The source-build Postgres service reads `.env.local` through `env_file`.

### v0.39.0

**Added**

- Request comments and issue messages page back: "Load older messages" appears once a thread passes 500, and the list routes accept an optional `before` cursor.
- Lists that stop at a cap now say so: the admin users list pages, and the list routes report `X-Truncated` and `X-Truncated-Cap` headers. The play-history JSON export shows a notice when it was cut.
- Admin queue and download history: clearing a blocklist refuses a stale count (409) instead of clearing a list that changed.
- A vote-threshold alert that a restart interrupted is delivered afterwards.

**Changed**

- Every request the web app makes now ends: the wait for the answer and for its body are both bounded, so a stalled server shows an error instead of an endless spinner. Requests that wait on Radarr or Sonarr stop after 2 minutes.
- Votes, the watchlist button, report-issue, setup and several profile forms ignore a second click while one is running.
- Library scans after an import refresh every configured Plex and Jellyfin server, not only the default one.
- Backups write each column by its database type.

**Fixed**

- A library picker in Settings could freeze the tab after it was closed mid-load.
- An empty answer from every media server no longer wipes the episode cache; the sync is held and reported.
- Jellyfin files that hold several episodes (S01E01-E02) now count every episode.
- A failed alert read no longer turns a saved vote or a committed batch decline into a 500.
- Jellyfin sign-in: an unreachable server or a 5xx no longer counts against a user's attempt budget, so it can't be used to lock someone out.
- Audit retention now also clears account, media-server user and Trakt names.
- Non-admin edits to a user are re-checked against the target's role at write time.
- Several upstream and stored answers (TMDB, Plex events, cleanup listings, Discord pending prompts, upload replies) are checked before use instead of trusted.
- OpenAPI: added the missing 502, 503 and 409 responses and the `before` parameter, and a test now fails when a handler returns a status the spec doesn't list.

### v0.38.0

**Added**

- Old inbox notifications are cleaned up daily: read ones after 90 days, any after 365. Set `NOTIFICATION_READ_RETENTION_DAYS`, `NOTIFICATION_RETENTION_DAYS` and `PURGE_NOTIFICATIONS_INTERVAL` to change it.
- Optional safety dump before an upgrade that changes the database schema. Set `SUMMONARR_PRE_UPGRADE_DUMP_DIR` to a mounted folder to turn it on; it keeps the newest 3 dumps and never stops a boot. The Docker README now has a rollback procedure, and the image includes the Postgres 17 client tools (about 4 MB) for it.

**Changed**

- With `SUMMONARR_ACCEPT_DATA_LOSS=true` set, every boot now logs a warning, since the setting applies to every boot until you remove it.
- Dependency updates: jose 6.2.14, @types/node 26.6.6, and CI action bumps (CodeQL 4.39.1, zizmor 0.8.0, docker/login 4.7.0).

**Fixed**

- Security: outbound requests now connect only to the addresses that were checked, so a hostile DNS answer can no longer redirect a request to an internal address after the check.
- Development-only: minimatch is pinned to 11.0.1 or later (GHSA-g3hv-75wg-m249).
- An intermittent test failure in the watch-history merge test.

### v0.37.1

**Added**

- Requests: a private comment thread between the requester and request managers, under each request row. Choose per channel (in-app, email, push) whether you hear about new comments; managers can turn the feature off.
- Issues now carry the reporter's last play (client, method, codec, bitrate, transcode reason, never an IP) for admins, and an issue closes itself when the Radarr/Sonarr import of its replacement lands (movies and single episodes). Switch it off with `feature.behavior.issueAutoResolve`.
- Browse movies and TV by studio, TV network and certification; detail pages link studios and networks.
- Simultaneous-stream alert (`concurrentStreamLimit`, alert only): counts per person, server admins exempt, fires when someone goes over the limit.
- Admin → Server users: filter by whether the user is still on the server (Plex through the plex.tv share list, Jellyfin read live).

**Fixed**

- Sync: a Plex server that answers with no movies or shows while Summonarr still holds its library no longer has that library wiped and its available requests moved back to approved. The server is held back like a failed fetch and the run is not reported clean.

### v0.37.0

**Added**

- Issues: one **Fix file** window replaces Refetch / Replace / Replace file. It reads the files on disk, then leads with the fix that can work: delete and get a new copy, search automatically, or pick a release. Releases the arr turned down only because of the file on disk stay in the list, marked "Not better than what's on disk".
- For You now learns from each viewer's own records: the Plex and Jellyfin watch history and Jellyfin favorites, Trakt ratings, and shows they quit early. A low rating removes only its own seed. Co-watching across viewers is opt-in and off by default.
- Settings → Integrations: pick your MDBList plan. Background jobs stop at 25% of the daily limit left so pages still get ratings, and the form shows today's usage.

**Changed**

- MDBList and OMDb pause after repeated timeouts, and a 429 pauses for as long as MDBList says. The pause now applies to page renders as well as cron jobs.
- Radarr/Sonarr reads retry twice on a reset or refused connection (an arr restart, a stale socket). Writes are never retried.
- Download and queue checks for TV answer from Sonarr's own TMDB id before a lookup.

**Fixed**

- Votes: the list and the page no longer show titles held only on a server you have no access to, or other voters' reasons about them.
- Delegates no longer see on-disk file paths in Fix match, a Jellyfin host and port in server diagnostics, or full quality-profile data. Issue reply emails no longer reveal an admin's email. Discord `/status` skips deactivated accounts, and deleting a passkey takes the per-user two-factor lock.
- Boot syncs no longer log pg's "already executing a query" warning, and library inserts stay under Postgres's bind-parameter limit.
- A slow For You graph write fails fast inside Postgres instead of holding locks past the transaction timeout, and a failed page logs one line saying why.
- An unreachable push relay is logged instead of a bare 5xx.

### v0.36.2

**Changed**

- The image now runs on Next.js 16.4.3 (Node stays on 26.12.1).

**Fixed**

- Full Plex/Jellyfin library syncs no longer time out and roll back on large libraries (seen at ~9,000 titles), and a slow sync no longer holds up play history and the other background jobs. The new staging tables are created automatically at startup.
- If a library write fails, requests are no longer marked available or announced from the data that was rolled back.
- Download Queue: Remove and Grab act on the instance's live queue, one entry per download, and skip items that have already gone.
- A failed grab notification from a Radarr/Sonarr webhook no longer re-sends ntfy, Gotify and webhook alerts. It is retried on the next delivery instead. Downloads that need manual interaction no longer notify on every queue check.
- Indexer API keys never appear in queue messages, import rejections or health warnings on the admin pages.
- **Why?** no longer reports a stuck download after an admin's own Mark failed. The Sonarr webhook now records a completed series as available, as Radarr already did.
- When an admin signs a user out everywhere or resets their two-factor, the user's push registrations, pending Discord links, pending notification-email confirmations and calendar URL are cleared too.
- After a backup restore, every session is re-checked against the restored database straight away.
- Fixed races in turning off two-factor and in confirming a notification email.
- The Users and Request Blacklist pages show the real total and say when the list is capped at 1,000.
- Fix match on Plex no longer moves a copy that Plex says belongs to a third title.
- Watch sync (Jellyfin → Plex) never writes with the admin token when plex.tv can't say who owns the server. Undated Jellyfin plays no longer hide newer ones.
- Someone who filed a request on another user's behalf can no longer vote to delete that title.
- Issue notifications go only to reporters whose accounts are active.
- Upcoming lists no longer show already-released titles from cache, and the calendar feed no longer drops a show's next episode because of a stale date.
- Vote reasons can be reported from the iOS app again.
- Detail pages reset their buttons when you move to another title, and a failed Hide or Watchlist toggle is undone. The Request button is hidden when you can't request that media type.
- Phone layout: activity tables no longer stretch past the screen on long titles, the Statistics page no longer scrolls sideways, and filter rows wrap. Heatmap month labels no longer overlap, and the request note counter sits under its text box.

### v0.36.1

**Fixed**

- Updated two indirect dependencies (zod and fast-uri) to patched versions so the release security check passes. v0.36.0 was tagged but never published; everything in it ships here.

### v0.36.0

**Added**

- **Watch sync** (Admin → Watch Sync, off by default): an admin pairs a Plex account with a Jellyfin account and watched items are marked played on the other server. Works both ways, never unmarks, and can optionally carry resume points. Each pair picks its direction.

**Changed**

- The image now runs on Node 26.12.1 (Alpine 3.23) and Next.js 16.4.2.

**Fixed**

- Settings API routes are now ADMIN-only at the proxy as well as in each route.
- Duplicate-entry and "already gone" database errors are recognised correctly in development as well as production.

### v0.35.1

**Changed**

- The image now runs on Node 26.11.1 (Alpine 3.23) and Next.js 16.4.0, with Prisma 7.10.1 and React 19.3.1.

### v0.35.0

**Added**

- **Manage Radarr/Sonarr from Summonarr**: a title manager on the movie and TV pages ("Manage in Radarr/Sonarr": monitoring, quality profile, root folder and move, tags, season and episode monitoring, files with rename and delete, history with mark-failed, searches and refresh), plus new admin pages: **Arr Calendar**, **Download History** with a **Blocklist** tab, and **Arr System** (scheduled tasks, recent commands, library-wide searches, indexer and download-client switches and tests, root folders, unmapped folders and disks). Admins can also add and remove titles.
- Admin Radarr/Sonarr pages open instantly with the last answer they got ("Showing what was read 5m ago — refreshing…") and then load live. A background job keeps them fresh (`ARR_SNAPSHOT_INTERVAL`, default 300 seconds).
- Buttons that start a Radarr/Sonarr command follow the command itself instead of a timer.
- **Why?** on approved requests: a plain-language status from the request's own Radarr/Sonarr instance (queued, downloading, stuck, missing and so on). Request managers can see it too; it never shows paths, indexers or download clients.
- **Replace file** on an issue: delete the file the issue is about, then blocklist its release or search for a new one.
- **Radarr/Sonarr monitor**: low disk space, failed downloads and newly stuck downloads are sent to the notification channels. Set the disk threshold under Settings → Notifications (`ARR_WATCH_INTERVAL`, default 900 seconds).
- **Never Watched** (Admin → Never Watched): every title, and every unwatched season of a watched show, that nobody has played, biggest first. It also uses the media servers' own watch records (refreshed daily, `UPSTREAM_WATCH_SYNC_INTERVAL`). Library cleanup's watch rules now use the same verdict.
- **Library match check** (Admin → Library): every Plex/Jellyfin item is checked against the Radarr/Sonarr folder it sits in, flagging wrong matches, items with no TMDB id and year mismatches. **Fix** rematches just that one item.
- Fix match runs in the background with a job tray, queues extra jobs instead of refusing them, shows what a title is matched to now, and on Plex rematches every copy of the title.
- Library cleanup gets more filters (held back by, media server, instance, size, deletable only) and sorting. The view is kept in the URL.
- Missing: tick rows and **Search selected** (up to 100 at a time).
- **OIDC allowlist** (Settings → Authentication): limit OIDC sign-in by group, by verified email domain, or to existing users only. Off by default.
- Account owners are emailed when the iOS app signs in to their account, when too many wrong passwords lock their sign-in, and when their Discord account is linked.
- Summonarr asks search engines not to index it (robots.txt, `X-Robots-Tag` and noindex).

**Changed**

- **Security**: this release closes the findings of a full authentication audit. Highlights:
  - Session tokens only work on the transport they were issued for (browser cookie or app bearer token). Each kind of signed token uses its own key, and `NEXTAUTH_SECRET_PREVIOUS` lets you rotate `NEXTAUTH_SECRET` without signing everyone out.
  - The User-Agent check is gone, so a browser update no longer signs you out.
  - Admin "Connect Plex" no longer exposes the Plex owner token to anyone who polls the PIN.
  - A Jellyfin account is tied to the server it was first seen on, and an OIDC account to its issuer. Changing `OIDC_ISSUER` stops existing OIDC accounts from signing in.
  - When a Jellyfin user is removed or disabled on every configured server, their Summonarr sessions end (admins excepted).
  - Password hashes are stronger and upgrade on the next sign-in. On an account with two-factor, changing the password needs a second factor too (the iOS app points you to the website for that).
  - Password change and sign-out-everywhere also remove push registrations and pending Discord codes, then email you what is still connected. Linking Discord, connecting Trakt and changing the notification email need your password again.
  - Linking a media-server identity to an account is admin-only. Changing someone's role no longer signs them out of their other devices.
  - The Discord bot only answers in the configured server.
  - Restoring a backup signs everyone out. Boot refuses `NEXTAUTH_SECRET`, `CRON_SECRET` and `TOKEN_ENCRYPTION_KEY` sharing a value.
- With `TRUST_PROXY=true`, publish the app port to the proxy only (`"127.0.0.1:3001:3000"`); a startup warning now says so. See the deployment guide.
- Pages load less: the browser is sent only the translations it needs (a non-admin page drops from ~94 KB to ~27 KB gzipped).
- The Statistics page has correct peak concurrency, decade and unique-title figures, a real rewatch rate, and honest transcode reasons.
- The database gains a few columns (User, Account, play history) and drops five redundant indexes. They are applied automatically at startup.
- Pending Discord link and merge codes from before this upgrade stop working; generate a new one.

**Fixed**

- Jellyfin: movies that belong to a collection were missing from the library (2,230 of 9,134 on one server), so they read as "Plex only".
- The Download Queue keeps its order across refreshes and shows episode counts on Sonarr packs. Issue action buttons no longer duplicate after claim/release.
- Radarr/Sonarr 502/504 errors point at the reverse proxy. Sonarr v4's deprecated language profiles are skipped. Listings retry once on 502/503/504.
- A Radarr/Sonarr instance that sends a huge or malformed list can no longer stall the server.
- Operator scripts run with `docker compose exec` now find the bundled Postgres.
- Every Activity sub-page respects the Activity feature flag.

### v0.34.0

**Added**

- **Download Queue** (Admin → Download Queue): every configured Radarr and Sonarr queue in one table, one row per download (a Sonarr season pack is one row), with the downloads Radarr/Sonarr flag first and who requested each title. It shows quality and its Proper/Repack tag, size and what's left, progress, time left, download client and indexer, and optionally languages, custom formats and score, estimated completion and date added (pick them from the Columns menu). Each row expands to show everything, including the release name, download ID and output path.
- Stuck downloads get the same options as Radarr/Sonarr's own queue:
  - **Import** a download the arr refused (its Manual Import). Pick the files, and fix any of them first: re-match the movie or the series, season and episodes, and set the quality, languages, release group and release type. Each edit is re-checked by the arr before you import.
  - **Blocklist & search**, **Blocklist** and **Remove**, with the arr's choice of what happens in the download client: remove the download, move it to the post-import category (when the client has one), or leave it alone.
  - **Grab now** for a release the arr is holding back (a delay profile), and **Re-check downloads** to retry imports right away once you've fixed what blocked them.
- **Radarr/Sonarr health** on the queue page: each instance's version, its own health checks, and whether its Summonarr webhook is set up correctly. **Set up / Repair webhook** writes the webhook into Radarr/Sonarr for you (also in Settings → Webhooks). Radarr/Sonarr health warnings and recoveries are now sent to the outbound notification channels (webhook, ntfy, Gotify).
- **Cutoff unmet** on the Missing page: titles whose file is below their quality profile's cutoff, as Radarr/Sonarr judge it, with a Search that looks for an upgrade of exactly those files.
- **Pick release** on an approved request: search the indexers on the request's own instance (per season for TV) and grab a specific release.
- **Open in Radarr/Sonarr** links for admins on queue and missing rows, the request queue and the movie and TV pages, with a new per-instance External URL setting for the address your browser uses.
- **Trakt**: each user can connect their own Trakt account from their profile with a device code (no redirect URL to configure). Their Trakt watchlist can auto-request titles like the Plex watchlist, and their Trakt watch history feeds For You. This is also how Jellyfin users get a watchlist that requests things. An admin turns it on by adding a Trakt client secret beside the client ID.
- **Discord**: `/watchlist add` and `/watchlist list` (with a remove menu), `/issue` to report a problem with a library title, and `/recent` for new arrivals. `/watchlist` and `/issue` need a linked account.

**Changed**

- The API docs (Admin → API docs) cover every new route, and the request release search, instance settings and Radarr/Sonarr webhook entries now match what the server does.
- The database gains two tables (Trakt) and three audit actions. They are added automatically at startup; nothing to do when upgrading.

### v0.33.0

Summonarr is no longer labeled beta. This is the stable line.

**Added**

- **Missing** (Admin → Missing): Radarr and Sonarr tabs listing titles that should already have a file, read live from every configured instance. A movie is listed once its digital or physical release date has passed (cinema-only and undated movies never are); a series is listed when an aired, monitored, regular-season episode has no file, and its row expands to the missing episodes. Unmonitored titles are hidden by default, and an instance that can't be reached is named instead of reading as "nothing missing".
- Each row has a **Search** button that queues exactly what is missing: a movie search, or for a series a season search for each season with no files at all and an episode search for the rest. It never runs a full series search, which would also hunt for upgrades, and a title that gained a file since the page loaded is not searched.

**Changed**

- **The privacy policy** (effective October 8, 2026) now describes the push relay that delivers iOS notifications: what it receives, what it keeps, and that it never sees media titles or usernames. It previously said the developer operates no servers.
- The deployment guide and the iOS Push Relay settings no longer suggest self-hosting the relay. Apple delivers pushes to the App Store app only when they are signed with the app's own key, so a relay you run yourself can't reach it. Leave the relay URL blank.

### v0.32.2

The first image published since 0.31.0. Versions 0.32.0 and 0.32.1 were tagged but never reached the registry: their release builds were stopped by the security scans (0.32.0 by advisories against sharp and source-map-js, both fixed in the 0.32.1 tree; 0.32.1 because the amd64 image was built with Alpine's unpatched zlib). Everything listed under v0.32.0 and v0.32.1 ships here.

**Fixed**

- The runtime image requires Alpine zlib 1.3.2-r1 or newer (CVE-2026-85091). A package mirror that still serves the old version now fails the build instead of producing a vulnerable image.

### v0.32.1

A review pass over every API route and page. One high, about 75 medium and about 200 low findings fixed; no database schema change.

**Added**

- **Admin → Activity → History** is its own page with a loading state, so switching to it no longer flashes the overview skeleton. Old `?tab=history` links redirect.
- Every page now has a document title.
- A pending notification-email verification is shown on the profile with a Resend link.
- The blacklist can be filtered and shows when each title was blocked.
- The sync response reports `skippedSources` (never attempted) alongside `failedSources`, per Radarr/Sonarr instance.

**Changed**

- One radius scale and one form-control recipe across the app: inputs, selects and the new textarea share the same height, border and focus ring, and text fields are 16px on phones so iOS no longer zooms into them.
- Charts, chips and status fills use the design-system tokens in both themes; Plex and Jellyfin identity is one colour each.
- Settings forms now show the server's reason when a save is refused, and errors stay until the next edit instead of vanishing after a few seconds.
- Settings values are validated on save: numeric keys have bounds, switches accept only true/false, the Discord public key must be 64 hex characters, and out-of-range session lengths are refused instead of silently rewritten. The site title and the ratings API keys can be cleared.
- Admin-created passwords must be 12 characters, matching sign-up and the setup wizard.
- A MANAGE_USERS delegate may list and revoke a user's sessions and manage media-server users, but can only grant permissions and instance access they hold themselves.
- Removing the last second factor asks for confirmation. Closing an account requires a translated confirm word.
- Watch history and My Stats are hidden while play-history tracking is off, and the admin dashboard shows a prompt instead of an all-zero page.
- The play-history export emits bitrate in kbps for both Plex and Jellyfin, with a CSV header that says so.

**Fixed**

- **OIDC sign-in errors** (account disabled, access denied, expired flow, and seven more) bounced silently back to an empty login form. They are now shown.
- The TRaSH Guides sync answered an error while the feature was off, so the container retried it every five minutes forever and wrote an audit row each time.
- A bulk request, or a Discord request, could report a title as available on a server the user cannot see. Mirrored requests now follow the single-request rule.
- The issue release search returned raw Radarr/Sonarr release data, including indexer download links, to anyone who can manage issues.
- A named or 4K Radarr/Sonarr instance that failed to refresh was not reported.
- A Sonarr download for any episode claimed episode- and season-scoped replacement grabs for that series.
- Removing a Radarr instance also deleted the same-named Sonarr instance's TRaSH applications.
- Deleting a play from the admin history left statistics stale for up to 30 minutes.
- Request events did not reach MANAGE_REQUESTS delegates, so their queue did not live-refresh.
- The notifications badge lagged up to a minute after reading or clearing items.
- A trailing newline in the Discord public key made every interaction fail with 401.
- Modal switches dropped keyboard focus while saving; chips on media cards intercepted clicks meant for the hover bubble; the issues filter bar unmounted while being typed into; the admin queue showed a blank page past the last page; dates on the Requests page and the audit-log filter used the server's time zone.
- `/.well-known/security.txt` redirected to the login page, and a scheme-less `AUTH_TRUSTED_ORIGIN` entry trusted an `Origin: null` header.
- Many smaller fixes: translated error messages where English was hard-coded, rate limits that answer with Retry-After, 40px touch targets, phone-width layouts, loading skeletons, and hydration-safe timestamps.

### v0.32.0

**Added**

- **A rebuilt Statistics page** (Admin → Statistics), with a 30-day / 90-day / 12-month / all-time filter. New:
  - a **Needs attention** section: how many requests are waiting for a decision and for how long, the most-wanted pending titles, and approved requests that are stuck (the add to Radarr/Sonarr failed, the title is missing from Radarr/Sonarr, or it's still downloading after a week)
  - approval, decline, fulfillment and auto-approve rates, where requests come from, and counts per Radarr/Sonarr instance
  - time to fulfill as a median with the 90th percentile, split into time to approve and time to download, for movies and TV
  - requests per month split by status, active users and sign-ups per month, and titles added to the library per month
  - the issue backlog: open, in progress, unclaimed, waiting for an admin reply, oldest unresolved, by type, and time to resolve
  - the most-voted titles for deletion, library size on disk per Radarr/Sonarr instance, space Library cleanup could free, and the spread of request watch grades
- Links between the request statistics and playback statistics pages.

**Fixed**

- **Average fulfillment time** read far too fast: requests made for a title that was already available, and requests nobody approved, counted as instant. It now counts approved requests only.
- **Users** counted disabled and deleted accounts — on the Statistics page, the request queue and the admin stats API.
- **Library counts** counted a title twice when it was on two servers.
- **Disk space** listed a disk twice when Radarr and Sonarr shared it, and an instance that didn't respond silently disappeared. It's now listed as unreachable.
- **Episode Runtime** showed close to zero and has been removed.
- One slow or unreachable Radarr/Sonarr no longer holds the whole Statistics page blank for up to 30 seconds.

### v0.31.0

**Added**

- **Digital and Physical release dates** on movie pages, in a new "Release dates" section above "Where to watch". Dates come from TMDB (the US date when there is one, otherwise the earliest anywhere). TV pages show a Digital date when MDBList has one; TMDB has no home-release dates for TV. The iOS app shows them in its Details section too.

**Changed**

- The digital date moved out of the line under the title into the new section, so it no longer appears twice.

### v0.30.1

**Fixed**

- **v0.30.0 never published a Docker image** — its release build was stopped by a security check on a development-only tool. This release ships everything listed under v0.30.0.
- **Webhook, ntfy and Gotify channels:** a retry now uses the channel's current settings, and a disabled or deleted channel is no longer retried. Retries that couldn't be queued now show as failed on the channel. Templates that would break when optional fields are empty are refused on save, and ntfy/Gotify addresses with a query string are refused. Fixes to the enable toggle, a blank priority, and delete errors that went unreported.
- **"Now available" notifications** reach webhook, ntfy and Gotify channels when an admin marks a request available by hand, and name the right Radarr/Sonarr instance.
- **Plex friends' watchlists:** unchanged watchlists no longer repeat Plex lookups on every run, and a friend whose lookups all failed is reported as an error instead of OK.
- **"For You":** clicking outside the "+ N more" list closes it instead of opening the title behind it.
- **Country names:** films from the Soviet Union, Czechoslovakia and other former countries show the historical country again instead of a modern successor or a bare code.
- German labels that were shown in all capitals are title-cased. `SUMMONARR_DEFAULT_LOCALE` accepts region tags like `pt-BR` and warns once at startup about an unsupported value.

**Changed**

- Updated Next.js (16.3.8), the Node.js base image (26.10.0) and the PostgreSQL driver.

### v0.30.0

**Added**

- **Webhook, ntfy and Gotify notifications.** Admins can add any number of channels under Settings → Notifications and choose which events each one receives: new, approved, declined and available requests, new issues, issue replies and resolutions, deletion-vote thresholds, manual imports and finished replacement downloads. Webhooks get a versioned JSON payload or your own JSON template; ntfy and Gotify get a title, message and a link back to Summonarr. Each channel has a Send test button and shows its last delivery result, and failed deliveries are retried three times. Turn the whole feature off with the new "Webhook, ntfy & Gotify channels" feature switch.
- **Plex watchlist auto-request without a Plex sign-in.** A new option reads your Plex friends' watchlists through the server owner's Plex account, so watchlist auto-request works for users who sign in another way. Each friend turns it on from their profile, unless an admin chooses to enroll everyone; a friend's watchlist must be visible to friends in their Plex privacy settings. Off by default, under Settings → Media → Plex Watchlist.
- **"For You" shows every title behind a pick.** The "+ N more of yours" line now opens a list of every title in your history that led to the recommendation, each linking to its page.
- **Links to the iOS app.** Safari on iPhone offers the Summonarr app in a banner, the login page links to it and shows the server address to enter, and the Push notification settings point to it.

### v0.29.0

**Added**

- **Five more languages:** French, German, Portuguese (Brazil), Italian and Simplified Chinese, alongside English and Spanish. Pick one from the appearance menu; browsers are matched automatically, and `SUMMONARR_DEFAULT_LOCALE` accepts the new codes (`fr`, `de`, `pt`, `it`, `zh`).
- **Movie and TV details in your language.** Titles, overviews, taglines, posters, genres and episode names follow the language you picked, wherever TMDB has a translation; anything it lacks stays in English. Person pages show the biography and filmography in your language too.
- **Notifications and the calendar feed use your language's titles.** Every request and issue notification (email, push, Discord and the in-app inbox), admin ones included, names the title in the language that message is written in, and your personal calendar feed does too. Posts to a shared Discord channel use the server's default language. Requests and Radarr/Sonarr keep the English title.
- Collection names and the generic "Season N" / "Specials" season labels are translated too.
- When anyone on the server reads a language other than English — including visitors whose language comes from their browser — the daily library cache job fetches translations ahead of time, so pages and the calendar feed don't wait for them.
- **Original language and country** on detail pages are named in your language.
- **Discord slash commands** show their descriptions and the Movie / TV Show choices in each Discord user's language. Command names stay in English, so `/link token:<code>` still works for everyone. Existing installs re-register the commands on their next restart.

**Changed**

- The server reports API version 4, so the iOS app can offer two-factor management, the personal calendar feed and the watchlist auto-request setting from its Profile screen. Older apps keep working.

**Fixed**

- German emails lowercased "Film" and "Serie" mid-sentence.
- Two admin messages built from sentence fragments put stray spaces into Chinese and fixed the word order for every language; each is now one translatable sentence.

### v0.28.0

**Added**

- **Two-factor sign-in** for accounts that sign in with a Summonarr password: an authenticator app, passkeys or security keys, and single-use recovery codes. Set it up on your Profile page under Two-factor authentication. Changing an existing setup asks for a second factor as well as your password, repeated wrong codes lock code sign-in for a while (a passkey still works), and admins can reset a user's two-factor. An optional setting prompts administrators to set it up. Plex, Jellyfin and OIDC sign-ins keep using their provider's own security.
- **Watchlist auto-request.** Users with the new auto-request permission get a request filed automatically when they add a title to their Summonarr watchlist or, if they opt in, their Plex watchlist. A title that was declined or deleted is never filed again. Off until an admin turns on the feature.
- **Library Cleanup** admin page: lists titles that match your rules (not watched in N days, never watched, enough deletion votes) and skips anything recently added, requested, watchlisted, playing or still airing. Deleting is always a preview first and then a confirmation, removes the title from every Radarr/Sonarr instance, and a deleted title is never re-downloaded by the next sync. Nothing is deleted automatically. Off until an admin turns on the feature.
- **Personal calendar feed:** subscribe to an iCal link of upcoming release and air dates for your requests and watchlist from any calendar app. The link stops working when you change your password.
- **Recently Added** shelf on the home page, showing the newest titles on the servers you can see.
- **Spanish.** Pick a language from the appearance menu. Pages, error messages, emails, push, in-app and Discord notifications and the calendar feed follow it. English remains the default; `SUMMONARR_DEFAULT_LOCALE` sets the instance default.

**Fixed**

- OIDC sign-in failed on the web when Summonarr listened on a different address from `AUTH_URL`.
- For You: cards no longer shift or differ in height, a title you just requested no longer disappears from the shelf, the "not interested" control appears on every touch device, and hiding a title can be undone from the toast.
- Admin Activity shows the right title when a session's media type is ambiguous; the overdue-download check no longer flags titles that are already on disk; Jellyfin fix-match only confirms a copy by its own check; TV Discover sorts no longer fall back to movie-only orders.
- Settings forms no longer show a stale "Saved" status, the site URL and Discord settings can be cleared, the login page shows the server's error, and the audit log groups entries by your local date.
- Updated `next` to 16.3.6 for a critical security fix (GHSA-vcvr-r3jv-pc5j).

### v0.27.1

**Changed**

- **Accessibility across the app.** Switches, inputs and icon buttons have accessible names; selected filters, tabs and sort headers announce their state instead of showing it by colour alone; sortable table headers and the backup restore file picker work from the keyboard; the keyboard focus ring is visible in the light theme.
- Media cards: keyboard and screen-reader users open a title through its real title link, and buttons inside the card are reachable again. A failed request from a card now shows the server's reason.
- Error messages stay on screen for 10 seconds and pause while hovered. Settings toggles, votes, "Load more" and the cache warm-up buttons show a visible error when they fail instead of failing silently.
- The Activity "Live" badge turns off when the live connection drops.
- Low-contrast text (disabled-grey used for real content) and the Discover filter bar's selected segment were made easier to read; activity heatmaps follow your accent colour.

**Fixed**

- On phones (375px wide), filter bars, action rows and pagers wrap instead of running off the screen; dropdowns no longer make iOS zoom in; Admin → Issues is usable on narrow screens.
- iOS push notifications: alerts and deep links are always shaped the way the push relay accepts, so no notification is rejected for a too-long title or body. A relay rejection is now logged with the relay's reason.

### v0.27.0

**Changed**

- **Light theme and accent colours work everywhere.** Text fields, headings and filter menus that were white-on-white in light mode are readable, card borders and row dividers are visible again, and button labels stay readable under every accent colour in both themes. Status colours (success, warning, danger, info) were tuned against every background they sit on, including their own tinted chips.
- Every page now shows a loading placeholder shaped like the page itself instead of the Discover grid, and every list page uses the same empty-state message.
- The 404, error and maintenance pages share one layout; breadcrumbs cover Notifications, person pages and My Stats → Wrapped; the admin Activity sub-pages share one header and tab bar.
- All settings toggles use one shared switch.
- Runtime image moved to Node 26.9.0 (Alpine 3.23), and React updated to 19.3.0.

**Fixed**

- Selects and inputs lost their border in several places because two styling classes were merged wrongly.
- Keyboard: pressing Enter or Space on a button inside a media card no longer opens the title's page, and clicking the IMDb link no longer does either.
- An approval rolled back by a failed Radarr/Sonarr push no longer stays shown as Approved.
- The Request buttons show "Available" instead of "Requested" when the title is already on your server.
- "My votes only" shows each title's real vote count instead of 1.
- PayPal and Venmo donation links entered as `paypal.me/name` or a full URL no longer come out doubled.
- TV pages show the digital release date again, and dates no longer show as the previous day for servers west of UTC.
- Going past the last page on Issues, Votes, Popular and Top, or deleting the last row of an Activity history page, no longer shows an empty list.
- Only one Plex live connection runs per server (some setups opened two), and clearing the activity cache now reaches every page.
- Rate limits that apply to more than one route are now counted once, not separately for each route.
- A background fix-match job can always be polled for its status.
- Issue replies no longer appear twice, searches keep their spinner until they finish, and settings buttons stay disabled until their save or warm-up completes.
- The Users table no longer crashes on a user with an empty display name; disk sizes no longer read "NaN".
- An IP allowlist entry with a missing prefix length (`10.0.0.0/`) is rejected instead of allowing every address.
- Watch grades now also check other viewers for requests that were almost fully watched.
- Several settings descriptions and `.env.example` notes that described old behaviour were corrected (`TOKEN_ENCRYPTION_KEY` is required; there are no Plex/Jellyfin webhooks; the image tag has no `v`).

### v0.26.0

**Added**

- **Request watch grades.** Each user is graded A–F on how much of what they request they go on to watch, from play history. Admins see the grade beside each user on Admin → Users and beside each requester in the request queue; clicking it opens the per-request breakdown. The grade is display-only — nothing reads it to block a request or shrink a quota. Only approved requests count: approving a title counts for everyone who requested it, while pending and declined requests never count, nor does a request whose title nobody approved (a pending request that a library sync marked available when the title turned up).
- A request is scored only after a grace period (30 days by default), and only when play history was already tracking the user's media servers when it was fulfilled, so nobody gets an F for watches that were never recorded. A movie counts once watched (half credit once a quarter of it was played); a show is scored per season and the best season counts; a request the requester skipped still counts once enough other people watched it (two by default); the same title requested on two instances counts once.
- Settings → Media → **Watch Grades** tunes the grace period, the grade window, the share of a season's episodes needed, how many other viewers count, the letter cutoffs and the number of scored requests a letter needs — with a preview of how many users would land on each letter before saving. The feature can be switched off under Features → "Request watch grades", and is hidden while play history tracking is off. On the first start after upgrading, requests that were already approved or available are marked as approved once, so they count.

**Changed**

- Runtime image moved to Node 26.8.2 (Alpine 3.23). Bundled dependencies updated (Next.js 16.3.5, Prisma 7.10.0, Base UI 1.8.0).

**Fixed**

- Approving a brand-new show no longer fails with "no series found" while Sonarr's metadata still can't resolve it by TMDB id (observed a week after a premiere). The add now falls back to TMDB's own TVDB id for the show, and the download check, the issue flow and the arr-state debug endpoint find such a series the same way.
- Batch approve now reports each request whose Radarr/Sonarr add failed and went back to Pending, with the reason, and keeps those requests selected so they can be retried or declined. It used to answer with a clean success while the rows quietly returned to Pending, leaving the reason only in the server log.
- The recommendations job no longer releases every batch's rating refreshes at once when it finishes, which came back as a wall of TMDB rate-limit errors right after each run. Refreshes now run inline, one batch at a time, within the run's own lock.
- The settings side navigation now lists every card in its tab: Radarr 4K, Sonarr 4K and IP Geolocation were missing.

### v0.25.2

**Added**

- A **Rebuild picks** button in the "For You" page header lets admins refresh recommendations on demand instead of waiting for the 12-hour cycle. It rebuilds every active user's shelf, not just yours, and can take a few minutes on a cold recommendation graph.
- Settings → System → Scheduled Jobs now lists **Warm Recommendations** and **Warm Library**, each with its last run, duration, status and a Run button. Both jobs already ran on schedule but had no row, so there was no way to see when they last ran or to start one by hand. Warm Library is the full walk — TMDB metadata for the whole library plus the "For You" suggestion graph.

**Changed**

- A TV request now becomes available — and its requester is told it is ready to watch — only once Sonarr has every aired, monitored episode of the regular seasons on disk; specials don't count. Previously the first episode of a season pack could announce the whole show, either through Sonarr's download event or by the show turning up in Plex or Jellyfin. Shows Sonarr isn't tracking still become available when they appear in your library.
- As a result, a series with an aired episode that can never be found stays approved. Unmonitor that episode in Sonarr and the next sync marks the series complete, or mark the request available by hand. The admin debug endpoint `GET /api/admin/debug/arr-state` now reports series completion per Sonarr instance, for checking why a request is still waiting.
- "For You" now seeds from the last 300 titles you played, up from 200 (titles, not plays), and gives more weight to series you have watched in depth: sixty episodes of a show now count 1.7× as much as a title you saw once, up from 1.5×.

**Fixed**

- A Plex item that claims several TMDB titles (Plex merged their metadata) now resolves to the same title on every sync. The winner used to change between runs — most often while Plex was mid-scan — so availability badges and episode lists moved between the shows involved.
- Jellyfin fix-match no longer blames the metadata provider when Jellyfin could not be read at all while confirming a match. The error now says the item was unreadable, that whether the match applied is unknown, and that retrying straight away only queues another refresh on a server that is already not answering.
- The seed counts in the "For You" page header ("N you watched", "N on your watchlist", "N you requested") now come from the picks actually shown. They previously included picks that were never shown, and merged a movie and a TV show that share a TMDB ID.

### v0.25.1

A maintenance release. No functional changes to the app itself.

**Changed**

- Updated the authentication dependencies to their latest patch releases: `jose` (which signs the session token) and `openid-client` (which handles OIDC sign-in).

**Fixed**

- The `arm64` image's bundled Prisma CLI is now verified at build time, which it never was before. The check that proves the trimmed CLI still loads could not run on `arm64` while those images were built under emulation, so it was skipped there; `arm64` is now built on a native runner and the check runs on both published architectures.

### v0.25.0

**Changed**

- "For You" recommendations are now built from a server-wide graph instead of being re-derived for every user. A title's similar-titles list and its rating verdict are the same for everyone, so they are computed once per instance and reused — the per-user pass is now two database reads and no upstream call at all.
- Watch-history seeding reaches deeper: the last 200 titles you played, up from 100 (titles, not plays — one episode is not one seed).
- Older watches keep more of their influence. A year-old watch now counts about 65% of a fresh one, up from 43%, so shelves carry more variety at the cost of steering slightly less on the last few weeks.
- Clearing the TMDB cache now genuinely resets everything derived from it — grid metadata and the recommendation graph included — instead of leaving them serving the data you just cleared. Clearing MDBList or OMDB likewise resets stored rating verdicts.

**Fixed**

- An unreachable OMDB no longer poisons recommendations. Timeouts previously went unrecognised, so a network problem was recorded as "nobody has rated this" for a week and quietly demoted the affected titles.
- OMDB is now suspended after a run of connection failures, instead of spending ten seconds per request discovering the same outage thousands of times.
- Long-running cache warms stop when their lock expires. Previously they kept running unsupervised while the next scheduled run started a second copy alongside them, which could exhaust the database connection pool and surface as unrelated errors.
- A library sync that overruns now winds down safely rather than continuing without its lock, which could allow two full syncs to run at once.
- Titles MDBList has no record of are remembered as such, instead of being looked up again on every page load and falling through to OMDB each time.

### v0.24.3

**Fixed**
- Manual-import push alerts for Radarr/Sonarr named the download client (for example "stuck in SABnzbd") instead of the arr instance whose queue needs attention. Multi-instance setups now see the instance name; single-instance ones see the bare service.

**Changed**
- Runtime image moved to Node 26.8.1 (Alpine 3.23).
- Bundled dependencies updated (Next.js 16.3.4, jose 6.2.11) and CodeQL actions bumped to 4.37.9.

### v0.24.2

**Fixed**
- TV episode availability silently stopped updating on large Plex and Jellyfin libraries. The whole-table episode-cache rewrite ran inside one transaction, passed its 30-second budget and rolled back on every run; it now stages the rows outside the transaction and swaps them in atomically.
- Watch history could be lost while a library sync was running: the 5-second poller failed to start its transaction instead of waiting, and it is the only writer of Jellyfin play history.
- The "Try again" button on every error page threw instead of retrying (Next.js 16.3 renamed the prop it was reading).
- The navigation progress bar never appeared during a page load, only flashing after it completed.
- Repeated "re-save this row to encrypt at rest" warnings for the same setting, and warnings that could not name the setting at all.
- Admin fix-match reported a successful remap as a failure when a library sync reconciled the row first.
- The For You rail was computed on every home-page load even when the feature was switched off.
- Patched seven security advisories in bundled dependencies (five high).
- Around 110 further fixes from a full-codebase review, spanning the sync orchestrator, admin pages, settings forms and request handling.

**Changed**
- Cron runs now record a short history, so Admin -> Settings -> System shows how often a job actually ran.
- Warnings that restate an unchanged condition are logged once instead of on every pass.
- "Most rewatched" counts a TV show only when an episode was genuinely watched more than once.
- Published images are now scanned for both amd64 and arm64 before release.

### v0.24.1

A read-only burn test of a live instance surfaced 20 defects across the interface, the statistics and the copy. All are fixed here.

**Added**

- A root "page not found". An unmatched URL outside the app's own routes fell through to the framework's stock 404 with no way back.

**Changed**

- Upcoming is paginated at 40 titles. It previously rendered every cached row — 447 on a live instance — and each card queues a ratings lookup as it mounts.
- The header bell and the mobile notification badge share one poll. Both are mounted at every window size, so every page was issuing the same request twice.
- Settings' side navigation uses plain anchors: section links are now deep-linkable, keyboard-navigable and work with JavaScript disabled.
- Job intervals in Settings are shown in human units, and the misleading "Set to 0 to disable" hint is gone — the server rejects 0.
- The admin activity warm-cache control now says that it starts work on the first click, and carries a label for screen readers.
- Cron entries in the audit log show a summary; an unrecognised payload goes behind the existing toggle instead of dumping raw JSON into the table.
- Detail pages name themselves in the breadcrumb instead of reading "Detail".
- An out-of-range custom period in the activity filters is rejected with a reason rather than in silence.

**Fixed**

- MDBList's "no score" sentinel was printed as a real rating, and could hide a title's OMDB score behind it.
- Settings could report TV coverage above 100% (1798 of 1796, on a live instance) — the two halves of the ratio were counted from different tables.
- My Watch History and the admin per-user view reported different play counts for the same account (818 against 525).
- The transcode-reason breakdown rolled its tail into "Other reasons" instead of dropping it, so the listed counts did not sum to the transcode total.
- A short date range on the activity charts could print the same date twice on the axis.
- Changing two filters in quick succession silently reverted the first. Both filter bars now reconcile changes that are still in flight.
- On Requests, Vote to Delete and My Issues, the search box could crush the sort control into a vertical stack at some window widths.
- On Popular, the rank badge and the availability chips were drawn on top of each other.
- An available request showed its status twice on wider screens.
- An admin activity section heading could overlap the control beside it.

### v0.24.0

The audit release: a full-codebase every-line scan of all 914 source files closed 91 verified defects, alongside a session-lifetime rework.

**Added**

- Sign-ins from the iOS app no longer expire on a timer — the session ends only when you revoke it. Both device lists label these "Never expires — until revoked".

**Changed**

- "Remember me" now genuinely lasts the configured session duration. A hidden 1-hour inactivity timeout was cutting sessions short after any idle gap, and a 7-day ceiling was signing admins out weekly; both are gone, and a session now runs to the deadline it was issued with. Revoking a device (or changing your password) still ends it immediately.
- IPv6 rate-limit buckets key on the /64 prefix rather than the full address, so one holder of a standard delegation can no longer rotate addresses past the sign-up, OIDC and QuickConnect limiters.
- A partially-failed MDBList fan-out is served once but no longer cached for 12 hours, so a quota lockout or transient error can't pin a truncated list until it expires.

**Fixed**

- **Settings could never clear an optional value.** Blanking a Discord channel or role, a donation handle, the SMTP sender, a library selection, a path prefix, the MOTD or the maintenance message reported "Saved" and silently changed nothing. 27 more fields are now clearable — including both library pickers, which each promise "all libraries will be synced" when emptied. Masked secrets (SMTP password, Resend API key) deliberately remain non-clearable, so an echoed mask can never wipe one.
- Two admin activity charts could crash the dashboard when the pointer rested over a series that then shrank.
- A title becoming available left stale deletion votes behind when the requester's account had been deactivated.
- Watch leaderboards, the poster map and Wrapped merged a movie and a TV show sharing a TMDB id, so one could show the other's poster and play counts.
- OIDC accounts were classified as Plex accounts and could not be assigned a media server from the admin UI.
- The Votes page returned a server error when a query parameter appeared twice in the URL.
- A newly published or edited announcement stayed hidden from anyone who had dismissed the previous one; dismissal is now per-announcement.
- The navigation progress bar could blank mid-navigation when the previous navigation's hide timer fired late.
- An avatar that failed to load stayed on initials even after a valid image became available.
- Copy buttons threw instead of degrading gracefully where the clipboard API is unavailable (an `http://` LAN deployment). The API-docs viewer now shows the curl command for manual selection, and it applies `BASE_PATH` so copied commands work on a subpath deployment.
- "Claim" on an issue could take another admin's claim without the confirmation step when the button had been rendered from stale state.
- The "Fill master DB" button could reset itself mid-run, inviting a second concurrent fill.
- A `?page=` far beyond the last page drove the database offset into the trillions on two paginated endpoints.
- Admin-configured server URLs (Radarr/Sonarr/Jellyfin/Plex) rejected two cloud-metadata bypasses that the user-facing policy already blocked: 6to4/Teredo encodings of `169.254.169.254`, and AWS's IPv6 metadata address.
- A Discord DM could still be sent about a download whose request had just been deleted, and push notifications could still reach a deactivated admin's devices.
- A failed library scan silently skipped the work queued behind it.
- Patched a high-severity OpenSSL advisory in the shipped image (`CVE-2026-14456`, libssl3/libcrypto3 3.5.7-r0 → 3.5.8-r0).

### v0.23.1

**Added**

- "For You" picks now explain themselves ("Because you watched / requested …"), the strongest picks carry a **Top match** / **Strong match** badge that survives any sort or filter, and the shelf widens from 100 to 200 titles.
- "For You" seeds from your requests as well as your watch history and watchlist, so accounts without a linked media-server identity get a real shelf; users with little history get an honest starter shelf instead of filler.
- Fix-match runs as a background job the page polls — with live progress (phase, elapsed time, confirmation polls) — so a long series remap behind a reverse proxy no longer comes back as a false "failed". Jellyfin gets a confirmation card before the apply, like the Plex picker.
- Native clients: `GET /api/play-history/mine/wrapped`, `GET /api/requests/instances`, and a native OIDC sign-in path. The API contract version is now 3 (additive; older clients keep working).

**Changed**

- "For You" ranking is rebuilt: seeds are the last 100 titles played (titles, not episode rows), weighted by recency, play count and where each pick ranked; agreement between seeds is capped at 4× so franchise look-alikes stop owning the first page; abandoned titles are dampened; the quality prior weighs each rating source by its evidence, anchored on IMDb; the shelf stays consistent with the languages you actually watch.
- A Plex library scan no longer launches full syncs back to back: the scan-triggered sync now waits out a 2-minute window and observes a 10-minute cooldown.
- Series fix-match confirmations wait for Jellyfin's season/episode cascade (up to 10 minutes in the background, ~2 minutes for the synchronous path) instead of giving up at 20 seconds.

**Fixed**

- The activity Bandwidth panel: heavy Plex UHD sessions were erased and sub-1-Mbps Jellyfin streams were inflated 1000× (a two-hour phone stream reported 648 GB). Bitrates are now read in each server's own units, and Plex transcodes measure delivered bytes.
- Series fix-matches that had succeeded were reported as "did not confirm"; an apply that times out client-side is now treated as still applying, and a genuinely unconfirmed apply gets a diagnosed error (metadata lock, slow refresh) instead of advice pointing at the metadata provider.
- "For You" excluded titles properly: items marked "Not interested" were still consuming slots, one of the TMDB ranking terms had been dead, and seeds could be counted twice.
- "Request on <instance>" was offered to native clients for instances that were registered but not configured, which the request could only reject.
- Patched a high-severity advisory in a Prisma CLI dependency that ships in the image (`deepmerge-ts`, GHSA-ggr8-5vv4-36mx).

### v0.23.0

The remediation release: 102 verified findings from a full-tree review, closed across fifteen waves.

**Added**

- Jellyfin titles that appear in more than one library now keep every copy's item id, so a duplicated show no longer loses one copy's entire episode set.
- `/api/sync` reports `skippedSources` alongside `failedSources`, so a client can tell "this server was never configured" apart from "this server failed".
- Admin audit-log rows can be PII-scrubbed on demand, matching the scheduled scrub.

**Changed**

- Browse pages run the discover pipeline once per filter change instead of twice.
- `/popular` bounds its TMDB fan-out; the watch-activity ranking stays global across all servers by design.
- Database exports walk each table by keyset rather than LIMIT/OFFSET — roughly 14s to 0.5s on a 300k-row table, with byte-identical output.
- Bearer (native app) requests reuse the refreshed session token, halving their per-request session database cost.
- The OpenAPI document now matches the API: six undocumented operations added, and the audit-log, requests, votes, play-history, health and config entries corrected.

**Fixed**

- Database restores failed outright on any Jellyfin library row, because array columns were exported in the wrong format. The export looked successful and the restore rolled back everything.
- Email could hang forever against a silent SMTP relay, leaking the connection and permanently wedging the notification queue. Bare SMTP reply codes also cost a hidden 30 seconds per message while reporting success.
- A restart could mark a still-playing Plex stream as stopped and never show it again.
- Revoking one device's session no longer signs out every older native session.
- Deleting a grouped play now really removes it, instead of the play returning on reload with corrupted progress.
- Deactivated accounts no longer receive iOS push notifications.
- "Hide available" now hides only what you can actually watch, and agrees between the first page and every page after it.
- The play-history settings form could not be saved on a default install.
- Feature toggles no longer trip the admin rate limit and silently roll back.
- Failed actions in the UI surface an error instead of leaving a spinner.
- Sync buttons no longer report failure when a media server simply is not configured, nor success when a configured one genuinely fails.
- Discord's request flow matches the web routes; role sync no longer touches never-linked or deactivated accounts.
- Sonarr lookups no longer match the wrong series, and a large library no longer silently skips the episode-cache rewrite.
- Chart day labels no longer shift by a day for users east of UTC.
- Play-history search treats `%` and `_` as literal characters.
- Several UI elements lost a border or background to a class-merging bug.
- Security scanning can no longer pass green when the scanner itself fails.

### v0.22.1

**Fixed**

- **Now-playing failed for native clients.** The endpoint the iOS app reads for active sessions returned an error whenever anything was actually playing, which took the whole Activity dashboard down with it. The web dashboard was unaffected, so this only showed up in the app.

### v0.22.0

**Added**

- **A personalized "For You" page.** A dedicated browse page (and a home-screen rail) of recommendations built from your own watch history and watchlist, with a filter to show only titles already on your server — or only the ones that aren't yet. It's **off by default**: turn it on in Admin → Settings → Features, and the picks fill in over the first day as the background job builds them. Native apps get the same set through the API.
- **Per-instance Radarr minimum availability and Sonarr v3 language profiles.** Each named Radarr/Sonarr instance can now carry its own minimum-availability setting, and named Sonarr v3 instances their own language profile.
- **Per-server path-strip prefixes for named media instances.** Each named Plex/Jellyfin server can define its own movie/TV path-strip prefix from the media-instances manager.
- **Audit-log privacy controls.** A one-click scrub button, a configurable PII-retention window, and fuller human-readable detail summaries on each entry.
- **An optional reason field when blacklisting a title.**
- **A recurring library-cache warm.** A daily background job keeps the browse/library cache warm on long-uptime servers instead of letting it decay between restarts (tunable via `WARM_LIBRARY_INTERVAL`).

**Changed**

- **"For You" recommendations are sharper.** Suggestions come from TMDB's behavioral recommendations engine rather than keyword-similar titles, seeded from a wider slice of your recent watching plus your watchlist — so even a few-watches-a-month viewer gets a full, relevant set.

**Fixed**

A large reliability pass across the Radarr/Sonarr and Plex/Jellyfin integrations, including:

- **Ended TV series with unmonitored episodes or specials now flip to Available correctly** (they could previously stay stuck "requested" forever).
- **The Jellyfin "is this on the server yet?" check works again** — it was effectively always answering "yes", so Jellyfin-only setups notified before an import had actually landed.
- **Jellyfin sign-in and sync keep working on Jellyfin 10.12**, which disables the legacy auth headers Summonarr had been using.
- **The Plex server owner's watch history is attributed to their account** instead of going unlinked.
- **Resumed, pause-heavy playback records accurate watch and pause time** instead of over-counting.
- **Movie "awaiting release" vs "download pending" messaging uses the real digital/physical release dates** rather than the theatrical date.
- **Approving a title already present in Radarr/Sonarr re-monitors and searches it** instead of leaving the request stuck.
- **Radarr/Sonarr delete webhooks clear stale availability immediately** instead of waiting for the next full sync.
- **The Jellyfin "Sync Library" button in settings runs a full resync.**
- **Metadata ratings**: closed an OMDB rate-limit lockout gap and cut a large amount of redundant upstream traffic (TMDB / OMDB / MDBList / Trakt).
- **The Discord `/link` command self-heals.** Slash commands now re-register automatically on the first boot after an upgrade that changed them (hash-guarded, so an unchanged schema makes no Discord call) — so a fix like the `/link` token's 20→32 character limit takes effect without a manual "Register commands" click. If your server still shows the old 20-char limit after upgrading, set a **Server (Guild) ID** in Discord settings for instant per-server registration, or restart the Discord client to clear its cached command list.
- Plus many more correctness and efficiency fixes across library sync, the play-history poller, webhooks, TRaSH-Guides sync, connection tests, and fix-match.

**Dependencies**

- Bumped the Node base image, several GitHub Actions (CodeQL, zizmor, docker/login), and a group of patch-level app dependencies (Prisma, React, jose, and type definitions).

### v0.21.0

**Changed**

- **Action required before upgrading if you run without a reverse proxy.** Add `SUMMONARR_ALLOW_LOCAL_ONLY=true` to your `.env` if `TRUST_PROXY` is unset or `false` — the app now refuses to start in local-only mode without it, and the startup log names the same variable if you hit it. The reason: local-only mode is guarded solely by the `Host` header the *client* sends, and `Host` is trivially spoofed, so it was never a real barrier — anything that can reach the port can claim a private `Host` and be served. Setting the variable is you confirming the host is genuinely private (LAN-only, bound to loopback, or firewalled), with your network providing the access control. **If Summonarr is reachable from the internet, put it behind a reverse proxy and set `TRUST_PROXY=true` instead** — that is the supported shape, and it cannot be substituted with the new opt-in. **Deployments already running `TRUST_PROXY=true` are unaffected and need no change.**

**Fixed**

- **The Discord `/link` command accepts your token again.** Saving anything in Admin → Settings re-registered the slash commands with a 20-character limit on the link token, while the tokens minted on your Profile page are 32 characters — so Discord rejected every token before the command even ran, and the fix applied by the **Register commands** button was undone by the next settings save. After upgrading, hit **Register commands** once (or save any Discord setting) to publish the corrected command.
- **Pinning a Docker image version works.** The documented `SUMMONARR_VERSION=v0.20.2` spelling pointed at a tag that does not exist — published tags are bare semver — so the pull failed with `manifest unknown`. Drop the `v`: `SUMMONARR_VERSION=0.21.0`.
- **Large libraries no longer re-sync every five minutes.** If a full library sync took longer than five minutes — normal once a library gets big — the internal cron scored it as *failed* even though it had completed, and retried it five minutes later. It then failed the same way every time, so the hourly sync silently became a permanent every-five-minutes cycle, each one deleting and re-inserting the whole library. Symptoms were constant database write activity, a container log dominated by sync output, and Plex/Jellyfin being polled far more than intended. The sync now waits for the run to actually finish, so it returns to the hourly schedule; a genuinely stuck run is still caught and retried. No configuration change is needed, and the timeout is adjustable with `CRON_CALL_TIMEOUT` if you need to.
- **Quieter, more honest sync logs.** `full sync trigger failed: This operation was aborted` was logged whenever a Plex-triggered sync ran past the trigger's 30-second wait — but nothing had failed; the sync was still running and completed normally. It now says so instead of reporting a failure. Separately, titles whose Plex entry maps to more than one TMDB record were logged once per title on every sync; they are now summarised in a single line.

### v0.20.2

**Fixed**

- **"Remember me" now actually keeps you signed in.** Non-admin sessions were only ever shortened and never re-extended, so a browser session expired about an hour after sign-in no matter how much you were using it — the longer session lengths in settings were unreachable.
- **The admin Library page no longer invents TV mismatches, or hides real ones.** With the usual `/data/movies` + `/data/tv` layout every TV row collapsed onto a single entry, so at most one TV title was ever compared. Genuine mismatches were invisible, and two correctly-matched libraries could produce a false mismatch pairing two unrelated shows — which, if acted on, re-pointed a correct show at the wrong TMDB entry.
- **TV rows on the admin Library page now show their Sonarr status.** The lookup checked the season folder against Sonarr's series path, so a TV row never resolved a verdict at all.
- **Plex sign-in returns you to the page you started from** instead of always landing on the home page.
- **Requests are no longer starved on a server that has never synced cleanly.** The 24-hour fallback meant to notify you anyway could never engage.
- **Requests no longer stay stuck as Available** on deployments where a registered media server was never configured — that permanently blocked the change back to Approved.
- **A request Sonarr has already accepted is no longer rolled back to Pending** by a failure in the bookkeeping write that follows it.
- **Rating badges survive a provider outage.** The hourly cache clean-up was deleting the very rows the fallback relies on.
- **A frozen Plex stream is detected again.** A small playback-position correction counted as movement, so the stall detector never fired and a dead session could sit on the now-playing card indefinitely.
- **Completion-rate stats no longer merge unrelated unmatched titles** into a single viewing arc.
- **Deactivated accounts no longer receive "download pending" Discord messages.**
- **Notification-email verification works when signed in on a named Jellyfin server** — it always checked the default server.
- **Quality-profile lists respect per-user instance access**, which also stops them revealing which named instances exist.
- **Movie and TV detail pages check your session before fetching**, so an unauthenticated request cannot consume TMDB or OMDB quota.
- **Removing a media server no longer carries its library selection onto the next server** in the list.
- **The user-search box no longer bounces you back** to the list you just navigated away from.
- **Posters no longer occasionally show a film's artwork on a TV row** that shares its TMDB id.
- Smaller fixes: a malformed request token returned a server error instead of a permission error, a vote-cleanup write could silently never run, and season views issued one unbounded database write per episode.

**Changed**

- **The Top page no longer waits on missing ratings before rendering.** Titles whose ratings are not cached yet drop out of a minimum-IMDb filter on the first load and appear on the next — matching how the mobile app already behaves.
- **External ratings refresh shortly before they expire** rather than only after, so a rating is less often missing on first view. This uses somewhat more of the daily OMDB quota.

### v0.20.1

**Fixed**

- **The admin Activity page lost the title on every now-playing session.** A key mismatch introduced in v0.20.0 meant the resolved TMDB id was never found, so sessions fell back to a title-only match — which can match the wrong media type, and that wrong id was then saved permanently.
- **Turning off play-history tracking now actually stops it.** The Plex event stream stayed open after the setting was disabled and kept recording watch history.
- **High-bitrate streams no longer vanish from the bandwidth stats.** Anything above 100 Mbps — a 4K remux, typically — was recorded at a thousandth of its real bitrate, so the heaviest sessions were missing from the figures meant to show them. Bandwidth totals are also now exact rather than ~2% out.
- **An admin unlinking a server identity now actually hides that watch history.** The unlink appeared to do nothing because the history was still resolved through the provider id.
- **Requests are no longer wrongly marked unavailable** when a media server is registered but its connection details have been cleared — its library was silently left out of the check.
- **"Now available" emails are no longer dropped** when several land at once. They were opened faster than mail relays accept connections, and the notification is only sent once, so those emails were lost for good.
- **Users with the Manage Issues permission can see fix-match thumbnails.** Every thumbnail returned an error unless the account also had the Issue Admin role.
- **Admins are no longer notified about their own issue resolutions** over Discord and push.
- **Watch-history detail no longer merges two servers' items** that happen to share an id, and completion-rate stats no longer merge unrelated unmatched titles into one.
- **The "busiest day" figure now matches the chart above it** — it was counting abandoned starts the chart excludes.
- Several smaller hardening fixes: rate limits that could be widened by changing a browser header, an unbounded Plex library fetch, a stats cache key that could return another filter's data, and a migration script that pointed at a recovery flow which does not exist.

### v0.20.0

**Added**

- **Resync a single named media server.** The admin Resync buttons can now target any registered Plex/Jellyfin server rather than only the default one. Previously a named server could only be synced by waiting for the full orchestrator run.
- **Per-server Plex reachability.** The connection badge reports each configured Plex server independently, so one unreachable server no longer makes the whole integration look down.

**Fixed**

- **A TMDB outage no longer wipes everyone's recommendations.** The warm job replaces each user's stored list, and an outage produced an empty result that looked identical to "nothing to recommend" — so the list was cleared and the run reported success. An inconclusive result now keeps the existing recommendations.
- **Restricted servers no longer leak through a named resync.** Resyncing a named server re-filed its entire library under the default server, which is visible to everyone — exposing a restricted server's catalogue to users with no grant, and leaving the named server with no library rows until the next full sync.
- **Requests are no longer marked available from a server you cannot see.** A restricted server could flip a request to Available and send the "ready to watch" notification to users without access, and the once-only notification was consumed so the legitimate one never arrived.
- **A dropped database connection no longer takes the app down.** Any scheduled job holding the coordination lock crashed the whole process if PostgreSQL restarted or the connection was reaped mid-run.
- **Library selection is applied per server.** One server's selected libraries were being applied to every configured server.
- **The shared TV episode cache is rebuilt from every server.** A resync or episode refresh could wipe another server's episode data until the next full sync.
- **Clearing a webhook secret now works.** The settings page reported "Saved" while the old secret stayed valid, so revoking or rotating one silently did nothing. The field's description was also wrong: leaving it blank turns the webhook off, it does not disable authentication.
- **Issue "Refetch" searches the right Radarr/Sonarr instance.** An issue filed against the 4K copy re-grabbed the HD one and left the reported problem untouched.
- **Removed accounts stop receiving Discord messages.** Disabled accounts still got "awaiting release" and "download pending" notifications.
- **Deleting your data now removes your recommendation profile.** The admin purge left behind the per-user taste profile built from watch history and watchlist.
- **Watch history no longer merges titles across two servers.** Unmatched items from different servers could collapse into one entry with combined play counts and watch time.
- **A permission or role change no longer signs you out.** Editing a user's permissions could invalidate their session on the next page load and bounce them to the login screen.
- **The admin "send test notification" button works with a display-name email address.** It failed on exactly the setups where real notifications worked.
- **Bulk download-policy changes reach the right Jellyfin server**, and the admin Activity page no longer mixes up items with the same id on different servers.
- Several smaller hardening fixes: the machine-session IP allowlist is enforced on every endpoint, malformed request bodies are rejected rather than causing an error, and a stale role could previously let the last admin remove their own account.

### v0.19.0

**Added**

- **API Docs in the admin nav.** The OpenAPI reference at `/admin/api-docs` already existed but nothing linked to it, so it was reachable only by typing the URL. It now appears under Admin, and can be hidden with the new "API Docs page" toggle in Admin → Settings → Features.
- **Jellyfin server picker for the iOS app.** A user whose Jellyfin account lives on a named (non-default) server could not sign in from the app at all — the web login page built its picker in a way native clients had no access to. The app can now list the configured servers and pick one.

**Fixed**

- **Delegated admins were shown pages they cannot open.** Anyone granted Manage Users or Manage Requests received the *whole* admin menu, but 8 of its 11 destinations require full admin and simply bounced them back to the home page. Each entry is now shown only to someone who can actually open it, across the sidebar, the mobile tab bar and the mobile drawer.
- **The Settings link appeared for everyone.** The avatar menu offered Settings to every signed-in user, and it redirected all non-admins home. It is now shown only to admins.
- **The "For You" carousel could never be switched on.** Its toggle was missing from the settings write allowlist, so flipping it reported success, saved nothing and reverted on reload — and since the feature defaults to off, there was no way to enable it at all.
- **An admin could lose the entire admin menu.** An admin account whose permissions had been edited by hand to any other value resolved without the admin capability and saw no admin nav.
- **Admin "new request" push notifications** now open the request itself, where it can be approved or declined, instead of the title's detail page.
- **Fix Match could return the wrong server's result** on a multi-server setup, and Jellyfin sign-in did not validate the server name it was given — a differently-capitalised name resolved one server's connection while checking another's membership, refusing a legitimate first-time user.

### v0.18.0

**Added**

- **Multiple Plex and Jellyfin servers.** Summonarr is no longer limited to one Plex server and one Jellyfin server — you can register as many of each as you like under Admin → Settings → Media → "Additional media servers". Library sync, "now playing", watch history, request fulfilment and sign-in all work across every configured server. A title counts as available if it's on *any* of them, and the admin surfaces label which server each library item, session, watch and server-user came from.
- **Sign in against any of your servers.** Jellyfin's login screen gains a server picker when you've configured more than one; Plex sign-in needs no picker (Plex accounts are global) and now admits anyone who is a friend on *any* of your servers. Each server has its own admin token, its own "restrict sign-in to synced members" setting, and its own membership list.
- **Restricted servers with per-user access.** A named server can be marked **Restricted**, and its library then counts only for users you grant access to (Admin → Users → Permissions → "Media server access"). Ungranted users don't see its titles as available, aren't blocked from requesting them, and their requests are only marked Available — and only notified — once the title is on a server they can actually see. Admins always see everything, and a server left unrestricted behaves exactly as before.
- **A personalized "For You" row** on the home page, built from your own watch history and watchlist. Off by default — enable `feature.page.forYou` in Admin → Settings → Features, and give the background job a cycle or two to warm up first.
- Two admin diagnostics for when something looks wrong: one that explains why an account's watch history is empty, and one that dumps the whole ratings pipeline for a title.

**Changed**

- **Removing an account now disables it instead of erasing it.** Previously, removal scrubbed the account in place, which permanently detached that person's watch history — including anything they kept watching afterwards. Removal now switches the account off (all devices signed out, sign-in refused) while leaving history attributed. Permanent erasure — for a genuine "delete my data" request — is a separate, admin-only, two-step action under Admin → Users.
- De-registering a media server now cleans up the library rows it left behind. Previously those rows lingered forever, so a removed server's entire catalogue kept reading as "in library" everywhere.

**Fixed**

- Fixing a bad Plex/Jellyfin match from the admin library page could rewrite the *wrong* server's library once more than one was configured. Bad-match detection also went silently empty in that situation, reporting "no problems found" when it had simply failed to compare anything.
- Assorted account and notification correctness: accounts removed before this release could be re-enabled into an unusable state; removed and disabled accounts could still receive request and issue notifications; and a purge racing a reactivation could leave an account in an inconsistent state.
- Watch history: rewatches chained incorrectly, a play's group-wide flags were computed over only part of the group, and poster lookups could pick the wrong artwork for a title that exists as both a film and a series.
- Sign-in reliability: a rotated session token wasn't forwarded to the downstream verifier, and Plex sign-in could stall for over a minute per unreachable server.
- Radarr/Sonarr: an empty root folder broke every add on that instance, candidate releases sorted by date as text rather than chronologically, and a failed lookup could be cached as though it had succeeded.
- Docker: a malformed cron interval could silently stop the background jobs, and the health check was wrong when hosting under a subpath.
- Search boxes across the app mishandled `%` and `_`, treating them as wildcards instead of literal characters.
- Security hardening across search inputs, request bodies, URL handling, DNS caching, admin privilege checks and a dependency advisory.

### v0.17.3

**Fixed**

- Machine sessions (Admin → Settings → "Machine session API") were both broken and destructive: the very first request using one failed, and it silently signed the admin it impersonates out of every device. Minting one is now safe.
- Bulk "Request all" could be used to escalate privileges. A user granted "request on behalf of" — without being an admin — could file requests as an admin and thereby skip the approval queue, reach 4K and other restricted instances, and bypass their own content-rating cap and request quota. On-behalf requests are now limited to users no more privileged than the requester.
- A Sonarr "Download" webhook whose two ids disagreed could mark the wrong request Available, notifying a user their show was ready when nothing had downloaded.
- Database backups could silently come out incomplete: a single table the backup couldn't read made every remaining table export as empty, while the download still looked successful. Restoring such a file would have lost data. A backup that can't be taken completely now fails loudly instead.
- Hardened the encrypted-backup restore against a tampered backup file.
- Plex, Jellyfin QuickConnect and OIDC sign-in were all impossible when Summonarr is hosted under a subpath (`BASE_PATH`), along with the notification-email confirmation link and several post-login redirects.
- Setting a user's request quota to `0` silently meant "unlimited" and also removed the global quota for them. It's now rejected with an explanation — clear the user's request permission to stop them requesting.
- An admin declining a request while a library sync was running could have that decline silently reverted.
- Saving Settings when a connection test failed could leave the Discord bot using a rolled-back public key until the app restarted.
- An auto-approved request whose push to Radarr/Sonarr failed no longer goes silently missing — admins are notified so it can be picked up.
- Assorted fixes to ratings caching, notification delivery, per-instance scoping, and rate limiting.

### v0.17.2

**Fixed**

- Completed the log-hardening started in v0.17.1: line breaks in values coming back from Plex, Jellyfin, Radarr, Sonarr or Discord are now removed from server log output rather than turned into spaces, which is what actually prevents a forged log line. v0.17.1 tightened the surrounding cases but left this one open.

### v0.17.1

**Fixed**

- **Security hardening — upgrading is recommended.** Patched two vulnerable dependencies that ship inside the container image: a path-traversal issue in the CSS build toolchain, and a validation bug in a Prisma dependency that is loaded during container startup. Also hardened server-side logging so a value coming back from Plex, Jellyfin, Radarr, Sonarr or Discord can no longer forge extra log lines, smuggle terminal escape sequences into an operator's console, or reverse displayed text.

### v0.17.0

**Added**

- Watch stats: a personal **My Stats** page showing your own viewing at a glance — total plays and watch time, your most-watched titles, a 365-day activity calendar, a day-by-hour viewing heatmap, and your platform and device breakdowns. Every user sees only their own history; requires play-history tracking to be enabled.
- Year in Review: a personal "Wrapped"-style recap linked from **My Stats** — your headline hours, plays and titles for the year, your #1 title, biggest binge day, prime-time day and hour, longest single sitting, finish rate, busiest month, and go-to device, with a year picker to revisit previous years.
- iOS: your personal watch stats are now available to the Summonarr iOS app.
- Cast & people: tapping a cast member now opens a full, shareable **person page** — their photo, bio, and filmography with availability badges and one-tap requesting — replacing the old in-place popup.

**Fixed**

- Plex sign-in errors now show the real cause — an expired sign-in flow, a server error, or a Plex connection that needs re-authorizing — instead of a blanket "you don't have access". A network failure while finishing sign-in also no longer leaves the page stuck on a spinner.

### v0.16.4

**Fixed**

- **Security hardening — upgrading is recommended.** Closed an authentication bypass that could expose the browse/discovery pages to an unauthenticated visitor, an open redirect in the login/OIDC sign-in flow, a server-side request forgery in the admin fix-match thumbnail proxy, and a request-permission check that could be sidestepped by leaving the target instance unspecified. Also tightened admin session lifetime and machine-session IP enforcement, escaped several notification/email/CSV/link output paths, blocked a crafted backup from running arbitrary SQL during a restore, and bounded a number of reads and fan-outs against denial-of-service.
- MDBList ratings populate again — bulk lookups were matched against MDBList's internal id instead of the TMDB id, so no MDBList ratings were being cached.
- The mobile **More** navigation menu no longer crashes the app when opened.

### v0.16.3

**Changed**

- Docker: the runtime image is ~34% smaller (705 MB → 468 MB). The Prisma migrate tooling and unused glibc image binaries are pruned from the shipped container, so pulls and cold starts are faster with no change in behavior.
- Performance: the admin activity page loads disk-space stats in parallel with its other data, live refresh and the admin request list debounce their refresh bursts, and the toast context is memoized.

**Fixed**

- Availability badges: an availability check no longer poisons the cached Radarr/Sonarr verdict for six hours (the two now use separate cache keys).
- Ratings: newly released titles pick up the short "fresh" ratings refresh window, and MDBList list handling tolerates error-bodied 200 responses and no longer mismatches foreign-ID batch lookups.
- Base path: fixed roughly nine links and redirects that ignored a configured `BASE_PATH` (search, cron run-now, cache warm, session terminate, audit export, fix-match thumbnails, the Plex sign-in redirect, and heatmap links).
- Jellyfin QuickConnect: sign-in polling now cancels cleanly and backs off between attempts.
- Auth & sync: settings connection checks return 422 on a bad token, and the Radarr/Sonarr sync routes return 403 to match the rest of the API.

### v0.16.2

**Changed**

- Accessibility: screen-reader announcements for asynchronous actions, focus traps in dialogs, correct menu/ARIA roles, AA-contrast fixes throughout, and a fully keyboard-navigable appearance menu.
- Performance: faster admin request/vote and activity pages and quicker cold discovery loads — new database indexes (admin scans, TmdbCache prefix lookups, Notification unread counts), stabilized play-history pagination, and server pages that no longer wait on serial data fetches (loading skeletons added).

**Fixed**

- Plex/Jellyfin: raised the library-fetch cap to 50 MB so large libraries (over ~3k items) no longer truncate silently.
- Live activity: the Plex event stream recovers the client feed after a permanent failure and only resets its reconnect backoff after staying connected.
- Sync & auth: gate a request's revert/re-push on its own synced instance, stop a dual-library "now available" notification from being skipped, and fix a session-rotation cutoff off-by-one.
- Ratings: the discovery grid's OMDB fallback now matches the detail page, and TMDB detail rows self-heal when cached data is corrupted while preserving certification.
- Requests & instances: reject the reserved "4k" slug from the instance registry, and unify handling when an auto-routed request lands on an instance the user can't access.
- Backup: refuse empty restores and gate chunked setup uploads at chunk 0.
- Admin: a concurrent trash-guides application delete now returns 404 instead of a 500.
- Notifications: web-push messages expire after 24 hours, and SMTP AUTH is refused on unencrypted connections.
- Security: redact Discord tokens that appear in URL paths from logs, and NFKC-normalize new usernames.
- Docker: guard the play-history loop against crashes, honor `.env.local` interval overrides, and drain in-flight work fully on shutdown.

### v0.16.1

**Changed**

- Build toolchain: the codebase is now typechecked by both the classic TypeScript 6 compiler (used by `next build`) and the native TypeScript 7 compiler (`tsgo`), side-by-side. No runtime changes — the shipped app is identical to v0.16.0.

### v0.16.0

**Added**

- Named-instance request surfaces: "Request on ⟨instance⟩" buttons on movie/TV pages, per-user instance access grants in the admin user editor (Permissions & Quota → Instance access), instance chips in the admin request queue, and an approve-time quality-profile picker that reads the request's actual instance.
- Collection "Request all" and Discord `/request` now auto-route to named instances (e.g. anime) the same way single requests do.
- TRaSH Guides can manage every configured Radarr/Sonarr instance — the HD/4K toggle is now an instance picker.
- Jellyfin community-rating badge on detail pages, plus admin toggles to hide any rating source everywhere (Settings → External Ratings → Visible rating badges).
- The issue "Replace" release browser can target any instance, and grab-completion notifications match the instance that grabbed.
- Admin: disk-space stats for every instance, library-diff arr verdicts merged across all instances, and a ratings-state debug endpoint.

**Changed**

- Ratings pipeline overhaul: detail pages now show the full rating set (Letterboxd, MDBList, MyAnimeList, Roger Ebert) on every path, stale ratings serve instantly and refresh in the background, and OMDB daily-quota exhaustion backs off for an hour instead of retrying every request.

**Fixed**

- Top Rated no longer drops Trakt/MDBList-sourced titles that carry no TMDB vote count.
- Most Rewatched on the admin activity dashboard shows posters again.

### v0.15.0

**Added**

- Multiple Radarr/Sonarr instances: run named instances beyond the default and 4K — for example a dedicated **anime** instance. Requests auto-route by content (anime, detected from TMDB, lands on the anime instance) or can target a specific instance explicitly, and access to a named instance can be granted per user.
- Named-instance setup mirrors the main Radarr/Sonarr config: an auto-generated webhook secret with a copyable webhook URL, plus root-folder and quality-profile pickers loaded live from that instance.

**Fixed**

- Backup: fixed a restore stall when an encrypted chunk was smaller than the GCM auth tag, and prevented an in-progress import from being reclaimed on a same-id retry.
- Email: strip CR/LF/NUL characters from notification sender/recipient addresses (header-injection hardening).

### v0.14.0

**Added**

- Watchlist: a personal watchlist — add titles from any detail page and browse them on the new **Watchlist** page.
- "Not interested": hide titles you don't want to see and they drop off every discovery surface (home, movies, TV, search, upcoming, top). Manage them on the new **Hidden** page.
- Title blacklist: admins can blacklist a title, which then shows as unrequestable everywhere — web and Discord — instead of being silently hidden.
- Parental controls: a per-user content-rating cap that blocks requests for titles above a chosen maturity rating, enforced on both the web and Discord request paths.
- Quality profiles: users with the advanced-request permission can pick a Radarr/Sonarr quality profile at request time.
- Requester tags: Radarr/Sonarr adds are tagged with the requesting user, so admins can see who asked for a title.
- Notifications: an in-app notification inbox with a real-time bell and unread badge, a full **Notifications** page (mark-read and clear), and success toasts for actions like watchlisting, hiding, requesting in 4K, and reporting an issue.
- Email notifications: Jellyfin users can add and verify their own notification email address from their profile.

**Fixed**

- Requests: a second user can again request a title that is already queued for someone else (the web UI was incorrectly blocking it).
- Email: the notification-email preference now gates every notification send.
- API: rate-limited responses now include a `Retry-After` header so clients back off correctly.
- Hardening: bounded async fan-outs and added request-size caps, input validation, and admin-account guards across the admin, requests, and sync paths.

## Feedback

If something breaks, open a GitHub issue with the details listed in [Contributing](#contributing) below.

Particularly useful feedback:

- Anything that breaks with large Plex or Jellyfin libraries (thousands of items).
- Edge cases in the Radarr/Sonarr approval pipeline (stuck requests, missing badges).
- Auth flows: Plex OAuth, Jellyfin QuickConnect, and OIDC providers other than Authentik.
- Mobile layout issues or Web Push notification failures.

There is no mailing list or Discord. GitHub Issues is the only channel.

## Contributing

**Bug reports and feature requests are welcome.** If you open an issue, please include:

- A clear description of the problem or requested feature.
- Steps to reproduce (for bugs): what you did, what you expected, what actually happened.
- Relevant environment details: Docker image tag, host OS, which external services (Plex, Jellyfin, Radarr, Sonarr) are involved.
- Log output from `docker compose logs summonarr` covering the failure window.
- For request-pipeline issues: the output of `/api/admin/debug/arr-state?tmdbId=<id>&type=movie|tv` (admin only).

Issues opened without sufficient detail to reproduce or understand the problem may be closed without action.

## License

Summonarr is licensed under the **GNU Affero General Public License v3.0**. See [`LICENSE`](./LICENSE) for the full text.

This means that if you run a modified version of Summonarr on a network server and let others interact with it, you must also make the modified source code available to those users.
