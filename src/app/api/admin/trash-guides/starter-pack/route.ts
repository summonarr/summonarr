import { NextResponse } from "next/server";
import { withAdmin } from "@/lib/api-auth";
import { logAudit, auditContext } from "@/lib/audit";
import { applySpecs, describeSchemaError } from "@/lib/trash";
import { resolveStarterPack, STARTER_PACK } from "@/lib/trash-recommendations";
import { withAdvisoryLock, TRASH_SYNC_LOCK_ID } from "@/lib/advisory-lock";
import { isFeatureEnabled } from "@/lib/features";
import { checkRateLimit } from "@/lib/rate-limit";
import { tooManyRequests } from "@/lib/http";
import { translatorForRequest } from "@/lib/i18n/server-locale";
import { lockBusyResponse } from "@/lib/lock-http";

export const GET = withAdmin(async (req, _ctx, _session) => {
  try {
    const items = await resolveStarterPack();
    return NextResponse.json({ items });
  } catch (err) {
    const schemaDiagnostic = describeSchemaError(err);
    if (schemaDiagnostic) {
      // The TrashSpec table doesn't exist yet (schema not pushed): return the
      // curated list with no specs plus a hint, instead of a 500.
      const emptyItems = STARTER_PACK.map((item) => ({ item, spec: null, application: null }));
      return NextResponse.json({ items: emptyItems, schemaDiagnostic });
    }
    // A non-schema failure's text can name the database host or a query: it
    // goes to the log, and the browser gets a generic message.
    console.error("[trash] starter pack read failed:", err);
    return NextResponse.json(
      { items: [], error: translatorForRequest(req)("apiAdmin.trash.internalError") },
      { status: 500 },
    );
  }
});

export const POST = withAdmin(async (req, _ctx, session) => {
  const t = translatorForRequest(req);
  // Kill-switch parity: applies curated specs to Radarr/Sonarr, so a disabled TRaSH
  // integration must block it. (GET is a read-only preview and stays open.)
  if (!(await isFeatureEnabled("trashGuidesEnabled"))) {
    return NextResponse.json({ error: t("apiAdmin.trash.disabled") }, { status: 403 });
  }
  // Per-admin rate limit, matching apply/refresh — this route applies the same
  // kind of Radarr/Sonarr writes as /api/admin/trash-guides/apply and shouldn't
  // be a lighter-gated way to trigger the same burst.
  if (!checkRateLimit(`admin-trash-starter-pack:${session.user.id}`, 10, 5 * 60 * 1000)) {
    return tooManyRequests(5 * 60, t("apiAdmin.common.tooManyRequestsShortly"));
  }
  return withAdvisoryLock(
    TRASH_SYNC_LOCK_ID,
    // The lock's signal stops the apply between specs (guardrail 41).
    async (signal: AbortSignal) => {
      try {
        const items = await resolveStarterPack();
        // Only the curated STARTER_PACK entries (recommended:true). resolveStarterPack
        // also returns every non-curated profile/naming/size spec (for the GET
        // picker); filtering on `i.spec` alone would push the ENTIRE TRaSH catalog
        // to Radarr/Sonarr and overwrite the operator's existing custom profiles.
        const curated = items.filter((i) => i.item.recommended);
        // A curated spec the admin paused on the default instance (or that was
        // withdrawn upstream, which disables its application) is left alone:
        // pushing it would overwrite the arr and recordSuccess would erase its
        // lastError — the same rule the nightly sync follows.
        const paused = curated.filter((i) => i.spec && i.application?.enabled === false).map((i) => i.item.label);
        const specIds = curated.flatMap((i) => (i.spec && i.application?.enabled !== false ? [i.spec.id] : []));
        const missing = curated.filter((i) => !i.spec).map((i) => i.item.label);

        const startTime = Date.now();
        const results = specIds.length > 0 ? await applySpecs(specIds, "hd", { signal }) : [];
        const durationMs = Date.now() - startTime;

        const recreated = results.filter((r) => r.recreated).length;
        await logAudit({
          userId: session.user.id,
          userName: session.user.name ?? session.user.email,
          ...auditContext(req, session),
          action: "SETTINGS_CHANGE",
          target: "trash:starter-pack",
          details: {
            applied: results.length,
            failures: results.filter((r) => !r.ok).length,
            ...(recreated > 0 ? { recreated } : {}),
            missing,
            ...(paused.length > 0 ? { paused } : {}),
            durationMs,
          },
        });

        return NextResponse.json({
          ok: results.every((r) => r.ok) && missing.length === 0,
          results,
          missing,
          // Left out because their application is paused; not a failure.
          paused,
          durationMs,
        });
      } catch (err) {
        const schemaDiagnostic = describeSchemaError(err);
        if (schemaDiagnostic) {
          const message = err instanceof Error ? err.message : String(err);
          return NextResponse.json({ ok: false, error: message, schemaDiagnostic }, { status: 409 });
        }
        console.error("[trash] starter pack apply failed:", err);
        return NextResponse.json({ ok: false, error: t("apiAdmin.trash.internalError") }, { status: 500 });
      }
    },
    () => lockBusyResponse(t("apiAdmin.trash.alreadyRunning")),
  );
});
