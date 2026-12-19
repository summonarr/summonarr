import "server-only";
import { redirect } from "next/navigation";
import { authActive } from "@/lib/auth";
import type { SummonarrSession } from "@/lib/api-auth";
import { prisma } from "@/lib/prisma";
import { hasPermission, Permission } from "@/lib/permissions";
import { forgetWarnOnChange, warnOnChange } from "@/lib/log-dedup";
import { sanitizeForLog } from "@/lib/sanitize";

// Where a non-admin is sent while maintenance mode is on. Outside the (app)
// group, so the wall renders without the app's chrome and its own page never
// loops back through this check.
export const MAINTENANCE_PATH = "/maintenance";

export interface PageMaintenanceState { enabled: boolean; message: string }

const MAINTENANCE_READ_WARN_KEY = "app-session:maintenance";

// The maintenance flag as a PAGE render reads it. Read per call (a toggle takes
// effect on the next navigation) and fails OPEN, exactly like (app)/layout.tsx's
// read: a DB hiccup must not put every page behind the maintenance wall. The
// API's maintenanceGuard (maintenance.ts) is the one that fails closed, because
// it guards writes.
export async function readPageMaintenance(): Promise<PageMaintenanceState> {
  try {
    const rows = await prisma.setting.findMany({
      where: { key: { in: ["maintenanceEnabled", "maintenanceMessage"] } },
      select: { key: true, value: true },
    });
    forgetWarnOnChange(MAINTENANCE_READ_WARN_KEY);
    const cfg = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    return { enabled: cfg.maintenanceEnabled === "true", message: cfg.maintenanceMessage ?? "" };
  } catch (err) {
    const detail = sanitizeForLog(err instanceof Error ? err.message : err);
    warnOnChange(MAINTENANCE_READ_WARN_KEY, detail, `[app-session] maintenance read failed, rendering the page: ${detail}`);
    return { enabled: false, message: "" };
  }
}

// The maintenance wall for a page render. (app)/layout.tsx shows the wall on a
// full load, but Next skips a layout on client navigation (layout.md: "Layouts
// do not rerender on navigation"), so a non-admin with the app already open kept
// browsing every page while maintenance was on. Each page therefore re-decides
// it: admins bypass (as in the layout), everyone else is redirected to
// MAINTENANCE_PATH. Pages that read the session with authActive() themselves and
// that a non-admin can reach (/profile, the delegate admin pages) call this
// directly. redirect() throws NEXT_REDIRECT — keep the call outside any
// try/catch (guardrail 29).
export async function enforceMaintenance(session: SummonarrSession): Promise<void> {
  if (hasPermission(session.user.permissions, Permission.ADMIN)) return;
  if ((await readPageMaintenance()).enabled) redirect(MAINTENANCE_PATH);
}

// DB-checked login gate for every (app) server-component PAGE.
//
// Why this exists AT THE PAGE LEVEL and not only in (app)/layout.tsx:
// Next.js skips a layout's render when the client supplies a Next-Router-State-Tree
// whose segment matches that level (the soft-navigation optimization — see
// node_modules/next/dist/server/app-render/walk-tree-with-flight-router-state.js:
// when `renderComponentsOnThisLevel` is false the level's createComponentTree is
// NOT called, only CSS/JS tags are collected and it recurses into children). The
// flight tree is client-supplied and only schema-validated (no signature), and
// proxy.ts's matcher separately skips any request carrying `purpose: prefetch`.
// Composing the two, an UNAUTHENTICATED request —
//   GET /votes  -H 'RSC: 1' -H 'purpose: prefetch'
//               -H 'Next-Router-State-Tree: ["",{"children":["(app)",{"children":["requests",…]}]}]'
// skips the proxy AND makes Next match "" and "(app)" (so the layout's authActive()
// gate never runs) while the target page's segment mismatches, forcing a full render
// of THAT page. Because the exploit can only skip the layout by matching down to the
// (app) segment and mismatching at the page, the page's own createComponentTree is
// always invoked — so a gate placed here always executes in exactly the scenario
// where the layout's gate was skipped. This is the guardrail-29 "verify close to the
// data, not the proxy/parent-layout alone" rule applied to the whole (app) subtree.
//
// authActive() is DB-checked (honors AuthSession revocation, sessionsRevokedAt /
// passwordChangedAt cutoffs, role demotion, and the transport binding), and is
// cheap on the hot path: a normal navigation already ran the layout's authActive(),
// so the dbCheckedAt fast-path in verifyAndRefreshSession skips the DB round-trip
// here. Returns the session for personalization reuse so callers need no second read.
//
// It also applies maintenance mode (enforceMaintenance above), for the same
// reason: the layout's wall is skipped on client navigation.
//
// NOTE: the returned redirect() throws NEXT_REDIRECT — never wrap the call in a
// try/catch that swallows it. Only a MISSING session redirects: a session check
// that failed (the DB read threw) propagates to the error boundary, so a
// signed-in user on a DB hiccup is never sent to /login.
export async function requireAppSession(): Promise<SummonarrSession> {
  const session = await authActive();
  if (!session) redirect("/login");
  await enforceMaintenance(session);
  return session;
}
