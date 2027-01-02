// Admin result lines that must never turn green over a failure (a transient
// failure is never shown as empty or clean). The unit loader can't import
// .tsx, so these pins are structural:
//   - Download Queue: a report with instances that could not be read never
//     renders the "Nothing is downloading" success state;
//   - Library match check: the green "Nothing flagged" verdict needs every
//     source to have been read;
//   - Users → media-server Sync: a degraded run with no counted policy errors
//     says it stopped, never "0 could not be applied";
//   - Discord Sync Roles: an answer with failed role calls is not a success.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { functionBody, maskSource } from "./structural-pin-source-scan.mts";
import { CATALOGS } from "../src/lib/i18n/catalogs.ts";
import { LOCALES } from "../src/lib/i18n/locales.ts";

const read = (path: string) => maskSource(readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8"));

test("Download Queue: unread instances are checked before the green empty state", () => {
  const body = functionBody(read("components/admin/download-queue.tsx"), "function QueueEmpty(");
  const errorsAt = body.indexOf("report.errors.length > 0");
  const greenAt = body.indexOf("icon={CheckCircle2}");
  assert.ok(errorsAt > 0, "QueueEmpty reads report.errors");
  assert.ok(greenAt > errorsAt, "the success state comes after the unread check");
  const branch = body.slice(errorsAt, greenAt);
  assert.match(branch, /return/, "an unread instance returns its own state");
  assert.match(branch, /adminManage\.queue\.empty\.unreadTitle/);
  assert.match(branch, /adminManage\.queue\.empty\.partialTitle/);
  assert.match(branch, /report\.instances\.every/, "'none read' compares against every instance");
});

test("Library match check: the green verdict is gated on every source having been read", () => {
  const src = read("components/admin/library-match-check.tsx");
  // The verdict comes from matchEmptyVerdict (tests/library-match-check-fixes.test.mts
  // pins its order: unread sources, then truncated flags, before "clean").
  assert.match(src, /matchEmptyVerdict\(view\.flags\.length, unread\.length, report\.truncated\)/);
  assert.match(src, /cleanPartial: "adminManage\.library\.match\.cleanPartial"/);
  assert.match(src, /verdict === "clean" \? "var\(--ds-success\)" : "var\(--ds-fg-muted\)"/);
});

test("Users → Sync: a degraded run with no counted errors says it stopped", () => {
  const body = functionBody(read("components/admin/server-user-table.tsx"), "async function sync(");
  assert.match(body, /errors > 0 \? t\("adminManage\.serverUsers\.syncErrors"[^)]*\) : t\("adminManage\.serverUsers\.syncStopped"\)/);
  assert.doesNotMatch(body, /count: result\.data\.errors \?\? 0/);
});

test("Discord Sync Roles: failed role calls are not a success, and their count reaches the line", () => {
  const src = read("components/settings/forms/discord-bot-form.tsx");
  const at = src.indexOf('endpoint="/api/discord/sync-roles"');
  assert.ok(at > 0);
  const props = src.slice(at, src.indexOf("/>", at));
  assert.match(props, /succeeded=\{\(data\) => data\.error === undefined && \(data\.failed \?\? 0\) === 0\}/);
  assert.match(props, /settings\.form\.discord\.syncRolesFailed/);
  const reader = functionBody(src, "function readActionAnswer(");
  assert.match(reader, /typeof d\.failed === "number"/, "the answer's failed count is read");
  const button = functionBody(src, "function DiscordActionButton(");
  assert.match(button, /failMessage\?\.\(data\)/);
});

test("every new line has a translation in every locale", () => {
  const keys = [
    "adminManage.queue.empty.unreadTitle", "adminManage.queue.empty.unreadDescription",
    "adminManage.queue.empty.partialTitle", "adminManage.queue.empty.partialDescription",
    "adminManage.queue.empty.titleUnreadTitle", "adminManage.queue.empty.titleUnreadDescription",
    "adminManage.library.match.cleanPartial", "adminManage.library.fill.tmdbUnconfigured",
    "adminManage.serverUsers.syncStopped",
    "settings.form.discord.syncRolesFailed_one", "settings.form.discord.syncRolesFailed_other",
  ];
  for (const locale of LOCALES) for (const key of keys) assert.equal(typeof CATALOGS[locale][key], "string", `${locale} ${key}`);
});
