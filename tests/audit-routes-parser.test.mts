// Unit tests for the parsing/matching logic in scripts/audit-routes.mts — the
// CI gate (`npm run audit:routes`, blocking in ci.yml) that fails the build when
// an API route ships with no recognized auth guard.
//
// Why these exist: the gate had zero unit coverage, and a gate that fails OPEN
// is worse than no gate, because it reads as a passing check. Two fail-open
// paths are pinned here:
//   1. A file mixing one parsed handler with one method exported in a style the
//      parser cannot model. The existing zero-handler check never fires (the
//      count is 1, not 0), so that method shipped unaudited.
//   2. Guard detection is a substring test over a declaration region, so a token
//      merely named in a comment satisfied it — and because a region runs to the
//      next column-0 declaration, a comment documenting the NEXT handler is
//      attributed to the PREVIOUS one.
//
// Fixtures use handler forms that actually occur in this codebase's route
// files: direct wrapper calls, curried withPermission,
// bare functions with inline isCronAuthorized, local-helper indirection, and the
// two-statement shared alias in cron/trash-diagnostic. Brace re-exports do NOT
// occur today — they are the synthetic case the parser must still refuse to
// pass silently.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  findUnmodeledMethodExports,
  isAllowlisted,
  isStrictAdminPrefixed,
  parseTopLevelDecls,
  reachesToken,
  stripComments,
} from "../scripts/audit-routes.mts";

const SCRIPT = fileURLToPath(new URL("../scripts/audit-routes.mts", import.meta.url));

/**
 * Run the real CLI against a throwaway route tree.
 *
 * The unit tests below cover the helpers; this covers main(), which is where
 * they are composed. Without it, deleting the stripComments() or
 * findUnmodeledMethodExports() call from main() would reopen a fail-open hole
 * while every helper test stayed green.
 */
function auditFixture(routes: Record<string, string>): { status: number | null; output: string } {
  const root = mkdtempSync(join(tmpdir(), "summonarr-audit-routes-"));
  try {
    for (const [route, source] of Object.entries(routes)) {
      const dir = join(root, "src", "app", "api", route);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "route.ts"), source);
    }
    const res = spawnSync(process.execPath, [SCRIPT], { cwd: root, encoding: "utf8" });
    return { status: res.status, output: `${res.stdout ?? ""}${res.stderr ?? ""}` };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** Mirrors how main() indexes declarations before calling reachesToken. */
function index(src: string) {
  const decls = parseTopLevelDecls(stripComments(src));
  const byName = new Map<string, ReturnType<typeof parseTopLevelDecls>>();
  for (const d of decls) {
    const list = byName.get(d.name);
    if (list) list.push(d);
    else byName.set(d.name, [d]);
  }
  return { decls, byName };
}

function handler(src: string, name: string) {
  const { decls, byName } = index(src);
  const found = decls.find((d) => d.exported && d.name === name);
  assert.ok(found, `expected an exported ${name} declaration in the fixture`);
  return { decl: found, byName };
}

const ANY_AUTH = ["withAuth", "withAdmin", "withIssueAdmin", "requireAuth", "isCronAuthorized", "withPermission"];

// ── Fail-open 1: methods exported in an unmodeled style ─────────────────────

test("PIN: a method re-exported alongside a parsed handler is reported, not silently skipped", () => {
  // handlers.length is 1 here, never 0, so the zero-handler check cannot catch
  // it — POST would ship completely unaudited.
  const src = [
    'export const GET = withAdmin(async (req, ctx, session) => {',
    '  return NextResponse.json({});',
    '});',
    'export { POST } from "./post-impl";',
  ].join("\n");
  assert.deepEqual(findUnmodeledMethodExports(src), ["POST"]);
});

test("findUnmodeledMethodExports resolves the exported name in an `as` clause", () => {
  assert.deepEqual(findUnmodeledMethodExports('export { handler as POST } from "./impl";'), ["POST"]);
  // The LOCAL name is irrelevant — only what the module exports matters.
  assert.deepEqual(findUnmodeledMethodExports('export { GET as internalOnly };'), []);
});

test("findUnmodeledMethodExports flags a star re-export, whose methods are unknowable", () => {
  assert.deepEqual(findUnmodeledMethodExports('export * from "./impl";'), ["*"]);
});

test("findUnmodeledMethodExports reports nothing for the ordinary wrapper form", () => {
  const src = 'export const GET = withAuth(async (req, ctx, session) => {\n  return NextResponse.json({});\n});\n';
  assert.deepEqual(findUnmodeledMethodExports(src), []);
});

test("PIN: methods exported by destructuring beside a parsed handler are reported", () => {
  // Next accepts this form, and the declaration parser reads only an identifier
  // directly after `const` — so POST and DELETE were never examined while the
  // guarded GET kept the handler count above zero.
  const src = [
    "export const GET = withAuth(async () => NextResponse.json({}));",
    "export const { POST, DELETE } = handlers;",
  ].join("\n");
  assert.deepEqual(parseTopLevelDecls(src).filter((d) => d.exported).map((d) => d.name), ["GET"]);
  assert.deepEqual(findUnmodeledMethodExports(src), ["POST", "DELETE"]);
});

test("destructured method exports are found in every pattern shape", () => {
  assert.deepEqual(findUnmodeledMethodExports("export const [GET, POST] = pair;"), ["GET", "POST"]);
  assert.deepEqual(findUnmodeledMethodExports("export const { post: POST } = handlers;"), ["POST"]);
  assert.deepEqual(
    findUnmodeledMethodExports("export const {\n  PUT = fallback({ a: 1 }),\n  inner: { PATCH },\n} = handlers;"),
    ["PUT", "PATCH"],
  );
  assert.deepEqual(findUnmodeledMethodExports("export let { HEAD } = handlers;"), ["HEAD"]);
  // A pattern binding no method is somebody's ordinary config export.
  assert.deepEqual(findUnmodeledMethodExports("export const { dynamic, runtime } = segmentConfig;"), []);
});

test("PIN: a method declared after the first declarator of one export statement is reported", () => {
  const src = [
    "export const GET = withAuth(async (req, ctx, session) => {",
    "    return NextResponse.json({ a: [1, 2], b: f(3, 4) });",
    "  }),",
    "  POST = async () => NextResponse.json({});",
  ].join("\n");
  assert.deepEqual(parseTopLevelDecls(src).filter((d) => d.exported).map((d) => d.name), ["GET"]);
  assert.deepEqual(findUnmodeledMethodExports(src), ["POST"]);
  assert.deepEqual(
    findUnmodeledMethodExports("export const dynamic = 'force-dynamic', { DELETE } = handlers, PUT: Handler = bare;"),
    ["DELETE", "PUT"],
  );
});

test("commas and method names inside an initializer are not read as declarators", () => {
  const src = [
    "export const POST = withAuth(async (req, ctx, session) => {",
    '  const a = 1, GET = 2;',
    '  await send(url, { method: "PUT", body: "x, DELETE = 1; y" }, PATCH);',
    "  return NextResponse.json([a, GET]);",
    "});",
    "export const maxDuration = 60;",
    "const helper = (x: number, HEAD = 1) => x;",
  ].join("\n");
  assert.deepEqual(findUnmodeledMethodExports(src), []);
});

test("PIN: a regex literal in the first initializer does not hide a later declarator", () => {
  // A bracket or a quote inside a regex is not code. Counted as one, it leaves
  // the depth off (or opens a phantom string), the comma that starts the next
  // declarator is never seen at depth 0, and POST passes on GET's guard.
  const withBody = (expr: string) =>
    `export const GET = withAuth(async (req) => NextResponse.json({ a: ${expr} })),\n  POST = async () => NextResponse.json({});\n`;
  for (const expr of [
    String.raw`x.replace(/\(/g, "")`,
    String.raw`x.split(/\)/)`,
    `x.replace(/"/g, "")`,
    `s.replace(/'/g, '')`,
    "x.replace(/[(/]/g, '')",
    "x.match(/`/) ? 1 : 2",
    String.raw`(() => { return /\{/.test(x); })()`,
  ]) {
    const src = stripComments(withBody(expr));
    assert.deepEqual(findUnmodeledMethodExports(src), ["POST"], expr);
    assert.deepEqual(findUnmodeledMethodExports(withBody(expr)), ["POST"], `${expr} (raw)`);
  }
  // A regex inside a destructuring default, before the method it would hide.
  assert.deepEqual(
    findUnmodeledMethodExports(String.raw`export const { a = /\}/.test(x), POST } = handlers;`),
    ["POST"],
  );
});

test("a division or a regex holding a comma is not read as a declarator boundary", () => {
  const src = [
    "export const GET = withAuth(async (req) => {",
    "  const half = total / 2, POST = count / 3;",
    "  return NextResponse.json({ a: x.split(/, PUT = /), half, POST });",
    "});",
    "export const ratio = width / height;",
    "export const sep = /, DELETE = /;",
  ].join("\n");
  assert.deepEqual(findUnmodeledMethodExports(src), []);
});

test("PIN (end to end): a destructured or comma-declared method fails the audit beside a guarded handler", () => {
  const destructured = auditFixture({
    things: [
      "export const GET = withAuth(async () => NextResponse.json({}));",
      "export const { POST, DELETE } = handlers;",
    ].join("\n"),
  });
  assert.equal(destructured.status, 1, destructured.output);
  assert.match(destructured.output, /cannot audit: POST, DELETE/);

  const comma = auditFixture({
    things: "export const GET = withAuth(async () => NextResponse.json({})),\n  POST = async () => NextResponse.json({});\n",
  });
  assert.equal(comma.status, 1, comma.output);
  assert.match(comma.output, /cannot audit: POST/);
});

test("a commented-out re-export inside a block comment is not flagged", () => {
  // A `//` line could never match the ^export anchor anyway; a block comment
  // leaves the inner line starting at column 0, so only stripping saves it from
  // being read as a live re-export and failing the route spuriously.
  const src = ['/*', 'export { POST } from "./old-impl";', '*/', "export const GET = withAuth(async () => {});"].join("\n");
  assert.deepEqual(findUnmodeledMethodExports(src), ["POST"], "raw source looks like a live re-export");
  assert.deepEqual(findUnmodeledMethodExports(stripComments(src)), [], "stripping resolves it");
});

// ── Regex literals: the scanner must not mistake one for a string ───────────

test("PIN: a regex literal containing a quote does not swallow the comment after it", () => {
  // Without regex-literal tracking the `'` opens a phantom string that runs to
  // the next quote in the file, so the comment below survives and its prose
  // mention of a guard token reads as a guard.
  const src = [
    "export async function POST(req: NextRequest) {",
    "  const re = /['\"]/g;",
    "  // TODO: wrap this in withAdmin before shipping",
    "  return handle(req, re);",
    "}",
  ].join("\n");
  const stripped = stripComments(src);
  assert.doesNotMatch(stripped, /TODO/, "comment must be stripped");
  assert.match(stripped, /const re = /, "the regex line itself must survive");
  const { decl, byName } = handler(src, "POST");
  assert.equal(reachesToken(decl, ANY_AUTH, byName), false);
});

test("PIN: a comment on the SAME line as a quote-bearing regex is still stripped", () => {
  // Isolates the regex-literal branch. An unterminated quote bails at the
  // newline, so a desync only ever damages its own line — which is exactly the
  // line this comment is on.
  const src = "const re = /['\"]/g; // wrap in withAdmin(req)\n";
  assert.doesNotMatch(stripComments(src), /wrap in withAdmin/);
});

test("a regex literal is distinguished from division", () => {
  assert.match(stripComments("const half = total / count; // note"), /total \/ count;/);
  assert.doesNotMatch(stripComments("const half = total / count; // note"), /note/);
  // A `/` inside a character class does not close the literal.
  assert.match(stripComments('const re = /[/]/g; // note'), /\[\/\]/);
});

test("an escaped quote in a string does not desynchronise the scanner", () => {
  const src = 'const msg = "she said \\"hi\\""; // note\nconst withAdmin = 1;\n';
  const out = stripComments(src);
  assert.doesNotMatch(out, /note/);
  assert.match(out, /const withAdmin = 1;/);
});

// ── Fail-open 2: guard tokens named in comments ─────────────────────────────

test("PIN: a guard named only in a comment does not satisfy the audit", () => {
  const src = [
    'export async function POST(req: NextRequest) {',
    '  // TODO: wrap this in withAdmin before shipping',
    '  return NextResponse.json({ ok: true });',
    '}',
  ].join("\n");
  const { decl, byName } = handler(src, "POST");
  assert.equal(reachesToken(decl, ANY_AUTH, byName), false);
});

test("PIN: a comment documenting the next handler does not arm the handler declared above it", () => {
  // A region runs to the next column-0 declaration, so this comment lands
  // inside GET's region even though it describes POST.
  const src = [
    'export async function GET(req: NextRequest) {',
    '  return NextResponse.json({});',
    '}',
    '',
    '// Guarded by withAdmin at the layer above.',
    'export async function POST(req: NextRequest) {',
    '  return NextResponse.json({});',
    '}',
  ].join("\n");
  const { decl: get, byName } = handler(src, "GET");
  assert.equal(reachesToken(get, ANY_AUTH, byName), false);
  const { decl: post } = handler(src, "POST");
  assert.equal(reachesToken(post, ANY_AUTH, byName), false);
});

test("stripComments preserves `//` inside string literals", () => {
  const src = 'const url = "https://example.com/x"; // trailing note\nconst withAdmin = 1;\n';
  const out = stripComments(src);
  // Exact comparison: the string literal (with its `//`) survives, the real
  // trailing comment is gone, and line breaks are kept.
  assert.equal(out, 'const url = "https://example.com/x"; \nconst withAdmin = 1;\n');
});

test("stripComments keeps line structure so column-0 anchoring still works", () => {
  const src = '/*\n * banner\n */\nexport const GET = withAuth(async () => {});\n';
  const decls = parseTopLevelDecls(stripComments(src));
  assert.equal(decls.length, 1);
  assert.equal(decls[0].name, "GET");
  assert.equal(decls[0].exported, true);
});

// ── Recognized handler forms (all observed in this codebase) ────────────────

test("parseTopLevelDecls recognizes the wrapper, bare-function and non-async export forms", () => {
  const src = [
    'export const GET = withAuth(async (req, ctx, session) => {',
    '  return NextResponse.json({});',
    '});',
    'export async function POST(request: NextRequest) {',
    '  return NextResponse.json({});',
    '}',
    'export function DELETE() {',
    '  return NextResponse.json({});',
    '}',
  ].join("\n");
  const names = parseTopLevelDecls(src)
    .filter((d) => d.exported)
    .map((d) => d.name);
  assert.deepEqual(names, ["GET", "POST", "DELETE"]);
});

test("a curried withPermission wrapper is recognized as guarded", () => {
  const src = [
    'export const POST = withPermission(Permission.MANAGE_USERS)(async (req, ctx, session) => {',
    '  return NextResponse.json({});',
    '});',
  ].join("\n");
  const { decl, byName } = handler(src, "POST");
  assert.equal(reachesToken(decl, [...ANY_AUTH], byName), true);
});

test("a guard reached through a local helper is recognized", () => {
  const src = [
    'async function getAuthContext(request: NextRequest) {',
    '  if (!(await isCronAuthorized(request))) return null;',
    '  return { trigger: "cron" };',
    '}',
    'export async function POST(request: NextRequest) {',
    '  const ctx = await getAuthContext(request);',
    '  if (!ctx) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });',
    '  return NextResponse.json({});',
    '}',
  ].join("\n");
  const { decl, byName } = handler(src, "POST");
  assert.equal(reachesToken(decl, ["isCronAuthorized"], byName), true);
});

test("the two-statement shared alias form resolves to the aliased handler's guard", () => {
  // The real shape in cron/trash-diagnostic: `export const GET = handle;`
  const src = [
    'async function handle(request: NextRequest) {',
    '  if (!(await isCronAuthorized(request))) return NextResponse.json({}, { status: 401 });',
    '  return NextResponse.json({});',
    '}',
    'export const GET = handle;',
    'export const POST = handle;',
  ].join("\n");
  for (const method of ["GET", "POST"]) {
    const { decl, byName } = handler(src, method);
    assert.equal(reachesToken(decl, ["isCronAuthorized"], byName), true, `${method} should reach the guard`);
  }
});

test("the real CLI accepts a cron route built on defineCronRoute or withCronActor, and only on cron/sync", () => {
  // Every /api/cron/* route is `export const POST = defineCronRoute({ … })` (or
  // a withCronActor alias, cron/trash-diagnostic). The wrapper calls
  // getCronActor itself (tests/cron-route.test.mts pins that), so the audit
  // accepts it by name, like withAdmin.
  const defined = [
    'export const POST = defineCronRoute({',
    '  target: "x",',
    "  lockId: X_LOCK_ID,",
    "  async run() { return { body: {} }; },",
    "});",
  ].join("\n");
  const aliased = [
    "const handle = withCronActor(async () => NextResponse.json({}));",
    "export const GET = handle;",
    "export const POST = handle;",
  ].join("\n");
  const ok = auditFixture({ "cron/defined": defined, "cron/aliased": aliased, "sync/defined": defined });
  assert.equal(ok.status, 0, ok.output);

  const bare = auditFixture({ "cron/bare": "export async function POST() {\n  return NextResponse.json({});\n}\n" });
  assert.equal(bare.status, 1, bare.output);
  assert.match(bare.output, /cron\/sync handler missing/);

  // Not an admin guard: an /api/admin route wrapped in it fails.
  const admin = auditFixture({ "admin/thing": defined });
  assert.equal(admin.status, 1, admin.output);
  assert.match(admin.output, /admin handler missing an ADMIN-capable guard/);
});

test("PIN: an unguarded handler cannot borrow a sibling HTTP method's guard", () => {
  const src = [
    'export const GET = withAdmin(async (req, ctx, session) => {',
    '  return NextResponse.json({});',
    '});',
    'export async function POST(request: NextRequest) {',
    '  return GET(request);',
    '}',
  ].join("\n");
  const { decl, byName } = handler(src, "POST");
  assert.equal(reachesToken(decl, ANY_AUTH, byName), false);
});

// ── End to end: the CLI itself, not just its helpers ───────────────────────

test("a properly guarded route passes the real CLI", () => {
  // Positive control. Without it, the failure assertions below would also pass
  // if the script simply crashed for an unrelated reason.
  const { status, output } = auditFixture({
    widgets: "export const GET = withAuth(async (req, ctx, session) => {\n  return NextResponse.json({});\n});\n",
  });
  assert.equal(status, 0, output);
  assert.match(output, /carries an auth guard/);
});

test("PIN: the real CLI fails a route whose extra method is exported in an unmodeled style", () => {
  const { status, output } = auditFixture({
    widgets: [
      "export const GET = withAdmin(async (req, ctx, session) => {",
      "  return NextResponse.json({});",
      "});",
      'export { POST } from "./post-impl";',
    ].join("\n"),
  });
  assert.equal(status, 1, output);
  assert.match(output, /cannot audit/);
  assert.match(output, /POST/);
});

test("PIN: the real CLI fails a handler whose only guard is a comment", () => {
  const { status, output } = auditFixture({
    "admin/gadgets": [
      "export async function POST(request: NextRequest) {",
      "  // TODO: wrap this in withAdmin before shipping",
      "  return NextResponse.json({ ok: true });",
      "}",
    ].join("\n"),
  });
  assert.equal(status, 1, output);
  assert.match(output, /missing an ADMIN-capable guard/);
});

test("PIN: the real CLI strips a comment that spells out a guard CALL", () => {
  // Isolates comment stripping in main(). Call-shape matching alone cannot save
  // this one — the comment contains `withAdmin(`, so only removing the comment
  // keeps the handler failing.
  const { status, output } = auditFixture({
    "admin/gadgets": [
      "export async function POST(request: NextRequest) {",
      "  // was: withAdmin(async (req, ctx, session) => handle(req))",
      "  return NextResponse.json({ ok: true });",
      "}",
    ].join("\n"),
  });
  assert.equal(status, 1, output);
  assert.match(output, /missing an ADMIN-capable guard/);
});

test("PIN: the real CLI does not accept a guard named inside a string literal", () => {
  // Isolates call-shape matching. Stripping keeps string contents by design, so
  // only requiring the call shape keeps this handler failing.
  const { status, output } = auditFixture({
    "admin/gadgets": [
      "export async function POST(request: NextRequest) {",
      '  const hint = "this endpoint needs withAdmin";',
      "  return NextResponse.json({ hint });",
      "}",
    ].join("\n"),
  });
  assert.equal(status, 1, output);
  assert.match(output, /missing an ADMIN-capable guard/);
});

test("PIN: the real CLI still distinguishes ADMIN guards from any-auth guards", () => {
  // An /api/admin route guarded only by withAuth must fail: the ADMIN-vs-any
  // distinction is the most consequential check in the script.
  const { status, output } = auditFixture({
    "admin/gadgets": "export const GET = withAuth(async (req, ctx, session) => {\n  return NextResponse.json({});\n});\n",
  });
  assert.equal(status, 1, output);
  assert.match(output, /missing an ADMIN-capable guard/);
});

// ── discord/ is audited; requireAuth is authentication only ───────────────

test("PIN: the real CLI fails an unguarded route under discord/", () => {
  // discord/ used to be allowlisted wholesale ("Discord-signed or requireAuth
  // per-route"), so a new route there shipped with no gate at all. Every
  // /api/discord/* route is a session route; only /api/interactions is
  // Discord-signed, and it keeps its own entry.
  const { status, output } = auditFixture({
    "discord/backdoor": [
      "export async function POST(request: NextRequest) {",
      "  return NextResponse.json({ ok: true });",
      "}",
    ].join("\n"),
  });
  assert.equal(status, 1, output);
  assert.match(output, /\/api\/discord\/backdoor/);
  assert.match(output, /no recognized auth guard/);
});

test("a session-guarded discord/ route passes, and interactions stays allowlisted", () => {
  // Positive control for the pin above, plus the one Discord-signed route.
  const { status, output } = auditFixture({
    "discord/status": "export const GET = withAuth(async (req, ctx, session) => {\n  return NextResponse.json({});\n});\n",
    interactions: "export async function POST(request: NextRequest) {\n  return NextResponse.json({});\n}\n",
  });
  assert.equal(status, 0, output);
  assert.equal(isAllowlisted("discord/generate-link"), false);
  assert.equal(isAllowlisted("interactions"), true);
});

test("PIN: the real CLI fails an admin route guarded only by requireAuth", () => {
  // requireAuth() with no role admits any signed-in user. Counting it as an
  // ADMIN guard let an /api/admin route guarded as any-authenticated-user pass.
  const { status, output } = auditFixture({
    "admin/gadgets": [
      "export async function GET(request: NextRequest) {",
      "  const gate = await requireAuth();",
      "  if (gate instanceof NextResponse) return gate;",
      "  return NextResponse.json({ ok: true });",
      "}",
    ].join("\n"),
  });
  assert.equal(status, 1, output);
  assert.match(output, /missing an ADMIN-capable guard/);
});

test("a requireAuth-only route outside /api/admin still passes (authentication is all it needs)", () => {
  const { status, output } = auditFixture({
    events: [
      "export async function GET(request: NextRequest) {",
      "  const gate = await requireAuth();",
      "  if (gate instanceof NextResponse) return gate;",
      "  return new Response('ok');",
      "}",
    ].join("\n"),
  });
  assert.equal(status, 0, output);
});

const THUMB = "admin/fix-match/thumb";

test("PIN: the hand-audited fix-match/thumb passes only with requireAuth AND its hasPermission check", () => {
  const guarded = auditFixture({
    [THUMB]: [
      "export async function GET(request: NextRequest) {",
      "  const gate = await requireAuth();",
      "  if (gate instanceof NextResponse) return gate;",
      "  if (!hasPermission(gate.user.permissions, Permission.MANAGE_ISSUES)) {",
      '    return new NextResponse("Forbidden", { status: 403 });',
      "  }",
      "  return new NextResponse(null);",
      "}",
    ].join("\n"),
  });
  assert.equal(guarded.status, 0, guarded.output);

  // The exception is for the pair, not for the route: dropping the capability
  // check leaves it guarded as any-authenticated-user, which must fail.
  const noCheck = auditFixture({
    [THUMB]: [
      "export async function GET(request: NextRequest) {",
      "  const gate = await requireAuth();",
      "  if (gate instanceof NextResponse) return gate;",
      "  return new NextResponse(null);",
      "}",
    ].join("\n"),
  });
  assert.equal(noCheck.status, 1, noCheck.output);
  assert.match(noCheck.output, /must call both requireAuth and hasPermission/);

  // A bit check over a session nothing DB-checked (auth() is JWT-only) fails too.
  const noAuth = auditFixture({
    [THUMB]: [
      "export async function GET(request: NextRequest) {",
      "  const session = await auth();",
      "  if (!session || !hasPermission(session.user.permissions, Permission.MANAGE_ISSUES)) {",
      '    return new NextResponse("Forbidden", { status: 403 });',
      "  }",
      "  return new NextResponse(null);",
      "}",
    ].join("\n"),
  });
  assert.equal(noAuth.status, 1, noAuth.output);
  assert.match(noAuth.output, /must call both requireAuth and hasPermission/);
});

// ── settings is a STRICT admin prefix: withAdmin, nothing weaker ────────────

// Every wrapper a settings route could plausibly reach for instead of withAdmin.
// Each admits someone withAdmin refuses (any user; the ADMIN BIT, which hasRole
// ignores; MANAGE_ISSUES delegates), and the proxy's settings backstop refuses
// every one of them — so each must fail the audit, or the two layers disagree.
const WEAKER_SETTINGS_GUARDS: Record<string, string> = {
  "withAuth (any signed-in user)":
    "export const GET = withAuth(async (req, ctx, session) => {\n  return NextResponse.json({});\n});\n",
  "withPermission(Permission.ADMIN) (the bit — withAdmin honours the role label only)":
    "export const GET = withPermission(Permission.ADMIN)(async (req, ctx, session) => {\n  return NextResponse.json({});\n});\n",
  "withIssueAdmin (MANAGE_ISSUES delegates)":
    "export const GET = withIssueAdmin(async (req, ctx, session) => {\n  return NextResponse.json({});\n});\n",
  "requireAuth plus an inline ADMIN-bit check": [
    "export async function GET(request: NextRequest) {",
    "  const session = await requireAuth();",
    "  if (session instanceof NextResponse) return session;",
    "  if (!hasPermission(session.user.permissions, Permission.ADMIN)) return new Response(null, { status: 403 });",
    "  return NextResponse.json({ ok: true });",
    "}",
  ].join("\n"),
};

test("PIN: the real CLI fails a /api/settings route guarded by anything weaker than withAdmin — on the bare route and in the subtree", () => {
  // The proxy 403s every non-ADMIN role on /api/settings and /api/settings/*
  // (tests/proxy.test.mts). A weaker wrapper would admit a caller the backstop
  // refuses if the proxy were ever bypassed; the two layers must agree.
  for (const [label, source] of Object.entries(WEAKER_SETTINGS_GUARDS)) {
    for (const route of ["settings", "settings/plex"]) {
      const { status, output } = auditFixture({ [route]: source });
      assert.equal(status, 1, `${label} on ${route} must fail:\n${output}`);
      assert.match(output, /must be withAdmin/, `${label} on ${route}`);
      assert.match(output, new RegExp(`/api/${route}`), `${label} on ${route}: the failing route is named`);
    }
  }
});

test("a withAdmin /api/settings route passes, and a MIXED file fails on the weaker method alone", () => {
  const admin = "export const GET = withAdmin(async (req, ctx, session) => {\n  return NextResponse.json({});\n});\n";
  const ok = auditFixture({
    settings: `${admin}export const PATCH = withAdmin(async (req, ctx, session) => {\n  return NextResponse.json({});\n});\n`,
    "settings/plex/libraries": admin,
  });
  assert.equal(ok.status, 0, ok.output);

  const mixed = auditFixture({
    settings: `${admin}export const PATCH = withAuth(async (req, ctx, session) => {\n  return NextResponse.json({});\n});\n`,
  });
  assert.equal(mixed.status, 1, mixed.output);
  assert.match(mixed.output, /PATCH: \/api\/settings handler must be withAdmin/);
  assert.doesNotMatch(mixed.output, /GET: \/api\/settings handler/, "the withAdmin method must not be blamed");
});

test("the strict-admin prefix covers the bare route and its subtree, stops at a path separator, and is never also public", () => {
  assert.equal(isStrictAdminPrefixed("settings"), true, "the bare /api/settings route (GET config, PATCH save) is the one that matters most");
  assert.equal(isStrictAdminPrefixed("settings/plex/libraries"), true);
  assert.equal(isStrictAdminPrefixed("settings-export/all"), false, "a sibling prefix is an ordinary session route");
  assert.equal(isStrictAdminPrefixed("admin/settings"), false, "/api/admin/* keeps its own, delegate-admitting rule");
  assert.equal(isStrictAdminPrefixed("profile/settings"), false);
  // A prefix that is both strict-admin and allowlisted would be SKIPPED by the
  // audit (the allowlist check runs first) — the strict rule would never fire.
  assert.equal(isAllowlisted("settings"), false);
});

// ── Allowlist boundary ──────────────────────────────────────────────────────

test("isAllowlisted stops at a path separator", () => {
  // `startsWith("health")` once also matched a sibling like health-internal/…,
  // silently exempting a brand new route from the gate.
  assert.equal(isAllowlisted("health"), true);
  assert.equal(isAllowlisted("health-internal/secrets"), false);
  assert.equal(isAllowlisted("setup/import"), true);
  // auth/ is no longer a public subtree: its pre-auth routes are exact entries.
  assert.equal(isAllowlisted("auth/sign-in/credentials"), false);
  assert.equal(isAllowlisted("authorization/admin"), false);
});
