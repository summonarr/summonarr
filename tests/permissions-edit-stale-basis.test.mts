// PATCH /api/admin/users/[id] replaces the whole permission mask, and the
// editor builds each change on the copy its page rendered. Without a check, a
// permission another admin removed since then came back with an unrelated
// click. The editor now names the mask its change was built on
// (`expectedPermissions`) and the route refuses the write (409) when the stored
// mask has moved on. Absent — an older client, the native app — is unchanged.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const { expectedPermissionsVerdict, presentUserPatchFields } = await import("../src/lib/admin-user-fields.ts");
const { KNOWN_MASK, Permission } = await import("../src/lib/permissions.ts");

const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");

test("the stored mask is compared with the one the change was built on", () => {
  const stored = Permission.REQUEST | Permission.REQUEST_MOVIE;
  assert.equal(expectedPermissionsVerdict(stored, undefined), "absent");
  assert.equal(expectedPermissionsVerdict(stored, stored.toString()), "match");
  // Another admin removed AUTO_APPROVE after this editor's page rendered.
  assert.equal(expectedPermissionsVerdict(stored, (stored | Permission.AUTO_APPROVE).toString()), "stale");
  assert.equal(expectedPermissionsVerdict(stored | Permission.AUTO_APPROVE, stored.toString()), "stale");
  for (const junk of [null, 7, "", "-1", "0x10", "1e3", "9".repeat(41), {}]) {
    assert.equal(expectedPermissionsVerdict(stored, junk), "invalid", String(junk));
  }
});

test("a bit no editor can show never makes a mask stale", () => {
  const unknown = (KNOWN_MASK + 1n) & ~KNOWN_MASK;
  assert.notEqual(unknown, 0n);
  assert.equal(expectedPermissionsVerdict(Permission.REQUEST | unknown, Permission.REQUEST.toString()), "match");
});

test("it rides beside `permissions` without counting as a second field", () => {
  assert.deepEqual(presentUserPatchFields({ permissions: "3", expectedPermissions: "1" }), ["permissions"]);
});

test("the route refuses a stale basis before any write and matches the mask in the write itself", () => {
  const route = read("src/app/api/admin/users/[id]/route.ts");
  const edit = route.slice(route.indexOf("async function editPermissions("), route.indexOf("async function editInstanceGrants("));
  assert.match(edit, /const basis = expectedPermissionsVerdict\(targetUser\.permissions, expected\);/);
  assert.match(edit, /if \(basis === "stale"\) return json\(\{ error: t\("apiAdmin\.users\.stateChanged"\) \}, 409\);/);
  assert.ok(edit.indexOf('basis === "stale"') < edit.indexOf("return commitField("), "refused before the write");
  assert.match(edit, /where: \{ id, role: targetUser\.role, \.\.\.\(basis === "match" \? \{ permissions: targetUser\.permissions \} : \{\}\) \}/);
  assert.match(route, /editPermissions\(ctx, body\.permissions, body\.expectedPermissions\)/);
});

test("the editor sends the mask the server last held with every permissions save", () => {
  const edits = read("src/components/admin/user-modals/use-permission-edits.ts");
  assert.match(edits, /await send\(\{ permissions: mask\.toString\(\), expectedPermissions: stored\.toString\(\) \}\);\s*if \(accepted\) stored = mask;/);
  // A refusal for a changed user re-reads the page when the editor closes.
  assert.match(edits, /if \(res\.kind === "http" && res\.status === 409\) \{\s*savedAny\.current = true;\s*if \(field === "permissions"\) staleMask\.current = true;/);
});
