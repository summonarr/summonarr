// On-behalf request status line — the bulk pipeline answers 2xx with `created: 0`
// for outcomes that are NEITHER "already requested" NOR "already available":
// `no-permission` (target user lacks the instance grant), `rating-blocked`,
// `blacklisted` and `error`. request-button.tsx used to read only `created`
// and told the requester "Already requested or available for that user" for
// every one of them. It now maps `results[0].result` through ON_BEHALF_MESSAGES.
//
// request-button.tsx is a "use client" JSX module Node cannot import, so the
// two pure declarations are lifted out of the file with the TypeScript
// compiler (the classic TS 6 in the tree, same as client-render-purity),
// transpiled and imported from a data: URL — the REAL helper is executed, not
// a copy of it. The `ItemResult` union is lifted from the bulk pipeline
// (src/lib/request-bulk.ts) the same way so the map can never silently fall
// behind a new outcome.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const COMPONENT = resolve(ROOT, "src/components/media/request-button.tsx");
// The bulk route's per-item verdicts live in its pipeline module.
const BULK_ROUTE = resolve(ROOT, "src/lib/request-bulk.ts");

const componentSource = readFileSync(COMPONENT, "utf8");
const componentSf = ts.createSourceFile(COMPONENT, componentSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

function topLevelText(sf: ts.SourceFile, predicate: (node: ts.Statement) => boolean): string {
  const stmt = sf.statements.find(predicate);
  assert.ok(stmt, "declaration not found in request-button.tsx");
  return stmt.getText(sf);
}

const mapText = topLevelText(
  componentSf,
  (s) =>
    ts.isVariableStatement(s) &&
    s.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === "ON_BEHALF_MESSAGES"),
);
const fnText = topLevelText(
  componentSf,
  (s) => ts.isFunctionDeclaration(s) && s.name?.text === "onBehalfMessage",
);

const js = ts.transpileModule(`${mapText}\n${fnText}\n`, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const mod = (await import(`data:text/javascript;base64,${Buffer.from(js).toString("base64")}`)) as {
  ON_BEHALF_MESSAGES: Record<string, string>;
  onBehalfMessage: (result: string | undefined, created: number | undefined) => string;
};
const { ON_BEHALF_MESSAGES, onBehalfMessage } = mod;

// The map's values are i18n keys (src/lib/i18n/messages/en/request.json);
// the component translates them at render.
const COLLAPSED = "request.onBehalf.collapsed";
const CREATED = "request.onBehalf.created";

function bulkItemResultMembers(): string[] {
  const src = readFileSync(BULK_ROUTE, "utf8");
  const sf = ts.createSourceFile(BULK_ROUTE, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const alias = sf.statements.find(
    (s): s is ts.TypeAliasDeclaration => ts.isTypeAliasDeclaration(s) && s.name.text === "ItemResult",
  );
  assert.ok(alias, "ItemResult union not found in bulk route");
  assert.ok(ts.isUnionTypeNode(alias.type));
  return alias.type.types.map((t) => {
    assert.ok(ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal));
    return t.literal.text;
  });
}

test("every bulk ItemResult outcome has its own on-behalf message", () => {
  const members = bulkItemResultMembers();
  assert.ok(members.length >= 9, `expected the full union, got ${members.join(",")}`);
  for (const m of members) {
    assert.ok(Object.hasOwn(ON_BEHALF_MESSAGES, m), `ON_BEHALF_MESSAGES lacks "${m}"`);
    assert.notEqual(ON_BEHALF_MESSAGES[m], COLLAPSED, `"${m}" still collapses into the generic line`);
  }
  // The map has no stray keys the route can never produce.
  for (const k of Object.keys(ON_BEHALF_MESSAGES)) {
    assert.ok(members.includes(k), `ON_BEHALF_MESSAGES has unknown outcome "${k}"`);
  }
});

test("every on-behalf message key exists in the English catalog", () => {
  const catalog = JSON.parse(
    readFileSync(resolve(ROOT, "src/lib/i18n/messages/en/request.json"), "utf8"),
  ) as Record<string, string>;
  for (const key of [...Object.values(ON_BEHALF_MESSAGES), COLLAPSED]) {
    assert.ok(Object.hasOwn(catalog, key), `missing catalog key ${key}`);
  }
});

test("non-created outcomes are NOT reported as 'already requested or available'", () => {
  for (const r of ["no-permission", "rating-blocked", "blacklisted", "error", "skipped-declined"]) {
    const msg = onBehalfMessage(r, 0);
    assert.notEqual(msg, COLLAPSED, `${r} collapsed`);
    assert.notEqual(msg, ON_BEHALF_MESSAGES.created, `${r} read as a success`);
  }
  assert.equal(onBehalfMessage("no-permission", 0), ON_BEHALF_MESSAGES["no-permission"]);
  assert.equal(onBehalfMessage("rating-blocked", 0), ON_BEHALF_MESSAGES["rating-blocked"]);
  assert.equal(onBehalfMessage("error", 0), ON_BEHALF_MESSAGES.error);
});

test("created / auto-approved read as success; already-* keep their own lines", () => {
  assert.equal(onBehalfMessage("created", 1), CREATED);
  assert.equal(onBehalfMessage("auto-approved", 1), "request.onBehalf.autoApproved");
  assert.equal(onBehalfMessage("already-requested", 0), ON_BEHALF_MESSAGES["already-requested"]);
  assert.equal(onBehalfMessage("already-available", 0), ON_BEHALF_MESSAGES["already-available"]);
});

test("older server without `results` falls back to the created-based line", () => {
  assert.equal(onBehalfMessage(undefined, 1), CREATED);
  assert.equal(onBehalfMessage(undefined, 0), COLLAPSED);
  assert.equal(onBehalfMessage(undefined, undefined), COLLAPSED);
  // An outcome this build does not know (a newer server) also falls back
  // rather than reading a prototype key or throwing.
  assert.equal(onBehalfMessage("constructor", 0), COLLAPSED);
  assert.equal(onBehalfMessage("some-future-outcome", 1), CREATED);
});

// A function declared anywhere in the module (a hook or a subcomponent).
function declText(name: string): string {
  let found: string | null = null;
  const visit = (node: ts.Node) => {
    if (found) return;
    if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) && node.name?.text === name) {
      found = node.getText(componentSf);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(componentSf);
  assert.ok(found, `${name} not found in request-button.tsx`);
  return found;
}

test("submitOnBehalf actually reads results[0].result off the bulk response", () => {
  const fn = declText("submitOnBehalf");
  assert.match(fn, /const result = data\.results\?\.\[0\]\?\.result;[\s\S]*onBehalfMessage\(result, data\.created\)/);
  assert.doesNotMatch(fn, /data\.created \? "Requested for user/);
});

test("a request filed for a user refreshes the page and clears the pick, so it isn't sent twice", () => {
  const fn = declText("submitOnBehalf");
  assert.match(fn, /\{ ifBusy: "skip" \}/, "a second click while the first is in flight sends nothing");
  const success = fn.slice(fn.indexOf("if (!failed) {"));
  assert.match(success, /setObUserId\(""\)/);
  assert.match(success, /router\.refresh\(\)/);
});

// ── the two pickers' loads ───────────────────────────────────────────────────
test("loadProfiles sends one live arr read at a time and records a failure", () => {
  // Request → Cancel → Request before the first answer used to fire a second
  // rate-limited Radarr/Sonarr read, and a failure was swallowed silently.
  const body = declText("loadProfiles");
  assert.match(body, /profilesState === "loading"\) return;/);
  assert.ok(body.indexOf('setProfilesState("loading")') < body.indexOf("fetchJson("), "marked in flight before the fetch");
  // A non-ok answer, or one without the list (the schema), is a failure, not an empty picker.
  assert.match(body, /if \(!res\.ok\) \{\s*setProfilesState\("error"\);/);
  assert.match(body, /schema: ProfilesAnswer/);
  assert.match(componentSource, /const ProfilesAnswer = v\.object\(\{\s*qualityProfiles: v\.array\(/);
  // The failure is shown where the picker would be, and a load in flight shows a waiting picker.
  assert.match(componentSource, /profilesState === "error"\) \{[\s\S]{0,300}request\.profilesLoadFailed/);
  assert.match(componentSource, /profilesState === "loading"\) \{[\s\S]{0,300}request\.loadingProfiles/);
});

test("openOnBehalf fetches the user list once — an EMPTY answer is kept, not refetched", () => {
  const body = declText("openOnBehalf");
  assert.match(body, /if \(obUsersState === "idle" \|\| obUsersState === "error"\) \{/);
  assert.doesNotMatch(body, /obUsers\.length === 0/, "an empty list must not trigger a refetch on every open");
  assert.match(body, /setObUsersState\("loaded"\)/);
  assert.match(componentSource, /obUsersState === "loaded" && obUsers\.length === 0 \? \([\s\S]{0,200}request\.noEligibleUsers/);
});

test("the note field stops at the route's own limit", () => {
  assert.match(componentSource, /\.slice\(0, REQUEST_NOTE_MAX\)/);
  assert.doesNotMatch(componentSource, /\.slice\(0, 500\)/);
});

test("the new picker hints exist in every locale", () => {
  for (const loc of ["en", "es", "fr", "de", "pt", "it", "zh"]) {
    const catalog = JSON.parse(readFileSync(resolve(ROOT, `src/lib/i18n/messages/${loc}/request.json`), "utf8")) as Record<string, string>;
    for (const key of ["request.profilesLoadFailed", "request.loadingProfiles", "request.noEligibleUsers", "request.collection.doneSkipped"]) {
      assert.ok(Object.hasOwn(catalog, key), `${loc}: ${key}`);
    }
  }
});

test("the on-behalf POST waits as long as an arr write, and running out of time reads as no answer yet", () => {
  // The bulk route pushes an auto-approval to Radarr/Sonarr before it answers;
  // a plain 30 s write gave up while that was still running.
  const fn = declText("submitOnBehalf");
  assert.match(fn, /fetchJson\(withBasePath\("\/api\/requests\/bulk"\), \{[\s\S]*timeoutMs: ARR_WRITE_TIMEOUT_MS,/);
  assert.match(fn, /res\.kind === "timeout"\s*\?\s*t\("request\.noAnswer"\)/);
  assert.doesNotMatch(fn, /res\.kind === "timeout" \? t\("request\.networkError"\)|\|\| res\.kind === "timeout"/);
});
