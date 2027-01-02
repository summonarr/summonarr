// Unit tests for the in-app notification row shaper (src/lib/notification-data.ts).
// Pure leaf — the single source of field-mapping shared by createInAppNotification
// (single create) and the request-notifications batch createMany.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildNotificationData } from "../src/lib/notification-data.ts";

test("carries through the base fields with the given userId", () => {
  const row = buildNotificationData("user-1", {
    type: "REQUEST_APPROVED",
    title: "Inception",
    body: "Your movie request was approved and is downloading.",
    tmdbId: 27205,
    mediaType: "MOVIE",
    posterPath: "/poster.jpg",
  });
  assert.equal(row.userId, "user-1");
  assert.equal(row.type, "REQUEST_APPROVED");
  assert.equal(row.title, "Inception");
  assert.equal(row.body, "Your movie request was approved and is downloading.");
  assert.equal(row.tmdbId, 27205);
  assert.equal(row.mediaType, "MOVIE");
  assert.equal(row.posterPath, "/poster.jpg");
});

test("mediaType normalizes to the MOVIE/TV enum or null", () => {
  assert.equal(buildNotificationData("u", { type: "T", title: "a", body: "b", mediaType: "MOVIE" }).mediaType, "MOVIE");
  assert.equal(buildNotificationData("u", { type: "T", title: "a", body: "b", mediaType: "TV" }).mediaType, "TV");
  // Anything else (garbage, lowercase, undefined, null) collapses to null so the
  // insert never violates the MediaType enum column.
  assert.equal(buildNotificationData("u", { type: "T", title: "a", body: "b", mediaType: "movie" }).mediaType, null);
  assert.equal(buildNotificationData("u", { type: "T", title: "a", body: "b", mediaType: "PERSON" }).mediaType, null);
  assert.equal(buildNotificationData("u", { type: "T", title: "a", body: "b", mediaType: null }).mediaType, null);
  assert.equal(buildNotificationData("u", { type: "T", title: "a", body: "b" }).mediaType, null);
});

test("title/body are capped to the VarChar(500)/VarChar(1000) column widths", () => {
  const longTitle = "x".repeat(600);
  const longBody = "y".repeat(1200);
  const row = buildNotificationData("u", { type: "ISSUE_REPLY", title: longTitle, body: longBody });
  assert.equal(row.title.length, 500);
  assert.equal(row.body.length, 1000);
});

test("optional tmdbId/posterPath default to null", () => {
  const row = buildNotificationData("u", { type: "ISSUE_RESOLVED", title: "a", body: "b" });
  assert.equal(row.tmdbId, null);
  assert.equal(row.posterPath, null);
});

test("falsy-but-present values pass through: tmdbId 0 stays 0, posterPath '' stays ''", () => {
  // Pins the `?? null` semantics. A plausible refactor to `|| null` would
  // silently coerce these falsy inputs to null — tmdbId: 0 is the only numeric
  // input that distinguishes the two operators.
  const row = buildNotificationData("u", {
    type: "REQUEST_APPROVED",
    title: "a",
    body: "b",
    tmdbId: 0,
    posterPath: "",
  });
  assert.equal(row.tmdbId, 0);
  assert.equal(row.posterPath, "");
});

test("a string holding half an emoji is stored well-formed: jsonb refuses a lone surrogate and the row would be lost", () => {
  const split = ("a".repeat(399) + "\u{1F600}").slice(0, 400);
  assert.ok(!split.isWellFormed(), "the fixture is broken text");
  const row = buildNotificationData("u", { type: "ISSUE_REPLY", title: "t", body: "b", data: { v: 1, author: "Paul", text: split } });
  assert.deepEqual(row.data, { v: 1, author: "Paul", text: "a".repeat(399) + "\ufffd" });
  const limit = { v: 1, count: 3, limit: 2, titles: "Dune" } as const;
  assert.deepEqual(buildNotificationData("u", { type: "STREAM_LIMIT", title: "t", body: "b", data: limit }).data, limit);
  assert.equal(buildNotificationData("u", { type: "T", title: "x".repeat(499) + "\u{1F600}", body: "b" }).title, "x".repeat(499));
});
