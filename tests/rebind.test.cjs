"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function loadPlugin(requestUrl) {
  const source = fs.readFileSync(path.join(__dirname, "..", "main.js"), "utf8");
  const pluginModule = { exports: {} };

  class FakePlugin {}
  class FakePluginSettingTab {}
  vm.runInNewContext(source, {
    console: { error() {} },
    module: pluginModule,
    URL,
    require(id) {
      if (id === "crypto") return crypto;
      assert.equal(id, "obsidian");
      return {
        Notice: class FakeNotice {},
        Plugin: FakePlugin,
        PluginSettingTab: FakePluginSettingTab,
        Setting: class FakeSetting {},
        normalizePath: (value) => value,
        requestUrl,
      };
    },
  });
  return new pluginModule.exports();
}

test("clears a server-revoked binding so the Vault can bind again", async () => {
  const plugin = loadPlugin(async () => {
    throw Object.assign(new Error("Request failed, status 401"), { status: 401 });
  });
  let state = {
    apiBase: "http://127.0.0.1:8765",
    installationId: "installation-revoked",
    accessToken: crypto.randomBytes(24).toString("base64url"),
    deliveries: { "note:existing": { vaultPath: "映页/2026-08-09/existing.md" } },
  };
  plugin.loadData = async () => state;
  plugin.saveData = async (nextState) => {
    state = JSON.parse(JSON.stringify(nextState));
  };

  const result = await plugin.syncCloudInbox({ notify: false });

  assert.equal(result.ok, false);
  assert.equal(result.retryable, false);
  assert.equal(result.reason, "binding_revoked");
  assert.equal(state.installationId, undefined);
  assert.equal(state.accessToken, undefined);
  assert.deepEqual(state.deliveries, {
    "note:existing": { vaultPath: "映页/2026-08-09/existing.md" },
  });
});

test("keeps the local binding during a transient server failure", async () => {
  const plugin = loadPlugin(async () => {
    throw Object.assign(new Error("Request failed, status 503"), { status: 503 });
  });
  const installationId = "installation-transient";
  const accessToken = crypto.randomBytes(24).toString("base64url");
  let state = {
    apiBase: "http://127.0.0.1:8765",
    installationId,
    accessToken,
    deliveries: {},
  };
  plugin.loadData = async () => state;
  plugin.saveData = async (nextState) => {
    state = JSON.parse(JSON.stringify(nextState));
  };

  const result = await plugin.syncCloudInbox({ notify: false });

  assert.equal(result.ok, false);
  assert.equal(result.retryable, true);
  assert.equal(result.reason, "sync_failed");
  assert.equal(state.installationId, installationId);
  assert.equal(state.accessToken, accessToken);
});

