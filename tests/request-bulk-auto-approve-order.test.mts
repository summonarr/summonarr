// The bulk create (createRowsTx, src/lib/request-bulk.ts) decides auto-approve
// BEFORE the mirror, exactly as the single route does (request-create.ts): an
// AUTO_APPROVE requester's row for a title another user already has APPROVED is
// an approval of its own — approvedAt and the download-pending backstop — never
// a mirror copy. A copy carries no approvedAt, and the sync's re-push reads a
// row without one as a mirror (guardrail 34a), so it could be sent back to
// PENDING. A requester without auto-approve still gets the mirror copy.
//
// No DB: globalThis.prisma is a fake seeded before import.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
process.env.TRUST_PROXY = "true";

type Data = { tmdbId: number; mediaType: string; status: string; approvedAt?: Date; pendingNotifyAt?: Date };
let created: Data[] = [];
let afterCalls = 0;

const tx = {
  mediaRequest: {
    findMany: async (args: { where: { status?: unknown } }) => {
      if (args.where.status) return [{ tmdbId: 1, mediaType: "MOVIE", status: "APPROVED" }];
      afterCalls++;
      return afterCalls === 1 ? [] : created.map((d, i) => ({ id: `r${i}`, tmdbId: d.tmdbId, mediaType: d.mediaType, status: d.status }));
    },
    createMany: async (args: { data: Data[] }) => { created = args.data; return { count: args.data.length }; },
  },
};
(globalThis as unknown as { prisma: unknown }).prisma = {
  $transaction: async (fn: (t: typeof tx) => unknown) => fn(tx),
  setting: { findMany: async () => [] },
};

const { createRowsTx } = await import("../src/lib/request-bulk.ts");
const { Permission } = await import("../src/lib/permissions.ts");
type Ctx = Parameters<typeof createRowsTx>[0];
type Prepared = Parameters<typeof createRowsTx>[1];

const ctx = {
  session: { user: { id: "u1", permissions: Permission.QUOTA_UNLIMITED } },
  isOnBehalf: false,
  target: {},
  targetUserId: "u1",
  targetPerms: Permission.QUOTA_UNLIMITED,
  grants: {},
  filerChecked: false,
  filerRow: null,
  filerMay: () => true,
} as unknown as Ctx;
const item = (autoApprove: boolean) =>
  [{ tmdbId: 1, mediaType: "MOVIE", arrInstance: "", title: "T", posterPath: null, releaseYear: "2020", autoApprove }] as Prepared;
const classified = { staleDeclinedIdByKey: new Map<string, string>(), arrAvailSet: new Set<string>() };

beforeEach(() => { created = []; afterCalls = 0; });

test("an auto-approver's row for an already-APPROVED title is an approval, not a mirror", async () => {
  const out = await createRowsTx(ctx, item(true), classified);
  assert.equal(out.mirroredKeys.size, 0, "not a mirror: the push phase pushes it like the single route");
  assert.equal(created[0].status, "APPROVED");
  assert.ok(created[0].approvedAt instanceof Date, "auto-approve is a decision of its own (approvedAt)");
  assert.ok(created[0].pendingNotifyAt instanceof Date, "the download-pending backstop is armed");
});

test("a requester without auto-approve still gets a mirror copy with no approvedAt", async () => {
  const out = await createRowsTx(ctx, item(false), classified);
  assert.equal(out.mirroredKeys.size, 1);
  assert.equal(created[0].status, "APPROVED");
  assert.equal(created[0].approvedAt, undefined);
  assert.equal(created[0].pendingNotifyAt, undefined);
});
