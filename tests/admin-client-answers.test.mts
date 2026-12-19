// Admin client wiring the unit loader can't render, pinned structurally (like
// tests/client-action-locks.test.mts):
//
//   - The issue Fix-match dialog's "add the wrong title as a request" reads the
//     request route's answer through the shared `submitMediaRequest`: a 200
//     `{ alreadyAvailable: true }` creates nothing and is not "added".
//   - Cache Management's TMDB Refetch runs the library warm as a background job
//     (guardrail 37a) and reads "no answer" as possibly still running.
//   - The webhook secret form keeps a secret generated while a save was in flight.
//   - The Radarr/Sonarr instance editors lock while a Refresh is loading.
//   - The Radarr/Sonarr Library Import shows the named instances that failed
//     (guardrail 36), not a clean success.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const between = (src: string, from: string, to: string) => {
  const a = src.indexOf(from);
  assert.ok(a >= 0, `missing ${from}`);
  const b = src.indexOf(to, a + from.length);
  assert.ok(b > a, `missing ${to} after ${from}`);
  return src.slice(a, b);
};
const LOCALES = ["en", "de", "es", "fr", "it", "pt", "zh"] as const;
const catalog = (locale: string, area: string) =>
  JSON.parse(read(`src/lib/i18n/messages/${locale}/${area}.json`)) as Record<string, string>;

test("fix-match: adding the wrong title as a request reads alreadyAvailable as its own state", () => {
  const src = read("src/components/admin/issue-fix-match-button.tsx");
  const fn = between(src, "async function addWrongItemAsRequest()", "\n  }\n");
  assert.match(fn, /await submitMediaRequest\(/);
  assert.doesNotMatch(src, /postMediaRequest/);
  assert.match(fn, /outcome === "created" \? "done"/);
  assert.match(fn, /outcome === "duplicate" \? "conflict"/);
  assert.match(fn, /outcome === "alreadyAvailable" \? "available"/);

  const parts = read("src/components/admin/issue-fix-match-parts.tsx");
  assert.match(parts, /export type AddWrongState = [^;]*"available"/);
  assert.match(parts, /state === "available" && \([\s\S]*?t\("adminQueue\.fixMatch\.alreadyInLibrary"\)/);
  for (const l of LOCALES) assert.ok(catalog(l, "adminQueue")["adminQueue.fixMatch.alreadyInLibrary"], l);
});

test("cache panel: every source's refetch is a polled background job; no answer is not a failure", () => {
  const src = read("src/components/settings/forms/cache-management-panel.tsx");
  const tmdb = between(src, 'id: "tmdb"', "},");
  assert.match(tmdb, /warmUrl: "\/api\/admin\/library-warm",\s*background: true,/);
  // The ratings warms walk every cached title too, past a proxy's hold: their
  // routes take `async` (guardrail 37a), and MDBList keeps its force flag.
  assert.match(between(src, 'id: "mdblist"', "\n  },"), /warmUrl: "\/api\/admin\/mdblist-warm",\s*warmBody: \{ force: true \},\s*background: true,/);
  assert.match(between(src, 'id: "omdb"', "\n  },"), /warmUrl: "\/api\/admin\/omdb-warm",\s*background: true,/);
  for (const route of ["mdblist-warm", "omdb-warm"]) {
    const r = read(`src/app/api/admin/${route}/route.ts`);
    assert.match(r, /export const GET = withAdmin\(async \(req, _ctx, session\) =>\s*libraryJobResponse\(/);
    assert.match(r, /if \(wantsBackgroundRun\(body\)\) return startLibraryJob\(session\.user\.id, /);
  }

  const fn = between(src, "async function warmSource(", "\n}\n");
  assert.match(fn, /if \(source\.background\) \{[\s\S]*runReplaceFileJob\(fetch, withBasePath\(source\.warmUrl\)/);
  assert.match(fn, /isAlive,/);
  assert.match(fn, /if \(isNoAnswer\(answer\)\) return \{ ok: "pending" \};/);
  // Each caller shows "pending" as its own warning line.
  assert.match(src, /outcome\.ok === "pending"\) setMsg\(\{ kind: "warn", text: t\("settings\.form\.cache\.noAnswer"\) \}\)/);
  assert.match(src, /warmed\.ok === "pending"\) out\.push\(\{ text: `\$\{source\.label\}: \$\{t\("settings\.form\.cache\.noAnswerLower"\)\}`/);
  for (const l of LOCALES) {
    const c = catalog(l, "settingsForms");
    assert.ok(c["settings.form.cache.noAnswer"] && c["settings.form.cache.noAnswerLower"], l);
  }
});

test("ratings warm button: both warms are polled background jobs; no answer is not a failure", () => {
  const src = read("src/components/settings/forms/ratings-warm-button.tsx");
  const fn = between(src, "async function runWarm(", "\n  }\n");
  assert.match(fn, /runReplaceFileJob\(fetch, withBasePath\(url\), body,/);
  assert.match(fn, /isAlive: \(\) => !signal\.aborted,/);
  assert.match(fn, /job\("\/api\/admin\/omdb-warm", \{\}\), job\("\/api\/admin\/mdblist-warm", \{ force \}\)/);
  assert.doesNotMatch(src, /fetchJson\(/, "no synchronous warm call left");
  const line = between(src, "function sourceLine(", "\n  }\n");
  assert.match(line, /if \(isNoAnswer\(answer\)\) return \{ text: t\("settings\.form\.cache\.noAnswer"\), kind: "pending" \};/);
});

test("webhook secret: a save clears the field only when it still holds the saved value", () => {
  const src = read("src/components/settings/forms/webhook-secret-form.tsx");
  const fn = between(src, "async function patchSecret(", "\n  }\n");
  assert.match(fn, /setSecret\(\(s\) => \(s === value \? "" : s\)\);/);
  assert.doesNotMatch(fn, /setSecret\(""\)/);
});

test("arr instances: a Refresh runs under useAsyncAction and locks the editors", () => {
  const src = read("src/components/settings/arr-instances-manager.tsx");
  assert.match(src, /const refreshing = action\.busy\("load"\);/);
  assert.match(src, /const locked = saving \|\| refreshing;/);
  const load = between(src, "const load = useCallback(async () => {", "}, [service");
  assert.match(load, /await action\.run\("load", \(signal\) => fetchJson\(withBasePath\("\/api\/admin\/arr-instances"\), \{ signal \}\)\);/);
  assert.match(load, /if \(res === undefined\) return;/);
  assert.match(src, /<fieldset disabled=\{locked\}/);
  assert.match(src, /onClick=\{addInstance\} disabled=\{locked\}/);
  assert.match(src, /onClick=\{save\} disabled=\{locked \|\| loadFailed\}/);
  assert.doesNotMatch(src, /disabled=\{saving\}/);
});

test("arr import: failed named instances are read and shown as a warning", () => {
  const src = read("src/components/settings/forms/arr-form.tsx");
  assert.match(src, /failedInstances: v\.optional\(v\.array\(v\.string\(\)\)\),/);
  const fn = between(src, "async function handleImport()", "\n  }\n");
  assert.match(fn, /const read = check\(ImportAnswer, res\.data\);/);
  assert.match(fn, /setFailedInstances\(read\.ok \? read\.value\.failedInstances \?\? \[\] : \[\]\);/);
  assert.match(src, /importStatus === "ok" && failedInstances\.length > 0 && \([\s\S]*?t\("settings\.form\.arr\.importInstancesFailed", \{ service: label, list: failedInstances\.join\(", "\) \}\)/);
  // The field name is the route's own.
  assert.match(read("src/lib/arr-sync-route.ts"), /\{ wanted, available, failedInstances: failedSlugs \}/);
  for (const l of LOCALES) assert.ok(catalog(l, "settingsForms")["settings.form.arr.importInstancesFailed"], l);
});
