// Unit tests for getCachedPlexAllowlist (src/lib/plex-membership.ts) — the
// per-replica, per-instance cache of the Plex servers' shared-user allowlist
// that verifyAndRefreshSession consults on the slow path to lock out users who
// were un-shared from every server. The contracts pinned here are the ones a
// wrong refactor would turn into a mass logout or a dead lockout:
//   - null means "no opinion" and callers fail OPEN: unconfigured settings, a
//     failed plex.tv fetch, an unresolvable machineId, and an EMPTY friend set
//     (which would otherwise lock out every Plex user) all yield null — and
//     the admin email must never be appended before the empty-set guard, or an
//     admin-only response would masquerade as a valid one-member allowlist;
//   - a prior good set is served STALE during an outage or on an empty
//     re-fetch (keeps enforcing last-known membership) instead of reverting to
//     "no opinion";
//   - one plex.tv fetch per instance per replica per 30-min TTL window: fresh
//     cache ⇒ zero upstream traffic; expired cache ⇒ stale served instantly
//     while ONE background refresh runs; concurrent cold callers share one
//     in-flight fetch; failed attempts arm a 5-min retry backoff — all PER
//     SLUG (the multi-instance block at the bottom);
//   - multi-instance: the returned Set is the UNION of every configured
//     instance's scoped set, an UNCONFIGURED registry entry contributes
//     nothing without poisoning, and a configured-but-COLD instance whose
//     fetch fails or comes back empty poisons the WHOLE call to null (a
//     partial union would mass-revoke the down server's users);
//   - a slug that leaves the registry has its cached state EVICTED, so
//     re-adding the slug against a different server can't serve the old
//     server's members out of a still-fresh cache;
//   - membership emails arrive lowercased (plex.ts) and each instance's
//     configured admin email is appended lowercased+trimmed to ITS OWN set.
//
// The cache/backoff state is module-global and deliberately has no reset API,
// so THESE TESTS ARE ORDER-DEPENDENT: they advance a stubbed Date.now through
// one scripted timeline (cold failures → first good set → TTL → stale-serve →
// the multi-instance block, which introduces fresh slugs where it needs fresh
// state). No DB, network, or DNS: prisma is pre-seeded on globalThis with a
// fake (poster-cache.test pattern) before the module graph loads,
// globalThis.fetch is scripted per URL (the per-server /identity and
// plex.tv/api/users hops that getPlexFriendEmails really makes — plex.tv
// responses discriminate on the X-Plex-Token header), and dns/promises.lookup
// is stubbed for the plex.tv SSRF resolve.
import { test } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32); // prisma.ts pulls in token-crypto

// ── DNS stub (see tests/trakt.test.mts for the rationale) ───────────────────
const fakeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) {
  throw new Error("could not stub dns.lookup — aborting before a real DNS query can leave the process");
}

// ── console capture ─────────────────────────────────────────────────────────
const warns: string[] = [];
const errors: string[] = [];
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

// ── stubbed clock ───────────────────────────────────────────────────────────
// The module reads Date.now() at call time for the TTL and backoff windows.
const MIN = 60_000;
let fakeNow = 1_750_000_000_000;
Date.now = () => fakeNow;

// ── fake prisma, pre-seeded before the module graph loads ───────────────────
let settings: Record<string, string | undefined> = {};
const settingReadKeys: string[] = [];
const fakePrisma = {
  setting: {
    findUnique: async (args: { where: { key: string } }) => {
      settingReadKeys.push(args.where.key);
      const value = settings[args.where.key];
      return value === undefined ? null : { key: args.where.key, value };
    },
  },
};
(globalThis as unknown as { prisma: unknown }).prisma = fakePrisma;

// ── scripted fetch: the two real upstream hops ──────────────────────────────
const SERVER_URL = "http://203.0.113.10:32400"; // IP-literal: no DNS hop for the identity call
const MACHINE_ID = "machine-abc";
const ADMIN_TOKEN = "admin-plex-token";

// Additional named-instance servers for the multi-instance block. Each server
// gets its own /identity endpoint keyed by URL; the single plex.tv/api/users
// endpoint discriminates responses on the per-instance admin token.
const REMOTE_URL = "http://203.0.113.20:32400";
const REMOTE_MACHINE = "machine-remote";
const REMOTE_TOKEN = "remote-plex-token";
const ARCTIC_URL = "http://203.0.113.30:32400";
const ARCTIC_TOKEN = "arctic-plex-token";
const BRINE_URL = "http://203.0.113.40:32400";
const BRINE_MACHINE = "machine-brine";
const BRINE_TOKEN = "brine-plex-token";
const TARDY_URL = "http://203.0.113.50:32400";
const TARDY_MACHINE = "machine-tardy";
const TARDY_TOKEN = "tardy-plex-token";
// Two DIFFERENT servers reachable under the SAME slug, for the deregistration
// eviction test at the end of the timeline.
const SWAP_A_URL = "http://203.0.113.60:32400";
const SWAP_A_MACHINE = "machine-swap-a";
const SWAP_A_TOKEN = "swap-a-plex-token";
const SWAP_B_URL = "http://203.0.113.70:32400";
const SWAP_B_MACHINE = "machine-swap-b";
const SWAP_B_TOKEN = "swap-b-plex-token";

const QUAY_URL = "http://203.0.113.90:32400";
const QUAY_MACHINE = "machine-quay";
const QUAY_TOKEN = "quay-plex-token";
const LODGE_URL = "http://203.0.113.80:32400";
const LODGE_MACHINE = "machine-lodge";
const LODGE_TOKEN = "lodge-plex-token";

type FetchCall = { url: string; headers: Headers };
const ownerCalls: FetchCall[] = [];
// Unscripted, plex.tv's owner read fails: the owner id is best-effort, so every
// test above runs on the email alone, as before.
let ownerResponder: (call: FetchCall) => Response = () => new Response("not scripted", { status: 503 });
type Responder = () => Response | Promise<Response>;
const identityCalls: FetchCall[] = [];
const usersCalls: FetchCall[] = [];
const identityJson = (machine: string) =>
  new Response(JSON.stringify({ MediaContainer: { machineIdentifier: machine } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
let identityResponder: Responder = () => identityJson(MACHINE_ID);
const remoteIdentityResponder: Responder = () => identityJson(REMOTE_MACHINE);
let arcticIdentityResponder: Responder = () => {
  throw new Error("unexpected arctic /identity fetch — script a responder for this test");
};
const brineIdentityResponder: Responder = () => identityJson(BRINE_MACHINE);
const tardyIdentityResponder: Responder = () => identityJson(TARDY_MACHINE);
const swapAIdentityResponder: Responder = () => identityJson(SWAP_A_MACHINE);
const swapBIdentityResponder: Responder = () => identityJson(SWAP_B_MACHINE);
// usersResponder receives the recorded call so multi-instance tests can key
// the response off headers.get("x-plex-token"); single-server tests ignore it.
let usersResponder: (call: FetchCall) => Response | Promise<Response> = () => {
  throw new Error("unexpected /api/users fetch — script a responder for this test");
};

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const call = { url, headers: new Headers(init?.headers) };
  if (url.startsWith(`${SERVER_URL}/identity`)) {
    identityCalls.push(call);
    return identityResponder();
  }
  if (url.startsWith(`${REMOTE_URL}/identity`)) {
    identityCalls.push(call);
    return remoteIdentityResponder();
  }
  if (url.startsWith(`${ARCTIC_URL}/identity`)) {
    identityCalls.push(call);
    return arcticIdentityResponder();
  }
  if (url.startsWith(`${BRINE_URL}/identity`)) {
    identityCalls.push(call);
    return brineIdentityResponder();
  }
  if (url.startsWith(`${TARDY_URL}/identity`)) {
    identityCalls.push(call);
    return tardyIdentityResponder();
  }
  if (url.startsWith(`${SWAP_A_URL}/identity`)) {
    identityCalls.push(call);
    return swapAIdentityResponder();
  }
  if (url.startsWith(`${SWAP_B_URL}/identity`)) {
    identityCalls.push(call);
    return swapBIdentityResponder();
  }
  if (url.startsWith("https://plex.tv/api/users")) {
    usersCalls.push(call);
    return usersResponder(call);
  }
  if (url.startsWith(`${QUAY_URL}/identity`)) {
    identityCalls.push(call);
    return identityJson(QUAY_MACHINE);
  }
  if (url.startsWith(`${LODGE_URL}/identity`)) {
    identityCalls.push(call);
    return identityJson(LODGE_MACHINE);
  }
  // The server owner's account, read with the instance's admin token.
  if (url.startsWith("https://plex.tv/api/v2/user")) {
    ownerCalls.push(call);
    return ownerResponder(call);
  }
  throw new Error(`unexpected fetch to ${url}`);
}) as typeof fetch;

const identityOk = () =>
  new Response(JSON.stringify({ MediaContainer: { machineIdentifier: MACHINE_ID } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

// plex.tv/api/users XML: a <User …> block per account, carrying the servers
// each one is shared on. getPlexFriendEmails scopes to OUR machineIdentifier.
function usersXml(users: Array<{ email: string; machine: string }>): string {
  const blocks = users
    .map(
      (u, i) =>
        `<User id="${i + 1}" title="user${i + 1}" email="${u.email}">` +
        `<Server id="${i + 1}" machineIdentifier="${u.machine}"/></User>`,
    )
    .join("");
  return `<?xml version="1.0"?><MediaContainer size="${users.length}">${blocks}</MediaContainer>`;
}
const xmlResponse = (xml: string) =>
  new Response(xml, { status: 200, headers: { "content-type": "application/xml" } });

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

// Drain the background-refresh promise chain (setting reads → identity fetch →
// users fetch → XML parse → cache swap). Pure microtask/immediate work, so a
// bounded setImmediate loop is deterministic.
async function flushAsync(rounds = 30): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
}

const configured = () => {
  settings = {
    plexAdminToken: ADMIN_TOKEN,
    plexAdminEmail: " Admin@Example.COM ", // exercises the lowercase+trim on append
    plexServerUrl: SERVER_URL,
  };
};

// Dynamic import so every stub above precedes the module-graph load.
const { getCachedPlexAllowlist } = await import("../src/lib/plex-membership.ts");

// ── the scripted timeline ───────────────────────────────────────────────────

test("unconfigured → null (fail open) after reading exactly the registry + the default instance's three settings, no upstream call", async () => {
  settings = {};
  assert.equal(await getCachedPlexAllowlist(), null);
  // The instance registry (plexInstances) is one findUnique per call; the
  // default instance's attempt reads its connection pair + admin email.
  assert.deepEqual(settingReadKeys.sort(), [
    "plexAdminEmail",
    "plexAdminToken",
    "plexInstances",
    "plexServerUrl",
  ]);
  assert.equal(identityCalls.length, 0);
  assert.equal(usersCalls.length, 0);
});

test("an UNCONFIGURED attempt does NOT arm the backoff: the next call re-reads the instance settings (still null, still zero upstream)", async () => {
  // The backoff exists to protect plex.tv; an unconfigured attempt never
  // reached plex.tv, and caching its verdict would keep serving "skip this
  // instance" after an admin finishes configuring it — in a multi-instance
  // union that stale skip is an ENFORCING partial result (the mass-revoke
  // shape pinned by the transition test at the end of this file). So the
  // repeat call must re-derive: registry + the instance's three settings
  // again, and still no server contact. (A genuinely FAILED fetch DOES arm
  // the backoff — pinned in the POISON test's backoff-interaction block.)
  fakeNow += 1 * MIN;
  settingReadKeys.length = 0;
  assert.equal(await getCachedPlexAllowlist(), null);
  assert.deepEqual(settingReadKeys.sort(), [
    "plexAdminEmail",
    "plexAdminToken",
    "plexInstances",
    "plexServerUrl",
  ]);
  assert.equal(identityCalls.length, 0);
  assert.equal(usersCalls.length, 0);
});

test("whitespace-only token still reads as unconfigured (trim guard) → null, server never contacted", async () => {
  fakeNow += 6 * MIN; // past the backoff
  settings = { plexAdminToken: "   \t", plexServerUrl: SERVER_URL };
  assert.equal(await getCachedPlexAllowlist(), null);
  assert.equal(identityCalls.length, 0);
});

test("unresolvable machineId → a failed read (thrown, never an empty set) → null, warned under the instance", async () => {
  fakeNow += 6 * MIN;
  configured();
  identityResponder = () => new Response("nope", { status: 500 });
  assert.equal(await getCachedPlexAllowlist(), null);
  assert.equal(identityCalls.length, 1);
  assert.equal(usersCalls.length, 0); // refused before the friend enumeration
  assert.ok(
    warns.some((w) => w.includes("[plex-membership] allowlist fetch failed") && w.includes("could not be identified")),
    "the unidentified server must be warned as a failed fetch",
  );
});

test("plex.tv /api/users failure (non-2xx throw) is swallowed → null, not a crash", async () => {
  fakeNow += 6 * MIN;
  identityResponder = identityOk;
  usersResponder = () => new Response("plex.tv exploded", { status: 502 });
  assert.equal(await getCachedPlexAllowlist(), null);
  assert.equal(usersCalls.length, 1);
});

test("plex.tv answering 200 with a body that is not a user list is a failed read → null, never an empty member set", async () => {
  fakeNow += 6 * MIN;
  identityResponder = identityOk;
  for (const body of ["<html><body>Bad gateway</body></html>", ""]) {
    fakeNow += 6 * MIN;
    usersResponder = () => new Response(body, { status: 200, headers: { "content-type": "text/html" } });
    assert.equal(await getCachedPlexAllowlist(), null);
    assert.ok(
      warns.some((w) => w.includes("[plex-membership] allowlist fetch failed") && w.includes("without a user list")),
      "a body with no <MediaContainer> must be warned as a failed fetch",
    );
  }
});

test("a cold EMPTY scoped friend set stays 'no opinion' (null) when the server can't identify itself again, or no owner can be named", async () => {
  fakeNow += 6 * MIN;
  // One shared user exists, but on a DIFFERENT server — scoped set is empty.
  usersResponder = () => xmlResponse(usersXml([{ email: "other@example.com", machine: "machine-elsewhere" }]));
  // The friend read identifies the server, the confirming /identity does not.
  let identityHits = 0;
  identityResponder = () => (++identityHits === 1 ? identityOk() : new Response("nope", { status: 500 }));
  assert.equal(await getCachedPlexAllowlist(), null, "an unconfirmed empty answer is not trusted");
  assert.equal(identityHits, 2, "the empty answer was re-confirmed with the server");

  // Identified, but no owner to admit (no admin email, owner id unreadable):
  // an owner-only set that admits nobody is no answer either.
  fakeNow += 6 * MIN;
  identityResponder = identityOk;
  delete settings.plexAdminEmail;
  try {
    assert.equal(await getCachedPlexAllowlist(), null);
  } finally {
    configured();
  }
});

test("cold-cache success: concurrent callers share ONE in-flight fetch; emails lowercased; admin appended", async () => {
  fakeNow += 6 * MIN;
  const identityBefore = identityCalls.length;
  const usersBefore = usersCalls.length;
  const gate = deferred<Response>();
  usersResponder = () => gate.promise;

  const p1 = getCachedPlexAllowlist();
  const p2 = getCachedPlexAllowlist(); // second caller while the first is in flight
  try {
    await flushAsync(); // let both reach (and block on) the users fetch
    assert.equal(identityCalls.length - identityBefore, 1, "concurrent cold callers must share one refresh");
    assert.equal(usersCalls.length - usersBefore, 1, "concurrent cold callers must share one friend fetch");

    // Wire shape: both hops carry the admin token.
    assert.equal(identityCalls[identityCalls.length - 1].headers.get("x-plex-token"), ADMIN_TOKEN);
    assert.equal(usersCalls[usersCalls.length - 1].headers.get("x-plex-token"), ADMIN_TOKEN);
  } finally {
    // Resolve even on assertion failure — an unresolved gate would leave the
    // module's inflight promise pending and deadlock every later cold call.
    gate.resolve(
      xmlResponse(
        usersXml([
          { email: "Friend@Example.COM", machine: MACHINE_ID }, // ours — lowercased on ingest
          { email: "stranger@example.com", machine: "machine-elsewhere" }, // different server — excluded
        ]),
      ),
    );
  }
  const [s1, s2] = await Promise.all([p1, p2]);
  assert.ok(s1 && s2);
  assert.equal(s1, s2, "both callers must receive the same cached members instance");
  assert.deepEqual([...s1.emails].sort(), ["admin@example.com", "friend@example.com"]);
  // The machine-scoped plex.tv account ids ride the same cache — the id-first
  // join key for the sign-in and session-refresh membership gates. Only the
  // OUR-machine block's id survives the scoping.
  assert.deepEqual([...s1.ids].sort(), ["1"]);
});

test("within the 30-min TTL the cached set is served with zero upstream traffic", async () => {
  fakeNow += 10 * MIN;
  const identityBefore = identityCalls.length;
  const usersBefore = usersCalls.length;
  usersResponder = () => {
    throw new Error("must not refetch inside the TTL window");
  };
  const set = await getCachedPlexAllowlist();
  assert.ok(set);
  assert.deepEqual([...set.emails].sort(), ["admin@example.com", "friend@example.com"]);
  assert.equal(identityCalls.length, identityBefore);
  assert.equal(usersCalls.length, usersBefore);
});

test("past the TTL: stale set served instantly, ONE background refresh swaps membership for the next call", async () => {
  fakeNow += 25 * MIN; // 35 min since the set was fetched — expired
  const gate = deferred<Response>();
  usersResponder = () => gate.promise;

  try {
    // Served stale, synchronously with respect to the pending refresh.
    const stale = await getCachedPlexAllowlist();
    assert.ok(stale);
    assert.deepEqual([...stale.emails].sort(), ["admin@example.com", "friend@example.com"]);
  } finally {
    // Resolve even on assertion failure so the module's inflight slot clears.
    gate.resolve(xmlResponse(usersXml([{ email: "newuser@example.com", machine: MACHINE_ID }])));
  }
  await flushAsync();

  const usersBefore = usersCalls.length;
  const fresh = await getCachedPlexAllowlist(); // fetchedAt was renewed — no new fetch
  assert.ok(fresh);
  assert.deepEqual([...fresh.emails].sort(), ["admin@example.com", "newuser@example.com"]);
  assert.equal(usersCalls.length, usersBefore);
});

test("outage after a good set: stale membership keeps being enforced, never null", async () => {
  fakeNow += 31 * MIN;
  usersResponder = () => new Response("outage", { status: 503 });
  const duringOutage = await getCachedPlexAllowlist();
  assert.ok(duringOutage, "an outage must serve the last-known set, not fail open to null");
  assert.deepEqual([...duringOutage.emails].sort(), ["admin@example.com", "newuser@example.com"]);
  await flushAsync(); // failed refresh settles; cache must be retained
  const afterFailure = await getCachedPlexAllowlist(); // inside the retry backoff — no new attempt
  const usersBefore = usersCalls.length;
  assert.ok(afterFailure);
  assert.deepEqual([...afterFailure.emails].sort(), ["admin@example.com", "newuser@example.com"]);
  assert.equal(usersCalls.length, usersBefore);
});

test("an empty re-fetch after a good set also serves stale — a truncated friend list must not log everyone out", async () => {
  fakeNow += 6 * MIN; // past the backoff armed by the failed refresh above
  usersResponder = () => xmlResponse(usersXml([])); // plex.tv answers, but with nobody on our server
  const set = await getCachedPlexAllowlist();
  assert.ok(set);
  assert.deepEqual([...set.emails].sort(), ["admin@example.com", "newuser@example.com"]);
  await flushAsync();
  const after = await getCachedPlexAllowlist();
  assert.ok(after, "the empty result must not replace the cached set");
  assert.deepEqual([...after.emails].sort(), ["admin@example.com", "newuser@example.com"]);
});

// ── multi-instance (the timeline continues; new slugs start cold) ───────────

const registryJson = (...slugs: string[]) => JSON.stringify(slugs.map((slug) => ({ slug, name: slug })));

test("an outage instance serves STALE into the union while a healthy instance contributes fresh — the outage never blanks the other server", async () => {
  fakeNow += 6 * MIN; // past the default instance's backoff from the empty re-fetch above
  settings = {
    plexAdminToken: ADMIN_TOKEN,
    plexAdminEmail: " Admin@Example.COM ",
    plexServerUrl: SERVER_URL,
    plexInstances: registryJson("remote"),
    plexRemoteServerUrl: REMOTE_URL,
    plexRemoteAdminToken: REMOTE_TOKEN,
    plexRemoteAdminEmail: "RAdmin@Example.com",
  };
  usersResponder = (call) => {
    const token = call.headers.get("x-plex-token");
    // Default instance: plex.tv outage — its background refresh fails, so its
    // STALE set must keep being served into the union.
    if (token === ADMIN_TOKEN) return new Response("outage", { status: 503 });
    // Remote instance: healthy. sneak@ rides the response on the DEFAULT
    // server's machine id — remote's scoping must exclude it.
    if (token === REMOTE_TOKEN)
      return xmlResponse(
        usersXml([
          { email: "rfriend@example.com", machine: REMOTE_MACHINE },
          { email: "sneak@example.com", machine: MACHINE_ID },
        ]),
      );
    throw new Error(`unexpected plex.tv token ${token}`);
  };

  // Cold remote is awaited; stale default is served without waiting for its
  // (failing) refresh. The union carries BOTH — this is the pin that one
  // server's outage doesn't blank the other's membership.
  const union = await getCachedPlexAllowlist();
  assert.ok(union, "an outage on one instance must not fail the whole union open");
  assert.deepEqual(
    [...union.emails].sort(),
    ["admin@example.com", "newuser@example.com", "radmin@example.com", "rfriend@example.com"],
    "stale default ∪ fresh remote, each instance's admin in its own contribution, sneak scoped out",
  );
  await flushAsync(); // default's failed refresh settles; its cache is retained
  assert.ok(
    warns.some((w) => w.includes("[plex-membership]") && w.includes("Failed to fetch Plex users")),
    "the failed per-instance refresh must warn with the [plex-membership] scope",
  );
});

test("union across two healthy instances, each scoped to its OWN machineIdentifier", async () => {
  fakeNow += 6 * MIN; // past the default instance's backoff armed by the failed refresh above
  const identityBefore = identityCalls.length;
  const usersBefore = usersCalls.length;
  usersResponder = (call) => {
    const token = call.headers.get("x-plex-token");
    // evil@ rides the DEFAULT server's response on the REMOTE machine id —
    // the default's scoping must exclude it.
    if (token === ADMIN_TOKEN)
      return xmlResponse(
        usersXml([
          { email: "dfriend@example.com", machine: MACHINE_ID },
          { email: "evil@example.com", machine: REMOTE_MACHINE },
        ]),
      );
    // Remote is inside its 30-min TTL — it must not refetch at all (also
    // pinned by the call-count deltas below; this throw alone would be
    // swallowed into a stale-serve).
    throw new Error(`unexpected plex.tv refetch for token ${token}`);
  };

  // The default is stale → served stale while ONE background refresh lands.
  const first = await getCachedPlexAllowlist();
  assert.ok(first);
  await flushAsync();

  const union = await getCachedPlexAllowlist();
  assert.ok(union);
  assert.deepEqual(
    [...union.emails].sort(),
    ["admin@example.com", "dfriend@example.com", "radmin@example.com", "rfriend@example.com"],
    "fresh ∪ fresh: evil@ (wrong machine in default's response) and sneak@ (wrong machine in remote's) both scoped out",
  );
  assert.equal(identityCalls.length - identityBefore, 1, "only the default instance refetches");
  assert.equal(usersCalls.length - usersBefore, 1, "the remote instance must serve its TTL-fresh cache");
});

test("POISON: a configured-but-COLD instance whose fetch can't produce a set nulls the WHOLE call — the healthy sets must NOT be returned", async () => {
  fakeNow += 1 * MIN; // default + remote both TTL-fresh
  settings.plexInstances = registryJson("remote", "arctic");
  settings.plexArcticServerUrl = ARCTIC_URL;
  settings.plexArcticAdminToken = ARCTIC_TOKEN;
  // The admin email is deliberately configured: if it were appended BEFORE the
  // empty-set guard, arctic would masquerade as a healthy one-member instance
  // and defeat the poison — this test would fail with a non-null union.
  settings.plexArcticAdminEmail = "IceAdmin@Example.com";
  arcticIdentityResponder = () => new Response("nope", { status: 500 }); // machineId unresolvable → empty set

  const result = await getCachedPlexAllowlist();
  assert.equal(
    result,
    null,
    "a cold indeterminate instance must poison the whole union — returning the healthy servers' sets would let session-refresh mass-revoke every user whose only membership is on the down server",
  );

  // Backoff interaction: still cold, still indeterminate INSIDE the 5-min
  // retry window (no new attempt is even made) — the call stays null.
  fakeNow += 1 * MIN;
  const identityBefore = identityCalls.length;
  const usersBefore = usersCalls.length;
  const inBackoff = await getCachedPlexAllowlist();
  assert.equal(inBackoff, null, "a cold instance inside its backoff window is still indeterminate");
  assert.equal(identityCalls.length, identityBefore, "no re-attempt inside the backoff window");
  assert.equal(usersCalls.length, usersBefore);
});

test("an UNCONFIGURED registry entry contributes nothing and does NOT poison", async () => {
  fakeNow += 1 * MIN;
  // The admin removed arctic from the registry (this call also EVICTS its slug
  // state — see the deregistration test at the end of the file) and registered
  // "ghost" without ever entering a server url/token for it.
  settings.plexInstances = registryJson("remote", "ghost");
  settingReadKeys.length = 0;
  const identityBefore = identityCalls.length;
  const usersBefore = usersCalls.length;

  const union = await getCachedPlexAllowlist();
  assert.ok(union, "an unconfigured instance must be skipped, not treated as indeterminate");
  assert.deepEqual(
    [...union.emails].sort(),
    ["admin@example.com", "dfriend@example.com", "radmin@example.com", "rfriend@example.com"],
  );
  assert.equal(identityCalls.length, identityBefore, "an unconfigured instance never contacts a server");
  assert.equal(usersCalls.length, usersBefore);
  // ghost's attempt read exactly its own keys (proving it was considered and
  // then skipped); the TTL-fresh default/remote instances read nothing.
  assert.deepEqual(settingReadKeys.sort(), [
    "plexGhostAdminEmail",
    "plexGhostAdminToken",
    "plexGhostServerUrl",
    "plexInstances",
  ]);
});

test("a cold instance shared with nobody (identified, plex.tv answered, scoped set empty) contributes its OWNER-ONLY set after a SECOND such answer — it never poisons the union for good", async () => {
  fakeNow += 1 * MIN;
  settings.plexInstances = registryJson("remote", "brine");
  settings.plexBrineServerUrl = BRINE_URL;
  settings.plexBrineAdminToken = BRINE_TOKEN;
  settings.plexBrineAdminEmail = "BrineAdmin@Example.com";
  usersResponder = (call) => {
    const token = call.headers.get("x-plex-token");
    // plex.tv answers brine's query fine, but the only shared user is on the
    // DEFAULT server's machine — brine's scoped set is EMPTY.
    if (token === BRINE_TOKEN)
      return xmlResponse(usersXml([{ email: "elsewhere@example.com", machine: MACHINE_ID }]));
    throw new Error(`unexpected plex.tv refetch for token ${token}`);
  };

  // One empty answer on a cold slug is only pending: no set to revoke on yet.
  const pending = await getCachedPlexAllowlist();
  assert.equal(pending, null, "a single cold empty answer must not become a confirmed owner-only set");
  // The second identical answer, a retry backoff later, caches the owner-only set.
  fakeNow += 6 * MIN;
  const result = await getCachedPlexAllowlist();
  assert.ok(result, "a private server must not switch the un-share sign-out off for every server");
  // Brine adds its owner only: the friend shared on ANOTHER server is not
  // admitted through brine.
  assert.deepEqual(
    [...result.emails].sort(),
    ["admin@example.com", "brineadmin@example.com", "dfriend@example.com", "radmin@example.com", "rfriend@example.com"],
  );
  assert.equal(result.emails.has("elsewhere@example.com"), false);

  // Dropping brine from the registry leaves the other servers' union.
  settings.plexInstances = registryJson("remote");
  const recovered = await getCachedPlexAllowlist();
  assert.ok(recovered);
  assert.deepEqual(
    [...recovered.emails].sort(),
    ["admin@example.com", "dfriend@example.com", "radmin@example.com", "rfriend@example.com"],
  );
});

test("unconfigured→configured transition: an 'unconfigured' verdict never arms the backoff — the next call re-reads config and the new instance joins the union immediately", async () => {
  // The mass-revoke regression this pins: an admin registers an instance
  // before its token is saved (the media-instances route writes the registry
  // and the connection Settings in separate awaits, so this state is real). If
  // the "unconfigured" attempt armed the 5-min backoff, the recheck would keep
  // serving that stale verdict after the token lands — an ENFORCING partial
  // union missing the new server's members, revoking them for the rest of the
  // window. Legacy single-server behavior for this transition was fail-open
  // (null); per-slug state must not turn it fail-closed-partial.
  fakeNow += 1 * MIN;
  settings.plexInstances = registryJson("remote", "tardy");
  settings.plexTardyServerUrl = TARDY_URL;
  // No plexTardyAdminToken yet — registered but unconfigured.
  const usersBefore = usersCalls.length;

  const during = await getCachedPlexAllowlist();
  assert.ok(during, "an unconfigured instance is skipped, not poisoned");
  assert.ok(!warns.some((w) => w.includes("tardy")), "an unconfigured skip is silent");
  assert.equal(usersCalls.length, usersBefore, "no upstream traffic for an unconfigured instance");

  // The admin saves the token 60s later — deep inside what a failed fetch's
  // 5-min backoff window would be.
  fakeNow += 1 * MIN;
  settings.plexTardyAdminToken = TARDY_TOKEN;
  settings.plexTardyAdminEmail = "TardyAdmin@Example.com";
  usersResponder = (call) => {
    const token = call.headers.get("x-plex-token");
    if (token === TARDY_TOKEN)
      return xmlResponse(usersXml([{ email: "tfriend@example.com", machine: TARDY_MACHINE }]));
    throw new Error(`unexpected plex.tv refetch for token ${token}`);
  };

  const after = await getCachedPlexAllowlist();
  assert.ok(after, "the newly-configured instance must be fetched, not skipped on a stale verdict");
  assert.ok(
    after.emails.has("tfriend@example.com") && after.emails.has("tardyadmin@example.com"),
    "the new instance's members must join the union on the FIRST call after configuration — a stale 'unconfigured' skip here is the enforcing-partial-union mass-revoke bug",
  );
  assert.equal(usersCalls.length - usersBefore, 1, "the transition call performed a real fetch for the new instance");
});

test("deregistering a slug EVICTS its cached state — re-adding the same slug against a DIFFERENT server serves the new server's members, not the old cache", async () => {
  // The per-slug cache is keyed on the slug alone, not on the server it was
  // fetched from, and its TTL is 30 minutes. Without eviction on deregistration,
  // remove-then-re-add ("I pointed 'backup' at a new box") kept enforcing the
  // OLD server's machineId-scoped allowlist for up to half an hour: members of
  // the new server get locked out, members of a server that is no longer
  // attached stay admitted. plex-events.ts prunes its per-slug manager map the
  // same way.
  fakeNow += 1 * MIN;
  settings.plexInstances = registryJson("remote", "swap");
  settings.plexSwapServerUrl = SWAP_A_URL;
  settings.plexSwapAdminToken = SWAP_A_TOKEN;
  usersResponder = (call) => {
    const token = call.headers.get("x-plex-token");
    if (token === SWAP_A_TOKEN) return xmlResponse(usersXml([{ email: "olduser@example.com", machine: SWAP_A_MACHINE }]));
    throw new Error(`unexpected plex.tv refetch for token ${token}`);
  };
  const withSwapA = await getCachedPlexAllowlist();
  assert.ok(withSwapA?.emails.has("olduser@example.com"), "the first server's members join the union");

  // Removed from the registry — this call is where the eviction happens.
  fakeNow += 1 * MIN;
  settings.plexInstances = registryJson("remote");
  const withoutSwap = await getCachedPlexAllowlist();
  assert.ok(withoutSwap && !withoutSwap.emails.has("olduser@example.com"), "a deregistered instance stops contributing");

  // Re-added under the SAME slug, pointing at a DIFFERENT server. Its cache
  // would still be TTL-fresh (~2 min old) if it had survived deregistration.
  fakeNow += 1 * MIN;
  settings.plexInstances = registryJson("remote", "swap");
  settings.plexSwapServerUrl = SWAP_B_URL;
  settings.plexSwapAdminToken = SWAP_B_TOKEN;
  usersResponder = (call) => {
    const token = call.headers.get("x-plex-token");
    if (token === SWAP_B_TOKEN) return xmlResponse(usersXml([{ email: "newuser2@example.com", machine: SWAP_B_MACHINE }]));
    throw new Error(`unexpected plex.tv refetch for token ${token}`);
  };
  const withSwapB = await getCachedPlexAllowlist();
  assert.ok(withSwapB, "the re-added instance must fetch cold, not poison");
  assert.ok(withSwapB.emails.has("newuser2@example.com"), "the NEW server's members must be enforced immediately");
  assert.ok(
    !withSwapB.emails.has("olduser@example.com"),
    "stale state from the previous registration of this slug must not survive deregistration — that is a lockout of the new server's users",
  );
});

test("process-wide (guardrail 27a): a second chunk's copy of the module serves the SAME cached members with zero plex.tv traffic", async () => {
  // Turbopack copies a lib module into every server chunk that imports it (the
  // proxy, page renders, /api/auth/me). A cache-busted import is that second
  // copy: it must see the first copy's cache, not start cold.
  fakeNow += 1 * MIN;
  const first = await getCachedPlexAllowlist();
  assert.ok(first, "the timeline left a good set cached");
  const identityBefore = identityCalls.length;
  const usersBefore = usersCalls.length;
  const otherSpecifier = "../src/lib/plex-membership.ts?chunk=proxy";
  const otherChunk: typeof import("../src/lib/plex-membership.ts") = await import(otherSpecifier);
  assert.notEqual(otherChunk.getCachedPlexAllowlist, getCachedPlexAllowlist, "a distinct module instance");
  const second = await otherChunk.getCachedPlexAllowlist();
  assert.equal(second, first, "the same composed members object, from the shared memo");
  assert.equal(usersCalls.length - usersBefore, 0, "no plex.tv/api/users call from the second copy");
  assert.equal(identityCalls.length - identityBefore, 0);
});

test("expirePlexMembershipCache: after an admin token change the next call keeps enforcing the old set and refetches at once, inside the TTL", async () => {
  const { expirePlexMembershipCache } = await import("../src/lib/plex-membership.ts");
  fakeNow += 1 * MIN;
  const before = await getCachedPlexAllowlist();
  assert.ok(before);
  const usersBefore = usersCalls.length;
  usersResponder = (call) => {
    const token = call.headers.get("x-plex-token");
    if (token === SWAP_B_TOKEN) return xmlResponse(usersXml([{ email: "after-rotation@example.com", machine: SWAP_B_MACHINE }]));
    if (token === REMOTE_TOKEN) throw new Error("the remote instance was not expired and is TTL-fresh");
    throw new Error(`unexpected plex.tv refetch for token ${token}`);
  };
  expirePlexMembershipCache("swap");
  const during = await getCachedPlexAllowlist();
  assert.ok(during?.emails.has("newuser2@example.com"), "the last-known set is still enforced while the refetch runs");
  await flushAsync();
  assert.equal(usersCalls.length - usersBefore, 1, "exactly one refetch, for the expired instance only");
  const after = await getCachedPlexAllowlist();
  assert.ok(after?.emails.has("after-rotation@example.com"), "the refetched set is enforced on the next call");
  assert.ok(!after?.emails.has("newuser2@example.com"));
});

test("an expire while a refetch is in flight discards that refetch's answer (read with the old token) and refetches with the new token", async () => {
  const { expirePlexMembershipCache } = await import("../src/lib/plex-membership.ts");
  fakeNow += 1 * MIN;
  const gate = deferred<Response>();
  usersResponder = (call) => {
    const token = call.headers.get("x-plex-token");
    if (token === SWAP_B_TOKEN) return gate.promise;
    if (token === "rotated-swap-token") return xmlResponse(usersXml([{ email: "fresh-token-user@example.com", machine: SWAP_B_MACHINE }]));
    throw new Error(`unexpected plex.tv refetch for token ${token}`);
  };
  expirePlexMembershipCache("swap");
  const usersBefore = usersCalls.length;
  const during = await getCachedPlexAllowlist();
  assert.ok(during?.emails.has("after-rotation@example.com"), "the last-known set is served while the refetch runs");
  for (let i = 0; i < 100 && usersCalls.length === usersBefore; i++) await flushAsync(1);
  assert.equal(usersCalls.length - usersBefore, 1, "the refetch with the old token is in flight");

  // The admin connects a new token while that fetch is still running.
  settings.plexSwapAdminToken = "rotated-swap-token";
  expirePlexMembershipCache("swap");
  gate.resolve(xmlResponse(usersXml([{ email: "old-token-user@example.com", machine: SWAP_B_MACHINE }])));
  await flushAsync();

  const next = await getCachedPlexAllowlist();
  assert.ok(next && !next.emails.has("old-token-user@example.com"), "the old token's answer must not be cached");
  await flushAsync();
  assert.equal(usersCalls.length - usersBefore, 2, "a second refetch, with the new token, ran at once");
  const after = await getCachedPlexAllowlist();
  assert.ok(after?.emails.has("fresh-token-user@example.com"));
  assert.ok(!after?.emails.has("old-token-user@example.com"));
});

test("removing the last friend: one confirmed-empty answer is served stale, a second in a row replaces the set", async () => {
  fakeNow += 31 * MIN; // past the TTL of both instances
  usersResponder = (call) => {
    const token = call.headers.get("x-plex-token");
    if (token === REMOTE_TOKEN) return xmlResponse(usersXml([{ email: "rfriend@example.com", machine: REMOTE_MACHINE }]));
    // The swap server still identifies itself, but nobody is shared on it.
    if (token === "rotated-swap-token") return xmlResponse(usersXml([]));
    throw new Error(`unexpected plex.tv refetch for token ${token}`);
  };
  const first = await getCachedPlexAllowlist();
  assert.ok(first?.emails.has("fresh-token-user@example.com"));
  await flushAsync();
  const afterOne = await getCachedPlexAllowlist();
  assert.ok(afterOne?.emails.has("fresh-token-user@example.com"), "a single empty answer must not shrink the set");

  fakeNow += 6 * MIN; // past the retry backoff
  await getCachedPlexAllowlist();
  await flushAsync();
  const afterTwo = await getCachedPlexAllowlist();
  assert.ok(afterTwo, "the call still enforces (never fails open here)");
  assert.ok(!afterTwo.emails.has("fresh-token-user@example.com"), "the unshared friend is no longer a member");
  assert.ok(afterTwo.emails.has("rfriend@example.com"), "the other server's members are untouched");
});

// ── getConfirmedPlexAllowlist: the read made before a cached miss revokes ───
// Fresh slugs ("home", "cabin") on the same module cache; the default instance
// stays configured and healthy throughout.

test("confirming read: an instance that cannot be re-read serves its last-known set — it never switches the lockout off for the healthy ones", async () => {
  const { getConfirmedPlexAllowlist } = await import("../src/lib/plex-membership.ts");
  fakeNow += 31 * MIN;
  settings.plexInstances = registryJson("home", "cabin");
  settings.plexHomeServerUrl = BRINE_URL;
  settings.plexHomeAdminToken = BRINE_TOKEN;
  settings.plexCabinServerUrl = TARDY_URL;
  settings.plexCabinAdminToken = TARDY_TOKEN;
  let homeFriends = ["x@example.com", "h@example.com"];
  let cabinUp = true;
  usersResponder = (call) => {
    const token = call.headers.get("x-plex-token");
    if (token === ADMIN_TOKEN) return xmlResponse(usersXml([{ email: "d@example.com", machine: MACHINE_ID }]));
    if (token === BRINE_TOKEN) return xmlResponse(usersXml(homeFriends.map((email) => ({ email, machine: BRINE_MACHINE }))));
    if (token === TARDY_TOKEN) {
      if (!cabinUp) return new Response("outage", { status: 503 });
      return xmlResponse(usersXml([{ email: "c@example.com", machine: TARDY_MACHINE }]));
    }
    throw new Error(`unexpected plex.tv token ${token}`);
  };
  const cabinReads = () => usersCalls.filter((c) => c.headers.get("x-plex-token") === TARDY_TOKEN).length;
  const warm = await getCachedPlexAllowlist();
  await flushAsync();
  assert.ok(warm?.emails.has("x@example.com") && warm.emails.has("c@example.com"));
  const setsReadAt = fakeNow;

  // The cabin server goes away; x is unshared from the home server.
  fakeNow += 31 * MIN;
  cabinUp = false;
  homeFriends = ["h@example.com"];
  const cabinDownAt = fakeNow;
  const forOldSession = await getConfirmedPlexAllowlist(setsReadAt - 60 * MIN);
  assert.ok(forOldSession, "one unreadable instance must not turn the whole answer into 'no opinion'");
  assert.ok(!forOldSession.emails.has("x@example.com"), "the unshared user is gone from the confirmed union");
  assert.ok(forOldSession.emails.has("h@example.com"), "the healthy instance's fresh set");
  assert.ok(forOldSession.emails.has("c@example.com"), "the unreadable instance's last-known set");
  const readsAfterFirst = cabinReads();

  // A session that signed in while the cabin server was already unreadable was
  // not vouched for by it: the last-known set answers, and the dead server is
  // not probed again inside its retry backoff.
  fakeNow += 2 * MIN;
  const forNewSession = await getConfirmedPlexAllowlist(fakeNow - 1 * MIN);
  assert.ok(forNewSession && !forNewSession.emails.has("x@example.com"));
  assert.equal(cabinReads(), readsAfterFirst, "no second read of the dead server one confirm window later");

  // A session that signed in between the cabin set's read and its first failed
  // read could have been shared there since: no opinion.
  assert.equal(await getConfirmedPlexAllowlist(cabinDownAt - 10 * MIN), null);

  // Settings blanked while the instance stays registered: same rule.
  fakeNow += 6 * MIN;
  delete settings.plexCabinAdminToken;
  const blanked = await getConfirmedPlexAllowlist(setsReadAt - 60 * MIN);
  assert.ok(blanked && blanked.emails.has("c@example.com") && !blanked.emails.has("x@example.com"));
});

test("confirming read: the two empty answers that shrink a set stay a retry backoff apart", async () => {
  const { getConfirmedPlexAllowlist } = await import("../src/lib/plex-membership.ts");
  fakeNow += 31 * MIN;
  settings.plexInstances = registryJson("home");
  // plex.tv answers the home server's list scoped and EMPTY (the server still
  // identifies itself) — a blip, or the last friend really removed.
  usersResponder = (call) => {
    const token = call.headers.get("x-plex-token");
    if (token === ADMIN_TOKEN) return xmlResponse(usersXml([{ email: "d@example.com", machine: MACHINE_ID }]));
    if (token === BRINE_TOKEN) return xmlResponse(usersXml([]));
    throw new Error(`unexpected plex.tv token ${token}`);
  };
  const homeReads = () => usersCalls.filter((c) => c.headers.get("x-plex-token") === BRINE_TOKEN).length;
  const before = homeReads();
  await getCachedPlexAllowlist(); // the TTL refresh gets the first empty answer
  await flushAsync();
  assert.equal(homeReads() - before, 1);

  // One confirm window later a cached miss asks for confirmation.
  fakeNow += 1 * MIN + 1_000;
  const soon = await getConfirmedPlexAllowlist(0);
  assert.equal(homeReads() - before, 1, "the second empty answer must not be read inside the retry backoff");
  assert.ok(soon?.emails.has("h@example.com"), "one empty answer never shrinks the set");

  fakeNow += 5 * MIN;
  const afterBackoff = await getConfirmedPlexAllowlist(0);
  assert.equal(homeReads() - before, 2);
  assert.ok(afterBackoff && !afterBackoff.emails.has("h@example.com"), "a second empty answer, a backoff later, does");
});

test("the server owner is a member by their plex.tv account id (read from the admin token), so a changed plex.tv email can't drop them; cached per token", async () => {
  const { getCachedPlexMembersByInstance, getPlexOwnerAccountId } = await import("../src/lib/plex-membership.ts");
  fakeNow += 31 * MIN;
  settings.plexInstances = registryJson("lodge");
  settings.plexLodgeServerUrl = LODGE_URL;
  settings.plexLodgeAdminToken = LODGE_TOKEN;
  settings.plexLodgeAdminEmail = "old-owner@example.com"; // stale: the owner moved address
  ownerResponder = (call) => {
    if (call.headers.get("x-plex-token") !== LODGE_TOKEN) throw new Error("owner read with the wrong token");
    return new Response(JSON.stringify({ id: 31337, email: "new-owner@example.com", username: "owner" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  usersResponder = (call) => {
    if (call.headers.get("x-plex-token") === LODGE_TOKEN) {
      return xmlResponse(usersXml([{ email: "lfriend@example.com", machine: LODGE_MACHINE }]));
    }
    throw new Error("unexpected plex.tv token");
  };
  const ownerReadsBefore = ownerCalls.length;

  const members = await getCachedPlexAllowlist();
  assert.ok(members, "a configured instance answers");
  assert.ok(members.ids.has("31337"), "the owner's immutable account id is in the set");
  assert.ok(members.emails.has("old-owner@example.com"), "the stored admin email still counts");
  assert.ok(members.emails.has("lfriend@example.com"));
  assert.ok((await getCachedPlexMembersByInstance())?.get("lodge")?.ids.has("31337"));
  assert.equal(ownerCalls.length - ownerReadsBefore, 1);

  // Cached per token: no second plex.tv read, and a never-logged token.
  assert.equal(await getPlexOwnerAccountId(LODGE_TOKEN), "31337");
  assert.equal(ownerCalls.length - ownerReadsBefore, 1, "the owner id is read once per token");
  assert.ok(!warns.some((w) => w.includes(LODGE_TOKEN)), "the admin token never reaches a log line");
});

test("a cold instance's empty answer must be confirmed by a second one, a backoff later, before a confirming read can revoke on it — any other answer in between starts over", async () => {
  const { getConfirmedPlexAllowlist } = await import("../src/lib/plex-membership.ts");
  fakeNow += 31 * MIN;
  settings.plexInstances = registryJson("quay");
  settings.plexQuayServerUrl = QUAY_URL;
  settings.plexQuayAdminToken = QUAY_TOKEN;
  settings.plexQuayAdminEmail = "QuayAdmin@Example.com";
  let quay: "empty" | "down" | "friend" = "empty";
  usersResponder = (call) => {
    const token = call.headers.get("x-plex-token");
    if (token === ADMIN_TOKEN) return xmlResponse(usersXml([{ email: "d@example.com", machine: MACHINE_ID }]));
    if (token === LODGE_TOKEN) return xmlResponse(usersXml([{ email: "lfriend@example.com", machine: LODGE_MACHINE }]));
    if (token === QUAY_TOKEN) {
      if (quay === "down") return new Response("outage", { status: 503 });
      if (quay === "friend") return xmlResponse(usersXml([{ email: "qfriend@example.com", machine: QUAY_MACHINE }]));
      return xmlResponse(usersXml([]));
    }
    throw new Error(`unexpected plex.tv token ${token}`);
  };

  // Fresh after a restart: plex.tv's one (possibly truncated) empty answer is
  // no confirmed set, so a friend's session is not revoked on it.
  assert.equal(await getConfirmedPlexAllowlist(0), null, "one cold empty answer must not revoke anyone");
  assert.equal(await getCachedPlexAllowlist(), null);

  // A failed read in between starts the count over.
  fakeNow += 6 * MIN;
  quay = "down";
  assert.equal(await getConfirmedPlexAllowlist(0), null);
  fakeNow += 6 * MIN;
  quay = "empty";
  assert.equal(await getConfirmedPlexAllowlist(0), null, "an empty answer after a failure is a first one again");

  // The second empty answer in a row, a backoff later: the owner-only set.
  fakeNow += 6 * MIN;
  const ownerOnly = await getConfirmedPlexAllowlist(0);
  assert.ok(ownerOnly && ownerOnly.emails.has("quayadmin@example.com"));
  assert.equal(ownerOnly.emails.has("qfriend@example.com"), false);

  // Warm: an empty answer is served stale, a non-empty one resets the count,
  // so the next lone empty answer is served stale again.
  fakeNow += 31 * MIN;
  quay = "friend";
  await getCachedPlexAllowlist();
  await flushAsync();
  assert.ok((await getCachedPlexAllowlist())?.emails.has("qfriend@example.com"));
  fakeNow += 31 * MIN;
  quay = "empty";
  await getCachedPlexAllowlist();
  await flushAsync();
  const afterOneEmpty = await getCachedPlexAllowlist();
  assert.ok(afterOneEmpty?.emails.has("qfriend@example.com"), "one empty answer after a non-empty one never shrinks the set");
});
