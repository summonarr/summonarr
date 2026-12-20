# syntax=docker/dockerfile:1
# ── Stage 1: deps ─────────────────────────────────────────────────────────────
FROM node:26.14.0-alpine3.23@sha256:b8c56f4bf34a261b6f580d6b0bc56cee3bd0271208a8457935d47d5778b411cc AS deps
WORKDIR /app

# No `apk upgrade` in the build stages: none of their OS packages reach the
# runner image, which upgrades (with version floors) on its own below.
COPY package*.json ./
# patch-eslint-plugin-react.mjs runs from package.json's postinstall hook
# to fix the eslint-plugin-react / ESLint 10 incompatibility. It has to
# exist on disk before `npm ci` triggers the hook, so copy it ahead of
# the rest of the source tree.
COPY scripts/patch-eslint-plugin-react.mjs ./scripts/patch-eslint-plugin-react.mjs
# BuildKit cache mount keeps ~/.npm warm across builds — repeat installs
# pull from local cache instead of re-downloading from the registry.
# --prefer-offline forces use of the cache when present; --no-audit/--no-fund
# skip the registry round-trips that npm normally adds to ci runs.
RUN --mount=type=cache,target=/root/.npm \
    npm ci --legacy-peer-deps --prefer-offline --no-audit --no-fund

# ── Stage 1b: prisma-gen (runs on native builder platform) ───────────────────
# Running `prisma generate` under QEMU (an emulator used when cross-building,
# e.g. linux/arm64 on an amd64 machine) crashes Prisma's schema-engine binary.
# CI builds each arch natively now, but a local cross-build still hits this. The generated client is platform-independent JavaScript — we use
# @prisma/adapter-pg (Driver Adapter mode), not the native query engine — so
# it is safe and much faster to generate on $BUILDPLATFORM and copy the
# output into the target-arch builder stage.
FROM --platform=$BUILDPLATFORM node:26.14.0-alpine3.23@sha256:b8c56f4bf34a261b6f580d6b0bc56cee3bd0271208a8457935d47d5778b411cc AS prisma-gen
WORKDIR /app

COPY package.json package-lock.json ./
COPY scripts/prune-lockfile.mjs ./scripts/prune-lockfile.mjs
# `prisma generate` needs only the prisma CLI + @prisma/client (which the
# generator imports types from) — installing the full 700-package tree here
# was wasted work (~90s of duplicate downloads with the `deps` stage).
# prune-lockfile.mjs carves those packages plus their transitive closure out
# of the repo lockfile so `npm ci` installs them hash-pinned to the vetted
# resolutions instead of re-resolving transitives at build time (OpenSSF
# Scorecard: Pinned-Dependencies). Cache mount shares ~/.npm with the deps
# stage so repeat builds are near-instant.
RUN node scripts/prune-lockfile.mjs --out . prisma @prisma/client dotenv
RUN --mount=type=cache,target=/root/.npm \
    npm ci --no-audit --no-fund --prefer-offline

COPY prisma ./prisma
COPY prisma.config.ts ./prisma.config.ts
# prisma.config.ts reads DATABASE_URL. `prisma generate` never connects, so a
# dummy value is enough to give the config a well-formed datasource URL.
ENV DATABASE_URL="postgresql://build:build@localhost:5432/build?schema=public"
RUN npx prisma generate

# ── Stage 2: builder ──────────────────────────────────────────────────────────
FROM node:26.14.0-alpine3.23@sha256:b8c56f4bf34a261b6f580d6b0bc56cee3bd0271208a8457935d47d5778b411cc AS builder
WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY . .

# Pull the prisma client generated on $BUILDPLATFORM into the target-arch tree.
COPY --from=prisma-gen /app/src/generated/prisma ./src/generated/prisma

# Build Next.js (standalone output). BASE_PATH is BUILD-TIME per Next's docs — it is
# inlined into the client bundle, so a runtime env can't change it. It MUST be a build
# ARG. Build with `--build-arg BASE_PATH=/request` to serve under a sub-path; the
# runner stage re-declares it so the entrypoint + HEALTHCHECK prefix matches.
ARG BASE_PATH=""
ENV BASE_PATH=$BASE_PATH
ENV NEXT_PUBLIC_BASE_PATH=$BASE_PATH
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build

# npm installs BOTH libc flavors of sharp's prebuilt binaries and Next's
# standalone tracing ships them all, but this image runs on Alpine (musl) —
# the glibc libvips/sharp variants (~17 MB per arch) can never load here.
# The `linux-*` glob is safe: musl dirs are named `linuxmusl-*`, which the
# literal `linux-` prefix does not match. (outputFileTracingExcludes was
# tried first and did not actually drop these — hence the explicit rm.)
RUN rm -rf .next/standalone/node_modules/@img/sharp-libvips-linux-* \
           .next/standalone/node_modules/@img/sharp-linux-*

# ── Stage 3: migrate-deps ─────────────────────────────────────────────────────
# Install ONLY what the entrypoint needs at boot (prisma CLI for `db push`,
# plus dotenv and pg), pinned to the lockfile's exact versions.
# No build tools needed — prisma has no native addons (engines are pre-compiled binaries).
FROM node:26.14.0-alpine3.23@sha256:b8c56f4bf34a261b6f580d6b0bc56cee3bd0271208a8457935d47d5778b411cc AS migrate-deps
WORKDIR /app

COPY package.json package-lock.json ./
COPY scripts/prune-lockfile.mjs ./scripts/prune-lockfile.mjs
# prisma + dotenv + pg, hash-pinned: prune-lockfile.mjs carves them plus
# their transitive closure out of the repo lockfile so `npm ci` installs the
# vetted resolutions instead of re-resolving at build time (OpenSSF
# Scorecard: Pinned-Dependencies). Overrides (mysql2, deepmerge-ts, …)
# come from the root package.json automatically — the previous inline copy
# of that list had already drifted from it. These node_modules ship into the
# runner image, so build-time resolution here was a real supply-chain gap.
# Cache mount shares ~/.npm with deps + prisma-gen stages.
RUN node scripts/prune-lockfile.mjs --out . prisma dotenv pg
RUN --mount=type=cache,target=/root/.npm \
    npm ci --no-audit --no-fund --prefer-offline

# The Prisma 7 CLI's declared dependency tree drags ~185 MB of interactive
# tooling (`prisma studio` UI, `prisma dev` PGlite runtime, mysql drivers,
# typescript, react, chart.js, …) that `db push` — the only command the
# entrypoint runs — never loads. Prune it; the script keeps the native
# schema-engine binary (db push runs it, and re-downloads it at boot if
# missing — a hard no for offline deployments) and the thin studio-core/dev
# entry files the CLI require()s at module load.
COPY scripts/prune-migrate-deps.mjs ./scripts/prune-migrate-deps.mjs
RUN node scripts/prune-migrate-deps.mjs

# Smoke-test the pruned tree with a REAL `db push` against an unreachable DB:
# it must get all the way to P1001 (can't reach database server), which proves
# the full CLI module graph — prisma.config.ts loading, schema parsing, native
# engine spawn, error formatting — still loads with the pruned node_modules.
# A missing module would surface here as a build failure instead of a boot
# crash in user containers. PRISMA_ENGINES_MIRROR is unreachable on purpose:
# if the CLI tries to download an engine at this point, that's a bug too.
COPY prisma ./prisma
COPY prisma.config.ts ./prisma.config.ts
RUN out=$(DATABASE_URL="postgresql://smoke:smoke@127.0.0.1:9/smoke" \
      PRISMA_ENGINES_MIRROR="http://127.0.0.1:9" \
      node node_modules/prisma/build/index.js db push 2>&1); \
    echo "$out" | grep -q "P1001" || { echo "$out"; \
      echo "[migrate-deps] smoke test FAILED: pruned prisma CLI cannot reach P1001 — module graph is broken"; exit 1; }

# ── Stage 4: runner ───────────────────────────────────────────────────────────
FROM node:26.14.0-alpine3.23@sha256:b8c56f4bf34a261b6f580d6b0bc56cee3bd0271208a8457935d47d5778b411cc AS runner
WORKDIR /app

# Upgrade Alpine packages (fixes libssl3/libcrypto3/busybox/musl CVEs).
# The base image is pinned by digest, so the `apk upgrade` layer never
# invalidates on its own — without a literal change to this RUN, BuildKit's gha
# cache (docker-publish.yml: cache-from/to type=gha) replays the layer frozen at
# whatever Alpine packages were current when it was first cached, so OS-package
# CVE fixes never reach a rebuilt image (this is why published images stayed on
# libssl3 3.5.6-r0 after 3.5.7-r0 shipped). The explicit floored `apk add` both
# (a) changes this RUN string to force the layer to rebuild and pull current
# patches and (b) fails the build loudly if Alpine can't satisfy the patched
# version. Bump the floor when the next libssl3/libcrypto3 CVE lands.
# zlib is floored for exactly that reason: on 2026-10-07 the v0.32.1 release
# build's amd64 leg replayed this layer from the `build-amd64` gha cache scope,
# frozen with zlib 1.3.2-r0 (CVE-2026-85091, HIGH), while the arm64 leg
# rebuilt it fresh and got 1.3.2-r1 — the post-push Trivy scan refused the
# amd64 image and the release never published. A re-run replays the same
# cache, so only a change to this RUN string gets a rebuilt layer; the floor
# also fails the build loudly if a mirror cannot supply the patched version.
# libpq is floored for the same reason: on 2026-11-15 the v0.40.0 release
# build replayed this layer with libpq 18.6-r0 (76 HIGH postgresql CVEs, fixed in
# 18.7-r0) and the pre-push Trivy gate refused it.
# busybox is floored for the same reason (it also covers busybox-binsh and
# ssl_client, which share its version): on 2026-12-18 the v0.41.6 release's
# arm64 leg got busybox 1.37.0-r31 (CVE-2026-38754 HIGH, fixed in r32;
# CVE-2026-38753, fixed in r33) because Alpine's aarch64 builder lagged x86_64,
# and the per-arch Trivy scan refused the image, so 0.41.6 never published.
# postgresql17-client (~4 MB: pg_dump, psql, pg_restore) is for the entrypoint's
# opt-in pre-upgrade dump (SUMMONARR_PRE_UPGRADE_DUMP_DIR); the Postgres sidecar
# is 17, and pg_dump must not be older than the server.
# tini (~70 KB) is PID 1 — see ENTRYPOINT below.
# Remove npm and npx — the entrypoint uses node directly; no npm needed at runtime.
# This eliminates the entire class of npm-bundled CVEs (picomatch, brace-expansion, etc).
RUN apk upgrade --no-cache && \
    apk add --no-cache 'libssl3>=3.5.9-r1' 'libcrypto3>=3.5.9-r1' 'zlib>=1.3.2-r1' 'libpq>=18.7-r0' 'busybox>=1.37.0-r33' 'busybox-binsh>=1.37.0-r33' 'ssl_client>=1.37.0-r33' \
        postgresql17-client tini && \
    rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
# Re-declare the build arg in the runner (ARG is per-stage) so the entrypoint cron loop
# and the HEALTHCHECK below can prefix their internal loopback URLs with the same
# sub-path the bundle was built with.
ARG BASE_PATH=""
ENV BASE_PATH=$BASE_PATH
# Cap the V8 heap so GC runs more aggressively instead of accumulating garbage.
# RSS will still exceed this (code, stack, native libs add ~50-80 MB on top).
ENV NODE_OPTIONS=--max-old-space-size=1024

# Non-root runtime user. The app tree below is copied root-owned (world-readable)
# so the running server cannot rewrite its own code or the entrypoint; only the
# data and cache dirs, made after the last COPY, are writable by it.
RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nextjs

# Standalone output — bundles its own minimal node_modules (next, react, etc.)
# Prisma 7 generates the client into src/generated/prisma (traced as source), so @prisma/* is
# not in the standalone's node_modules and does not need to come from prod deps.
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public

# Prisma schema + config for the `db push` the entrypoint runs at startup
# (this project has no migrations directory — guardrail 3).
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/prisma.config.ts ./prisma.config.ts

# License compliance: Next.js standalone tracing strips LICENSE/NOTICE files
# from node_modules, so the project license (AGPL-3.0) and the third-party
# notices (MIT/BSD/ISC/Apache attribution + the LGPL libvips relink notice
# and full LGPL/GPL text) must be carried into the image explicitly.
COPY --from=builder /app/LICENSE ./LICENSE
COPY --from=builder /app/THIRD_PARTY_LICENSES.txt ./THIRD_PARTY_LICENSES.txt

# Operator scripts invoked via `docker compose exec` (no runtime imports).
# Standalone-traced — only what's listed here ships. `pg` ships in node_modules
# already (migrate-deps stage), so these scripts have what they need.
COPY --from=builder /app/scripts/reset-password.mjs ./scripts/reset-password.mjs
COPY --from=builder /app/scripts/create-user.mjs ./scripts/create-user.mjs

# Merge prisma CLI deps on top of the standalone's node_modules.
# COPY into an existing directory adds files without removing what's already there,
# so the standalone's next, react, etc. are preserved.
COPY --from=migrate-deps /app/node_modules ./node_modules

# Entrypoint script
COPY docker-entrypoint.sh ./docker-entrypoint.sh

# The only paths the runtime user writes: /data (restore scratch, opt-in dumps)
# and Next's image cache. Made AFTER the last COPY so no copy can reset them.
# Root-owned node_modules also means `db push` can't re-download a missing
# schema engine — the binary must stay in the image (migrate-deps, CLAUDE.md).
RUN chmod +x ./docker-entrypoint.sh && \
    mkdir -p /data /app/.next/cache && \
    chown -R nextjs:nodejs /data /app/.next/cache

USER nextjs

EXPOSE 3000
ENV PORT=3000
ENV HOSTNAME=0.0.0.0

# Container health probe — hits the in-app /api/health endpoint with busybox
# wget, the same probe as both compose files: a node process per probe cost tens
# of MB and a cold start every few seconds. -Y off: an operator's http_proxy
# must not route the loopback probe. The start period
# covers the whole boot: the database wait (up to 60s), the opt-in pre-upgrade
# dump, the pre-push scripts and `prisma db push` before node even starts. A
# failed probe inside it doesn't count, and the first passing one ends it, so a
# wide window costs nothing; --start-interval probes every 5s meanwhile (Docker
# 25+; older engines ignore it). Keep it equal to both compose files'
# start_period (tests/entrypoint.test.mts). A large dump can still outrun it —
# under Swarm or an autoheal sidecar, raise it further.
HEALTHCHECK --interval=30s --timeout=5s --start-period=300s --start-interval=5s --retries=3 \
  CMD wget -q -Y off -T 4 -O /dev/null "http://127.0.0.1:${PORT:-3000}${BASE_PATH}/api/health" || exit 1

# tini as PID 1: the kernel ignores any signal PID 1 has no handler for, so with
# the shell script as PID 1 a `docker stop` during boot was ignored until the
# grace period ran out and the container was SIGKILLed mid-step. tini forwards
# the signal to the script (whose boot-phase trap ends boot at the next step)
# and reaps orphaned children.
ENTRYPOINT ["/sbin/tini", "--", "./docker-entrypoint.sh"]
