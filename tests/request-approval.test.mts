// MediaRequest.approvedAt — the record that a request was APPROVED, which the
// request watch grade uses to skip everything else (guardrail 34a).
//
// A request's status can't answer "did anyone approve this?" after the fact: a
// library sync marks a PENDING request AVAILABLE when its title arrives on Plex
// or Jellyfin, and nobody approved that one. So approval is recorded where a
// decision is made, and nowhere else. The grade then treats approval as per
// TITLE on an instance (tests/watch-grade-data.test.mts pins that half). The pins
// here:
//
//   1. ONLY DECISIONS WRITE IT. Only the /api/requests routes, Discord
//      interactions, the decision state machine they claim through
//      (request-transition.ts) and the one-time backfill may even mention the
//      column (the grade's data layer and the OpenAPI doc may read it). A sync, a
//      webhook or the availability claim writing it would count unapproved
//      requests again — and a variable holding the write, or raw SQL, is found too.
//   2. APPROVE SETS IT, DECLINE CLEARS IT, NOTHING ELSE TOUCHES IT. Across every
//      MediaRequest write in src/: a literal `status: "APPROVED"` sets it
//      unconditionally, except the sync's revert of an AVAILABLE row, which is
//      not an approval; `status: "DECLINED"` clears it; `status: "PENDING"` (the
//      push-failure rollbacks — the approval was made, only the push failed) and
//      `status: "AVAILABLE"` leave it alone. A request that copies a greenlit
//      peer's status records none of its own. Bulk, the one write with a
//      computed status, is pinned by shape here and behaviorally elsewhere.
//   3. THE BACKFILL RUNS ONCE EVER. Rows older than the column are stamped with
//      createdAt in the same transaction as a Setting marker; any later boot
//      sees the marker and does nothing, because a null approvedAt then means
//      "never approved". The marker insert is the transaction's last write and
//      propagates (guardrail 23), so a racing boot rolls its UPDATE back. A failed
//      run is retried in the same boot, before the server takes requests.
//
// Harness: in-memory prisma stubs for the backfill; the TypeScript compiler for
// the structural pins (the request-button-on-behalf idiom). No DB, no network.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);

const ROOT = resolve(fileURLToPath(import.meta.url), "../..");

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel, shadowPrismaClientMethod } = await import("./_helpers.mts");
const { Prisma } = await import("@/generated/prisma");
const { backfillRequestApprovals, REQUEST_APPROVAL_BACKFILL_KEY } = await import("../src/lib/request-approval.ts");
const { BATCH_TX_TIMEOUT } = await import("../src/lib/batch-write.ts");

// ═══ the backfill ════════════════════════════════════════════════════════════

type Op = { op: string; args?: unknown; inTx: boolean };
let ops: Op[] = [];
let markerStored = false; // what setting.findUnique sees
let markerInsertConflicts = false; // a racing boot wrote the marker after our read
let executeFailures: Error[] = []; // shifted per $executeRaw call
let txOptions: unknown[] = [];
const warnings: string[] = [];

function rec(op: string, args: unknown, inTx: boolean): void {
  ops.push({ op, args, inTx });
}

shadowPrismaModel(prisma, "setting", {
  findUnique: async (args: { where: { key: string } }) => {
    rec("setting.findUnique", args, false);
    return markerStored && args.where.key === REQUEST_APPROVAL_BACKFILL_KEY
      ? { key: REQUEST_APPROVAL_BACKFILL_KEY, value: "2026-09-17T00:00:00.000Z" }
      : null;
  },
});
shadowPrismaClientMethod(prisma, "$transaction", async (fn: (tx: unknown) => Promise<unknown>, options?: unknown) => {
  txOptions.push(options);
  const tx = {
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      rec("$executeRaw", { sql: strings.join("?"), values }, true);
      const failure = executeFailures.shift();
      if (failure) throw failure;
      return 7;
    },
    setting: {
      create: async (args: { data: { key: string; value: string } }) => {
        rec("setting.create", args, true);
        if (markerInsertConflicts) {
          throw new Prisma.PrismaClientKnownRequestError("stubbed unique violation", { code: "P2002", clientVersion: "0.0.0-test" });
        }
        markerStored = true;
        return args.data;
      },
    },
  };
  return fn(tx);
});

beforeEach(() => {
  ops = [];
  markerStored = false;
  markerInsertConflicts = false;
  executeFailures = [];
  txOptions = [];
  warnings.length = 0;
});

async function withWarnings<T>(fn: () => Promise<T>): Promise<T> {
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    return await fn();
  } finally {
    console.warn = original;
  }
}

const sqlOf = (op: Op): string => (op.args as { sql: string }).sql.replace(/\s+/g, " ").trim();

test("first boot: stamps approved and available rows lacking approvedAt with createdAt, then writes the marker last, in one transaction", async () => {
  const stamped = await backfillRequestApprovals();
  assert.equal(stamped, 7);
  assert.deepEqual(ops.map((o) => [o.op, o.inTx]), [
    ["setting.findUnique", false],
    ["$executeRaw", true],
    ["setting.create", true],
  ], "the marker insert is the transaction's LAST write (guardrail 23)");
  assert.equal(
    sqlOf(ops[1]),
    `UPDATE "MediaRequest" SET "approvedAt" = "createdAt" WHERE "approvedAt" IS NULL AND "status" IN ('APPROVED', 'AVAILABLE')`,
  );
  assert.equal((ops[2].args as { data: { key: string } }).data.key, REQUEST_APPROVAL_BACKFILL_KEY);
  // Prisma's interactive defaults (2s for a connection, 5s to finish) would roll a
  // slow run back, and keep every older approved request out of the grade.
  assert.deepEqual(txOptions, [{ maxWait: 10_000, timeout: BATCH_TX_TIMEOUT }]);
});

test("a later boot does nothing: the marker is read first and no UPDATE runs — a null approvedAt now means never approved", async () => {
  markerStored = true;
  assert.equal(await backfillRequestApprovals(), 0);
  assert.deepEqual(ops.map((o) => o.op), ["setting.findUnique"]);
});

test("a boot that loses the race for the marker returns quietly, and its UPDATE shares the transaction the failed insert aborts", async () => {
  markerInsertConflicts = true;
  assert.equal(await backfillRequestApprovals(), 0);
  assert.deepEqual(ops.map((o) => [o.op, o.inTx]), [
    ["setting.findUnique", false],
    ["$executeRaw", true],
    ["setting.create", true],
  ], "no retry, and nothing runs after the throwing insert");
  assert.equal(warnings.length, 0);
});

test("a failed run is retried in the same boot, and a run that then succeeds is the only one that stamps", async () => {
  executeFailures = [new Error("Connection terminated unexpectedly")];
  const stamped = await withWarnings(() => backfillRequestApprovals({ retryDelayMs: 0 }));
  assert.equal(stamped, 7);
  assert.equal(ops.filter((o) => o.op === "$executeRaw").length, 2);
  assert.equal(ops.filter((o) => o.op === "setting.create").length, 1, "the failed attempt never reached the marker");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /\[request-approval\] backfill attempt 1 of 3 failed/);
});

test("a run that keeps failing gives up after three attempts, propagates, and leaves no marker", async () => {
  executeFailures = [1, 2, 3].map(() => new Error('column "approvedAt" does not exist'));
  await withWarnings(() => assert.rejects(backfillRequestApprovals({ retryDelayMs: 0 }), /approvedAt/));
  assert.equal(ops.filter((o) => o.op === "$executeRaw").length, 3);
  assert.ok(!ops.some((o) => o.op === "setting.create"));
  assert.equal(markerStored, false);
  assert.equal(warnings.length, 2);
});

test("instrumentation awaits the backfill before the fire-and-forget startup work that shares the pool", () => {
  const text = readFileSync(join(ROOT, "src/instrumentation.ts"), "utf8");
  const backfill = text.search(/await import\("@\/lib\/request-approval"\)\s*\.then\(\(\{ backfillRequestApprovals \}\) => backfillRequestApprovals\(\)\)/);
  const prewarm = text.indexOf('import("@/lib/tmdb-prewarm")');
  assert.ok(backfill > 0, "the awaited backfill call");
  assert.ok(prewarm > 0, "the library prewarm");
  assert.ok(backfill < prewarm, "the backfill runs before the prewarm starts");
});

// ═══ structural pins over the source ═════════════════════════════════════════

// The files that RECORD approval: every MediaRequest write that stamps or clears
// approvedAt lives in one of these.
const RECORDERS = [
  // The decision state machine: the single PATCH, the batch PATCH and the
  // Discord admin buttons claim every approve and decline through it.
  "src/lib/request-transition.ts",
  // POST /api/requests/bulk's create transaction (the route's item pipeline).
  "src/lib/request-bulk.ts",
  // POST /api/requests' create + auto-approve, extracted from the route so the
  // watchlist auto-request files through the same chokepoint. The route itself
  // no longer writes a MediaRequest.
  "src/lib/request-create.ts",
];
// The decision paths that claim through request-transition.ts: they may name
// the column, never write a status of their own (pinned below).
const DECISION_CALLERS = [
  // The Discord bot's admin approve/decline buttons. (The /request result pick
  // files through src/lib/request-create.ts and writes no MediaRequest of its own.)
  "src/lib/discord-interactions/components/admin-decision.ts",
  "src/app/api/requests/[id]/route.ts",
  "src/app/api/requests/batch/route.ts",
];
const DECISION_ROUTES = [...RECORDERS, ...DECISION_CALLERS];
const BACKFILL = "src/lib/request-approval.ts";
// May read the column (or document it), never write it.
const READERS = [
  // The API document (src/lib/openapi/) describes the column.
  "src/lib/openapi/components.ts",
  "src/lib/openapi/paths/admin-users.ts",
  "src/lib/openapi/paths/requests.ts",
  "src/lib/watch-grade-data.ts",
  "src/lib/admin-stats-data.ts",
  "src/app/(app)/admin/stats/page.tsx",
  // The request "Why?" status counts download failures since the approval.
  "src/app/api/requests/[id]/arr-status/route.ts",
  // The outbox drain sends an approval notice for an AVAILABLE request only
  // when the approval stood (approvedAt set, flipped soon after the notice).
  "src/lib/outbox-drain.ts",
  // The sync's demote of a vanished AVAILABLE row sends it back to APPROVED
  // only when the title was approved, else to PENDING, so a never-approved
  // request is never re-pushed to Radarr/Sonarr.
  "src/lib/sync-orchestrator-marking.ts",
  // The sync's re-push sends a mirror copy (APPROVED, no approval of its own)
  // only while a request for the title on its instance still carries one, so a
  // declined source is never undone by its mirror.
  "src/lib/sync-orchestrator-arr.ts",
  // greenlitTitleKeys: the ONE "title still greenlit" rule both of the above
  // read (a standing approval: approvedAt set, APPROVED or AVAILABLE).
  "src/lib/sync-orchestrator-shared.ts",
];
// Readers that name the column inside raw SQL. The AST write scan below can't
// see into SQL text, so each one is held to read-only SQL instead: no
// $executeRaw at all and no UPDATE/INSERT/DELETE statement in its templates.
const RAW_SQL_READERS = ["src/lib/admin-stats-data.ts"];
const WRITE_METHODS = new Set(["create", "createMany", "createManyAndReturn", "update", "updateMany", "updateManyAndReturn", "upsert"]);

function walkSrc(dir = "src", out: string[] = []): string[] {
  for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (rel.includes("/generated/")) continue;
    if (entry.isDirectory()) walkSrc(rel, out);
    else if (rel.endsWith(".ts") || rel.endsWith(".tsx")) out.push(rel);
  }
  return out;
}

const sourceFiles = new Map<string, ts.SourceFile>();
function sourceFile(rel: string): ts.SourceFile {
  let sf = sourceFiles.get(rel);
  if (!sf) {
    const text = readFileSync(join(ROOT, rel), "utf8");
    sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    sourceFiles.set(rel, sf);
  }
  return sf;
}

function forEachNode(root: ts.Node, visit: (node: ts.Node) => void): void {
  const walk = (node: ts.Node) => {
    visit(node);
    ts.forEachChild(node, walk);
  };
  walk(root);
}

function nameOf(p: ts.ObjectLiteralElementLike): string | undefined {
  const name = p.name;
  return name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : undefined;
}

function prop(obj: ts.ObjectLiteralExpression, name: string): ts.PropertyAssignment | undefined {
  return obj.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && nameOf(p) === name);
}

function unwrap(expr: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)) expr = expr.expression;
  return expr;
}

// A `data: someVariable` resolves to that variable's initializer in the same file,
// so building the write in a const can't hide it.
function resolveInFile(sf: ts.SourceFile, expr: ts.Expression): ts.Expression {
  const e = unwrap(expr);
  if (!ts.isIdentifier(e)) return e;
  let found: ts.Expression | undefined;
  forEachNode(sf, (n) => {
    if (!found && ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === e.text && n.initializer) {
      found = unwrap(n.initializer);
    }
  });
  return found ?? e;
}

type Write = { file: string; line: number; method: string; data: ts.Expression; where: ts.Expression | null };

// Every `<x>.mediaRequest.<write>({ data, where? })` in a file.
function mediaRequestWrites(rel: string): Write[] {
  const sf = sourceFile(rel);
  const out: Write[] = [];
  forEachNode(sf, (node) => {
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
    if (!WRITE_METHODS.has(node.expression.name.text)) return;
    const target = node.expression.expression;
    if (!ts.isPropertyAccessExpression(target) || target.name.text !== "mediaRequest") return;
    const arg = node.arguments[0] ? resolveInFile(sf, node.arguments[0]) : undefined;
    if (!arg || !ts.isObjectLiteralExpression(arg)) return;
    const data = prop(arg, "data");
    if (!data) return;
    const where = prop(arg, "where");
    out.push({
      file: rel,
      line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
      method: node.expression.name.text,
      data: resolveInFile(sf, data.initializer),
      where: where ? resolveInFile(sf, where.initializer) : null,
    });
  });
  return out;
}

function approvedAtAssignments(root: ts.Node): Array<ts.PropertyAssignment | ts.ShorthandPropertyAssignment> {
  const out: Array<ts.PropertyAssignment | ts.ShorthandPropertyAssignment> = [];
  forEachNode(root, (node) => {
    if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && nameOf(node) === "approvedAt") out.push(node);
  });
  return out;
}

function literalStatus(obj: ts.Expression | null): string | null {
  if (!obj || !ts.isObjectLiteralExpression(obj)) return null;
  const status = prop(obj, "status");
  return status && ts.isStringLiteral(unwrap(status.initializer)) ? (unwrap(status.initializer) as ts.StringLiteral).text : null;
}

const allFiles = walkSrc();
const allWrites = allFiles.flatMap(mediaRequestWrites);
const at = (w: { file: string; line: number }) => `${w.file}:${w.line}`;

test("approvedAt is mentioned only where requests are decided, by the backfill, and by its readers — never by a sync, a webhook or the availability claim", () => {
  const mentions = new Map<string, { code: boolean; sql: boolean }>();
  for (const rel of allFiles) {
    const found = { code: false, sql: false };
    forEachNode(sourceFile(rel), (node) => {
      if (ts.isIdentifier(node) && node.text === "approvedAt") found.code = true;
      if (
        ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)
      ) {
        if (node.text.includes("approvedAt")) found.code = true;
        if (node.text.includes('"approvedAt"')) found.sql = true;
      }
    });
    if (found.code) mentions.set(rel, found);
  }
  const allowed = new Set([...DECISION_ROUTES, BACKFILL, ...READERS]);
  const stray = [...mentions.keys()].filter((rel) => !allowed.has(rel));
  assert.deepEqual(stray, [], "only decisions record approval — reading it somewhere new means adding that file to READERS on purpose");
  for (const rel of [...RECORDERS, BACKFILL]) assert.ok(mentions.has(rel), `${rel} records approval`);
  assert.deepEqual(
    [...mentions].filter(([, m]) => m.sql).map(([rel]) => rel).sort(),
    [BACKFILL, ...RAW_SQL_READERS].sort(),
    "raw SQL names the column only in the backfill and the declared read-only SQL readers",
  );
  for (const rel of RAW_SQL_READERS) {
    const text = readFileSync(join(ROOT, rel), "utf8");
    assert.ok(!text.includes("$executeRaw"), `${rel} reads approvedAt in raw SQL and must never execute a write`);
    assert.ok(!/\b(UPDATE|INSERT INTO|DELETE FROM)\s+"/.test(text), `${rel} reads approvedAt in raw SQL and must contain no write statement`);
  }

  for (const rel of READERS) {
    const writes = mediaRequestWrites(rel).filter((w) => approvedAtAssignments(w.data).length > 0);
    assert.deepEqual(writes.map(at), [], `${rel} reads approvedAt and must never write it`);
  }
});

test("across every MediaRequest write: approving sets approvedAt, declining clears it, and rollbacks, fulfilment and reverts leave it alone", () => {
  const approves: Write[] = [];
  const reverts: Write[] = [];
  const declines: Write[] = [];
  const untouched: Write[] = [];
  for (const w of allWrites) {
    const status = literalStatus(w.data);
    if (status === "APPROVED") (literalStatus(w.where) === "AVAILABLE" ? reverts : approves).push(w);
    else if (status === "DECLINED") declines.push(w);
    else if (status === "PENDING" || status === "AVAILABLE") untouched.push(w);
  }
  // Guards against a scan that silently matches nothing.
  assert.ok(approves.length >= 3, `expected the literal approve writes, found ${approves.length}`);
  assert.ok(reverts.length >= 1, `expected the sync's AVAILABLE→APPROVED revert, found ${reverts.length}`);
  assert.ok(declines.length >= 2, `expected the literal decline writes, found ${declines.length}`);
  // The rollbacks and fulfilment flips live in a few shared modules now (one
  // approve/decline state machine, one available-marking pass, the Sonarr
  // flip), so the floor counts those and the scan must reach each of them.
  assert.ok(untouched.length >= 7, `expected the rollbacks and the fulfilment flips, found ${untouched.length}`);
  for (const rel of ["src/lib/request-transition.ts", "src/lib/available-marking.ts", "src/lib/sonarr-webhook-flip.ts"]) {
    assert.ok(untouched.some((w) => w.file === rel), `the scan must reach the status writes in ${rel}`);
  }

  for (const w of approves) {
    const direct = ts.isObjectLiteralExpression(w.data) ? prop(w.data, "approvedAt") : undefined;
    assert.ok(
      direct && approvedAtAssignments(w.data).length === 1 && unwrap(direct.initializer).kind !== ts.SyntaxKind.NullKeyword,
      `${at(w)} approves without recording approvedAt unconditionally`,
    );
  }
  for (const w of declines) {
    const direct = ts.isObjectLiteralExpression(w.data) ? prop(w.data, "approvedAt") : undefined;
    assert.ok(
      direct && approvedAtAssignments(w.data).length === 1 && unwrap(direct.initializer).kind === ts.SyntaxKind.NullKeyword,
      `${at(w)} declines without clearing approvedAt unconditionally`,
    );
  }
  for (const w of [...reverts, ...untouched]) {
    assert.equal(
      approvedAtAssignments(w.data).length,
      0,
      `${at(w)} writes status ${literalStatus(w.data)} and touches approvedAt — only a decision records or clears approval`,
    );
  }
});

test("computed-status writes: a copy records no approval of its own, bulk stamps auto-approved rows only", () => {
  const computed = allWrites.filter((w) => approvedAtAssignments(w.data).length > 0 && literalStatus(w.data) === null);
  const byFile = new Map(computed.map((w) => [w.file, w]));
  assert.deepEqual([...byFile.keys()].sort(), ["src/lib/request-bulk.ts"]);

  // Copies of a greenlit peer's status (web and Discord): no approvedAt at all.
  const copies = allWrites.filter((w) => {
    if (!ts.isObjectLiteralExpression(w.data)) return false;
    const status = prop(w.data, "status");
    if (!status) return false;
    const init = unwrap(status.initializer);
    // /api/requests (src/lib/request-create.ts) copies through `mirrorStatus` (the peer's status, downgraded to
    // APPROVED when an AVAILABLE peer isn't available to this requester).
    return (ts.isPropertyAccessExpression(init) && init.getText().endsWith(".status")) ||
      (ts.isIdentifier(init) && init.text === "mirrorStatus");
  });
  // The Discord pick copies through request-create.ts too.
  assert.deepEqual(copies.map((w) => w.file).sort(), ["src/lib/request-create.ts"]);

  const bulk = byFile.get("src/lib/request-bulk.ts")!;
  const [stamp] = approvedAtAssignments(bulk.data);
  let conditional: ts.Node = stamp;
  while (!ts.isConditionalExpression(conditional) && conditional !== bulk.data) conditional = conditional.parent;
  assert.ok(ts.isConditionalExpression(conditional), "the bulk stamp sits under a condition");
  assert.equal(conditional.condition.getText(), "isAutoApproved", "only an auto-approved bulk row records approval");
  // Auto-approve is decided before the mirror, as in request-create.ts: an
  // auto-approved row is never a mirror, and a mirror never auto-approved.
  assert.match(sourceFile(bulk.file).getText(), /const mirror = !isAutoApproved && greenlitKeys\.has\(k\);/, "an auto-approved bulk row is never a mirror copy");
});

// The batch claim used to compute its status (`typedStatus === "APPROVED" ? new
// Date() : null`); it is now one literal write per decision, so the
// across-every-write pin above holds it like any other approve or decline.
test("the batch claim writes a LITERAL approve and a LITERAL decline, each through the shared claim's CAS on PENDING", () => {
  const rel = "src/lib/request-transition.ts";
  const writes = mediaRequestWrites(rel).filter((w) => w.method === "updateManyAndReturn");
  assert.deepEqual(writes.map((w) => literalStatus(w.data)).sort(), ["APPROVED", "DECLINED"]);
  const text = sourceFile(rel).getText();
  assert.match(text, /const where = \{ id: \{ in: ids \}, status: "PENDING" as const \};/);
});

// ONE state machine: the decision paths claim, push and roll back through
// request-transition.ts and write no status of their own. A second copy is how
// the paths drifted (a PENDING announced for a rollback that never landed, an
// uncaught rollback, a download check queued for a rolled-back row).
test("the single PATCH, the batch PATCH and the Discord buttons write no request status themselves", () => {
  for (const rel of DECISION_CALLERS) {
    const statusWrites = mediaRequestWrites(rel).filter((w) => ts.isObjectLiteralExpression(w.data) && prop(w.data, "status"));
    assert.deepEqual(statusWrites.map(at), [], `${rel} writes a status outside request-transition.ts`);
    const text = sourceFile(rel).getText();
    assert.match(text, /from "@\/lib\/request-transition"/, `${rel} claims through the state machine`);
    assert.doesNotMatch(text, /addMovieToRadarr|addSeriesToSonarr|arrWriteOutcomeUnknown/, `${rel} pushes outside the state machine`);
  }
});
