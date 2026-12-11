// extractLegacyExternalId (src/lib/plex-metadata.ts): a legacy thetvdb:// id is
// looked up in INT4 columns in one batched read, so an id that cannot be one
// must never leave the parser — it would fail the lookup for every show.
import { test } from "node:test";
import assert from "node:assert/strict";

const { extractLegacyExternalId } = await import("../src/lib/plex-metadata.ts");

test("a plain legacy tvdb or imdb guid is read as before", () => {
  assert.deepEqual(extractLegacyExternalId({ guid: "com.plexapp.agents.thetvdb://81189?lang=en" }), { tvdbId: 81189 });
  assert.deepEqual(extractLegacyExternalId({ guid: "com.plexapp.agents.thetvdb://2147483647" }), { tvdbId: 2147483647 });
  assert.deepEqual(extractLegacyExternalId({ guid: "com.plexapp.agents.imdb://tt0133093?lang=en" }), { imdbId: "tt0133093" });
});

test("a tvdb id past INT4, or too long to be an id at all, is not an id", () => {
  assert.equal(extractLegacyExternalId({ guid: "com.plexapp.agents.thetvdb://4000000000?lang=en" }), null);
  assert.equal(extractLegacyExternalId({ guid: "com.plexapp.agents.thetvdb://2147483648" }), null);
  assert.equal(extractLegacyExternalId({ guid: "com.plexapp.agents.thetvdb://123456789012345?lang=en" }), null, "never a 10-digit prefix of a longer run");
  assert.equal(extractLegacyExternalId({ guid: "com.plexapp.agents.thetvdb://0" }), null);
});

test("a modern Guid array still wins over the legacy string", () => {
  assert.equal(extractLegacyExternalId({ Guid: [{ id: "tvdb://81189" }], guid: "com.plexapp.agents.thetvdb://81189" }), null);
});
