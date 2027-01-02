// The full-database dump's table walk (src/lib/backup-export.ts): keyset pages
// for a table with a primary key, OFFSET pages for one without, the INSERT
// shape backup-import's allowlist pins, and a row count that says how far a
// dump got even when it stops part-way.
import { mock, test } from "node:test";
import assert from "node:assert/strict";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
const { buildSqlStream, dumpTable, escapeSQL, writeEnumTypes, EXPORT_WRITE_CHARS } = await import("../src/lib/backup-export.ts");
const { BACKUP_ENUMS } = await import("../src/lib/backup-schema.ts");

type Row = Record<string, unknown>;
// A raw-query client over one in-memory table, recording each statement.
function fakeTx(rows: Row[], pk: string[], columnTypes: Row[] = []) {
  const statements: Array<{ sql: string; values: unknown[] }> = [];
  return {
    statements,
    async $queryRawUnsafe<T>(sql: string, ...values: unknown[]): Promise<T> {
      statements.push({ sql, values });
      if (sql.includes("pg_attribute") && sql.includes("pg_type")) return columnTypes as T;
      if (sql.includes("pg_index")) return pk.map((attname) => ({ attname })) as T;
      if (sql.includes("pg_enum")) return [{ enumlabel: "MOVIE" }, { enumlabel: "TV's" }] as T;
      const limit = Number(/LIMIT (\d+)/.exec(sql)?.[1]);
      const offset = /OFFSET (\d+)/.exec(sql);
      if (offset) return rows.slice(Number(offset[1]), Number(offset[1]) + limit) as T;
      if (sql.includes("WHERE")) return rows.filter((r) => String(r.id) > String(values[0])).slice(0, limit) as T;
      return rows.slice(0, limit) as T;
    },
  };
}

const rows = (n: number): Row[] => Array.from({ length: n }, (_, i) => ({ id: `r${String(i).padStart(5, "0")}`, n: i }));

test("a table with a primary key is read in keyset pages after the previous page's last key", async () => {
  const tx = fakeTx(rows(2_345), ["id"]);
  const out: string[] = [];
  let counted = 0;
  const total = await dumpTable(tx, "Thing", async (s) => { out.push(s); }, () => { counted++; });
  assert.equal(total, 2_345);
  assert.equal(counted, 2_345, "every row is counted as it is written");
  const pages = tx.statements.filter((s) => s.sql.startsWith("SELECT * FROM"));
  assert.equal(pages.length, 3);
  assert.doesNotMatch(pages[1].sql, /OFFSET/);
  assert.match(pages[1].sql, /WHERE \("id"\) > \(\$1\) ORDER BY "id" LIMIT 1000$/);
  assert.deepEqual(pages[1].values, ["r00999"]);
  const text = out.join("");
  assert.ok(text.startsWith(`INSERT INTO "public"."Thing" ("id", "n") VALUES ('r00000', 0) ON CONFLICT DO NOTHING;\n`));
  assert.equal(out.at(-1), "-- Table: Thing (2345 rows)\n\n");
});

test("rows are written in runs, not one write each, and the bytes are the same statements in order", async () => {
  const out: string[] = [];
  await dumpTable(fakeTx(rows(2_345), ["id"]), "Thing", async (s) => { out.push(s); });
  const inserts = out.slice(0, -1);
  // At least one write per page, and never a write per row.
  assert.ok(inserts.length >= 3 && inserts.length < 100, `${inserts.length} writes for 2,345 rows`);
  for (const run of inserts) {
    assert.ok(run.endsWith(";\n"), "a run ends on a whole statement");
    // A run closes as soon as it reaches the size, so it overshoots by less than one row.
    assert.ok(run.length < EXPORT_WRITE_CHARS + 200, "a run is bounded");
  }
  const lines = inserts.join("").split("\n").filter(Boolean);
  assert.equal(lines.length, 2_345);
  lines.forEach((line, i) => {
    assert.equal(line, `INSERT INTO "public"."Thing" ("id", "n") VALUES ('r${String(i).padStart(5, "0")}', ${i}) ON CONFLICT DO NOTHING;`);
  });
});

test("a table with no primary key is read in OFFSET pages in ctid order", async () => {
  const tx = fakeTx(rows(1_500), []);
  assert.equal(await dumpTable(tx, "Token", async () => {}), 1_500);
  const pages = tx.statements.filter((s) => s.sql.startsWith("SELECT * FROM"));
  assert.deepEqual(pages.map((p) => /ORDER BY ctid LIMIT 1000 OFFSET (\d+)/.exec(p.sql)?.[1]), ["0", "1000"]);
});

test("an unsafe identifier is refused rather than written into the dump", async () => {
  await assert.rejects(dumpTable(fakeTx(rows(1), ['id"; DROP']), "Thing", async () => {}), /refusing unsafe PK column name/);
  await assert.rejects(dumpTable(fakeTx([{ "bad col": 1 }], []), "Thing", async () => {}), /refusing unsafe column name/);
});

test("an unsafe table name is refused before any query", async () => {
  await assert.rejects(dumpTable(fakeTx(rows(1), []), 'Thing"; DROP', async () => {}), /refusing unsafe table name/);
});

test("a dump that stops part-way has counted every row it wrote", async () => {
  let counted = 0;
  let writes = 0;
  let rowsWritten = 0;
  const failing = async (text: string) => {
    if (++writes === 3) throw new Error("reader went away");
    rowsWritten += text.split("\n").filter(Boolean).length;
  };
  await assert.rejects(dumpTable(fakeTx(rows(2_345), ["id"]), "Thing", failing, () => { counted++; }), /reader went away/);
  assert.ok(rowsWritten > 0 && rowsWritten < 2_345);
  assert.equal(counted, rowsWritten, "only rows whose write went through are counted");
});

test("enum types are written once each, quotes escaped", async () => {
  const out: string[] = [];
  await writeEnumTypes(fakeTx([], []), async (s) => { out.push(s); });
  assert.equal(out[0], "-- Enum types\n");
  assert.equal(out.length, BACKUP_ENUMS.length + 2);
  assert.match(out[1], /CREATE TYPE "\w+" AS ENUM \('MOVIE', 'TV''s'\)/);
});

test("escapeSQL writes each value as backup-import's literal allowlist reads it", () => {
  assert.equal(escapeSQL(null), "NULL");
  assert.equal(escapeSQL(undefined), "NULL");
  assert.equal(escapeSQL(true), "TRUE");
  assert.equal(escapeSQL(Number.NaN), "NULL");
  assert.equal(escapeSQL(12n), "12");
  assert.equal(escapeSQL(new Date(0)), "'1970-01-01T00:00:00.000Z'");
  assert.equal(escapeSQL([]), "'{}'");
  assert.equal(escapeSQL(["a", null, `b'"\\`]), `'{"a",NULL,"b''\\"\\\\"}'`);
  assert.equal(escapeSQL({ k: "it's" }), `'{"k":"it''s"}'`);
  assert.equal(escapeSQL("x\u0000y'z"), "'xy''z'");
});

test("a Json column is written as its own JSON text whatever its JS shape", () => {
  assert.equal(escapeSQL(["a", "b"], "json"), `'["a","b"]'`);
  assert.equal(escapeSQL("it's", "json"), `'"it''s"'`);
  assert.equal(escapeSQL(5, "json"), "'5'");
  assert.equal(escapeSQL({ k: [1] }, "json"), `'{"k":[1]}'`);
  assert.equal(escapeSQL(null, "json"), "NULL");
  // The same array in a native ARRAY column keeps the array literal.
  assert.equal(escapeSQL(["a", "b"], "array"), `'{"a","b"}'`);
  for (const sample of [["x", 1], "str", 7, true, { a: null }]) {
    const literal = escapeSQL(sample, "json");
    assert.match(literal, /^'(?:[^']|'')*'$/, "backup-import's literal allowlist must still accept it");
    assert.deepEqual(JSON.parse(literal.slice(1, -1).replace(/''/g, "'")), sample, "the literal parses back to the value");
  }
});

test("dumpTable reads each column's type and writes Json and array columns by it", async () => {
  const tx = fakeTx(
    [{ id: "a", payload: ["x", "y"], ids: ["1", "2"] }],
    ["id"],
    [
      { attname: "id", typname: "text", typcategory: "S" },
      { attname: "payload", typname: "jsonb", typcategory: "U" },
      { attname: "ids", typname: "_text", typcategory: "A" },
    ],
  );
  const out: string[] = [];
  await dumpTable(tx, "Thing", async (t) => { out.push(t); });
  const insert = out.find((l) => l.startsWith("INSERT")) ?? "";
  assert.ok(insert.includes(`'["x","y"]'`), insert);
  assert.ok(insert.includes(`'{"1","2"}'`), insert);
});

// A paused download: the reader keeps its connection open but stops reading, so
// the write in flight never settles, and neither does an abort queued behind it.
async function stalledExport(reads: number, limitMs: number) {
  mock.timers.enable({ apis: ["setTimeout"] });
  const errors = mock.method(console, "error", () => {});
  const outcomes: Array<{ status: string }> = [];
  const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
  try {
    const stream = buildSqlStream("admin", { onCancel: () => {}, onSettled: async (o) => { outcomes.push(o); } });
    const reader = stream.getReader();
    for (let i = 0; i < reads; i++) await reader.read();
    await flush();
    assert.equal(outcomes.length, 0, "still producing");
    mock.timers.tick(limitMs);
    await flush();
    return { outcomes: outcomes.map((o) => o.status), logged: errors.mock.callCount(), reader };
  } finally {
    errors.mock.restore();
    mock.timers.reset();
  }
}

test("an export whose reader stalls settles at the time limit, recorded as failed, and the download errors", async () => {
  const { outcomes, logged, reader } = await stalledExport(1, 20 * 60_000);
  assert.deepEqual(outcomes, ["failed"], "the slot is freed without another read");
  assert.equal(logged, 1);
  await assert.rejects(async () => { for (;;) if ((await reader.read()).done) return; }, /timed out/, "never a clean end");
});

test("an export nobody reads settles after a minute, as aborted", async () => {
  const { outcomes, logged } = await stalledExport(0, 60_000);
  assert.deepEqual(outcomes, ["aborted"]);
  assert.equal(logged, 0);
});
