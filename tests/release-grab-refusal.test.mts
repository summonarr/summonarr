// A refused release grab (Radarr/Sonarr 409 on POST /api/v3/release) relays
// the arr's own reason. The request and issue "Pick release" routes are
// reachable by MANAGE_REQUESTS / MANAGE_ISSUES delegates, so for them the
// reason goes through the delegate scrubber (guardrail 5g): no URL, host,
// absolute path, media file name or the release's own title — and when nothing
// safe is left, the generic "no reason" text. The ADMIN-only title manager
// keeps the credential-masked reason.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);

const { ArrReleaseGrabError } = await import("../src/lib/arr.ts");
const { grabRefusalResponse } = await import("../src/lib/release-grab.ts");

const t = ((key: string, vars?: Record<string, unknown>) =>
  key === "apiUser.requests.releases.grabRefused" ? `refused: ${String(vars?.reason)}` : key) as Parameters<typeof grabRefusalResponse>[2];

const RELEASE_TITLE = "Some.Movie.2024.1080p.WEB-DL-GRP";
const LEAKY = JSON.stringify([
  { errorMessage: `qBittorrent at http://10.0.0.9:8080/api/v2 refused ${RELEASE_TITLE}: no space left in /downloads/complete/Some Movie` },
]);

async function errorOf(res: Response | null): Promise<string> {
  assert.ok(res, "a refusal answers");
  assert.equal(res!.status, 409);
  return ((await res!.json()) as { error: string }).error;
}

test("a delegate's 409 carries no URL, host, path or release title from the arr's reason", async () => {
  const err = new ArrReleaseGrabError(409, LEAKY);
  const text = await errorOf(grabRefusalResponse(err, "Radarr", t, { audience: "delegate", privateValues: [RELEASE_TITLE] }));
  for (const leak of ["http://", "10.0.0.9", "8080", "/downloads", "Some Movie", RELEASE_TITLE, "WEB-DL-GRP"]) {
    assert.ok(!text.includes(leak), `leaked ${leak}: ${text}`);
  }
  assert.match(text, /^refused: /);
  assert.ok(text.includes("refused"), "the arr's own words that are safe survive");
});

test("a delegate's 409 falls back to the generic reason when nothing safe remains", async () => {
  const err = new ArrReleaseGrabError(409, JSON.stringify([{ errorMessage: `${RELEASE_TITLE}.mkv` }]));
  const text = await errorOf(grabRefusalResponse(err, "Sonarr", t, { audience: "delegate", privateValues: [RELEASE_TITLE] }));
  assert.equal(text, "refused: apiAdmin.arr.noReason");
});

test("the ADMIN title manager keeps the arr's masked reason", async () => {
  const err = new ArrReleaseGrabError(409, JSON.stringify([{ errorMessage: "Indexer refused /downloads/x" }]));
  const text = await errorOf(grabRefusalResponse(err, "Radarr", t, { audience: "admin" }));
  assert.ok(text.includes("/downloads/x"));
});

test("a 404 from the grab POST stays a 410 'search again' for every audience", async () => {
  const err = new ArrReleaseGrabError(404, "");
  for (const who of [{ audience: "admin" as const }, { audience: "delegate" as const, privateValues: [] }]) {
    assert.equal(grabRefusalResponse(err, "Radarr", t, who)?.status, 410);
  }
});

test("the delegate-reachable release routes call grabRefusalResponse as a delegate, with the release title", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  for (const rel of ["src/app/api/requests/[id]/releases/route.ts", "src/app/api/issues/[id]/releases/route.ts"]) {
    const src = readFileSync(join(root, rel), "utf8");
    const calls = src.match(/grabRefusalResponse\([^;]*\);/g) ?? [];
    assert.equal(calls.length, 1, rel);
    assert.match(calls[0], /audience: "delegate", privateValues: \[picked\.title\]/, rel);
  }
});
