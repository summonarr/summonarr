// resolveMediaServerUser and an admin's manual link (guardrail 34).
//
// The resolver reads `manualUserLink` and then writes the binding. The admin's
// PATCH /api/admin/server-users/[id] takes no lock of the resolver's, so a pin
// can commit between that read and the write. The binding must be written by a
// statement that re-checks the pin at write time — never by the upsert, whose
// update overwrote the admin's choice with the automatic one.
//
// The stub keeps ONE MediaServerUser row and applies each statement to it the
// way Postgres would, so a pin landing after the read is visible to a later
// conditional update and to nothing earlier.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32); // prisma.ts pulls in token-crypto

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaClientMethod } = await import("./_helpers.mts");
const { resolveMediaServerUser } = await import("../src/lib/play-history-identity.ts");

type Row = {
  id: string; source: string; serverInstance: string; sourceUserId: string;
  username: string; userId: string | null; manualUserLink: boolean; serverMachineId: string | null;
};
let row: Row | null = null;
// Runs right after the resolver's read of the row — an admin's pin committing
// in the gap between that read and the write.
let afterRead: (() => void) | null = null;
let accountBySubject: string | null = null;

function keyMatches(r: Row, k: { source: string; serverInstance: string; sourceUserId: string }): boolean {
  return r.source === k.source && r.serverInstance === k.serverInstance && r.sourceUserId === k.sourceUserId;
}

const tx = {
  $executeRawUnsafe: async () => 0,
  user: {
    findUnique: async (args: { where: { plexUserId?: string; jellyfinUserId?: string; email?: string } }) =>
      (args.where.plexUserId !== undefined || args.where.jellyfinUserId !== undefined) && accountBySubject
        ? { id: accountBySubject }
        : null,
  },
  mediaServerUser: {
    findUnique: async (args: { where: { source_serverInstance_sourceUserId: { source: string; serverInstance: string; sourceUserId: string } } }) => {
      const found = row && keyMatches(row, args.where.source_serverInstance_sourceUserId)
        ? { id: row.id, serverMachineId: row.serverMachineId, manualUserLink: row.manualUserLink }
        : null;
      const hook = afterRead;
      afterRead = null;
      hook?.();
      return found;
    },
    upsert: async (args: {
      where: { source_serverInstance_sourceUserId: { source: string; serverInstance: string; sourceUserId: string } };
      create: Partial<Row>;
      update: Partial<Row>;
    }) => {
      if (row && keyMatches(row, args.where.source_serverInstance_sourceUserId)) {
        Object.assign(row, args.update);
      } else {
        row = { id: "msu-1", userId: null, manualUserLink: false, serverMachineId: null, ...args.create } as Row;
      }
      return { id: row.id };
    },
    updateMany: async (args: { where: { source: string; serverInstance: string; sourceUserId: string; manualUserLink?: boolean }; data: Partial<Row> }) => {
      if (!row || !keyMatches(row, args.where)) return { count: 0 };
      if (args.where.manualUserLink !== undefined && row.manualUserLink !== args.where.manualUserLink) return { count: 0 };
      Object.assign(row, args.data);
      return { count: 1 };
    },
  },
};
shadowPrismaClientMethod(prisma, "$transaction", async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx));

beforeEach(() => {
  row = null;
  afterRead = null;
  accountBySubject = null;
});

const seedRow = (r: Partial<Row>) => {
  row = { id: "msu-1", source: "plex", serverInstance: "", sourceUserId: "acct-1", username: "alice", userId: null, manualUserLink: false, serverMachineId: null, ...r };
};

test("an admin's pin that lands between the resolver's read and its write is kept", async () => {
  seedRow({ userId: null });
  accountBySubject = "user-auto";
  afterRead = () => {
    row!.manualUserLink = true;
    row!.userId = "user-admin-choice";
  };

  await resolveMediaServerUser({ source: "plex", serverInstance: "", sourceUserId: "acct-1", username: "alice" });

  assert.equal(row!.userId, "user-admin-choice", "the automatic binding overwrote the admin's pin");
  assert.equal(row!.manualUserLink, true);
});

test("an admin's deliberate UNLINK landing mid-resolve stays unlinked", async () => {
  seedRow({ userId: "user-auto" });
  accountBySubject = "user-auto";
  afterRead = () => {
    row!.manualUserLink = true;
    row!.userId = null;
  };

  await resolveMediaServerUser({ source: "plex", serverInstance: "", sourceUserId: "acct-1", username: "alice" });

  assert.equal(row!.userId, null);
});

test("an unpinned row is still bound automatically, and a new row is created bound", async () => {
  seedRow({ userId: null });
  accountBySubject = "user-auto";
  await resolveMediaServerUser({ source: "plex", serverInstance: "", sourceUserId: "acct-1", username: "alice" });
  assert.equal(row!.userId, "user-auto");

  row = null;
  await resolveMediaServerUser({ source: "plex", serverInstance: "", sourceUserId: "acct-2", username: "bob" });
  assert.equal(row!.userId, "user-auto");
  assert.equal(row!.sourceUserId, "acct-2");
});

test("a row pinned before the read is never rebound", async () => {
  seedRow({ userId: "user-admin-choice", manualUserLink: true });
  accountBySubject = "user-auto";
  await resolveMediaServerUser({ source: "plex", serverInstance: "", sourceUserId: "acct-1", username: "alice" });
  assert.equal(row!.userId, "user-admin-choice");
});
