// storedKeyWouldMoveServers: the settings PATCH refuses to carry a stored API
// key to a different server. See src/lib/settings-key-rebind.ts.

import test from "node:test";
import assert from "node:assert/strict";

import { storedKeyWouldMoveServers } from "../src/lib/settings-key-rebind.ts";

test("a new host with no new key would move the stored key", () => {
  assert.equal(storedKeyWouldMoveServers("http://radarr:7878", "https://evil.example", "k", undefined), true);
  assert.equal(storedKeyWouldMoveServers("http://radarr:7878", "http://radarr:7879", "k", ""), true);
  assert.equal(storedKeyWouldMoveServers("http://radarr:7878", "https://radarr:7878", "k", undefined), true);
});

test("the same server keeps the stored key", () => {
  assert.equal(storedKeyWouldMoveServers("http://radarr:7878", "http://radarr:7878/", "k", undefined), false);
  assert.equal(storedKeyWouldMoveServers("http://radarr:7878", "http://radarr:7878/radarr", "k", undefined), false);
});

test("a submitted key, no stored key, or no URL change is never refused", () => {
  assert.equal(storedKeyWouldMoveServers("http://a:1", "http://b:1", "k", "new"), false);
  assert.equal(storedKeyWouldMoveServers("http://a:1", "http://b:1", undefined, undefined), false);
  assert.equal(storedKeyWouldMoveServers("http://a:1", undefined, "k", undefined), false);
});

test("a stored key with no stored URL, or an unparsable URL, is refused", () => {
  assert.equal(storedKeyWouldMoveServers(undefined, "http://b:1", "k", undefined), true);
  assert.equal(storedKeyWouldMoveServers("not a url", "http://b:1", "k", undefined), true);
});
