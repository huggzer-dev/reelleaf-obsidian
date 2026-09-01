"use strict";

const {
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  normalizePath,
  requestUrl,
} = require("obsidian");
const { createHash } = require("crypto");

const DEFAULT_API_BASE = "https://api.reelleaf.huggzer.cn";
const LEGACY_API_BASES = new Set(["https://39.105.78.150"]);
const AUTO_SYNC_INTERVAL_MS = 5 * 60 * 1000;
const SYNC_RETRY_DELAYS_MS = [1, 2, 5, 10, 30].map((minutes) => minutes * 60 * 1000);

function normalizeApiBase(value) {
  const normalized = String(value ?? "").trim();
  if (!normalized) throw new Error("backend address is required");
  const url = new URL(normalized);
  const isLoopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("backend address must not contain credentials, query, or fragment");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback)) {
    throw new Error("backend address must use HTTPS, except for local development");
  }
  if (url.pathname !== "/") {
    throw new Error("backend address must not contain a path");
  }
  return url.origin;
}

function sanitizeFileName(value) {
  const normalized = String(value ?? "")
    .normalize("NFKC")
    .replace(/[\u0000-\u001f\\/:*?"<>|#[\]^]/g, "-")
    .replace(/\s+/g, " ")
    .replace(/-+/g, "-")
    .replace(/^[ .-]+|[ .-]+$/g, "")
    .slice(0, 120);

  return normalized || "untitled";
}

async function ensureFolderPath(vault, folderPath) {
  const segments = normalizePath(folderPath).split("/").filter(Boolean);
  let currentPath = "";

  for (const segment of segments) {
    currentPath = normalizePath(currentPath ? `${currentPath}/${segment}` : segment);
    if (!vault.getFolderByPath(currentPath)) {
      await vault.createFolder(currentPath);
    }
  }
}

function shortIdentifier(value) {
  return sanitizeFileName(String(value ?? "")).slice(-12);
}

function frontmatterSource(content) {
  const frontmatter = String(content).match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  return frontmatter?.match(/^source:\s*(.+)$/m)?.[1]?.trim() || "";
}

async function isPreviouslyDeliveredNote(vault, file, content) {
  if (!file || typeof vault.read !== "function") return false;
  const existingContent = await vault.read(file);
  if (existingContent === content) return true;
  const existingSource = frontmatterSource(existingContent);
  return Boolean(existingSource) && existingSource === frontmatterSource(content);
}

async function writeCloudNoteSafely(vault, note, knownPath) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(note.date)) {
    throw new Error("note.date must use YYYY-MM-DD");
  }
  if (typeof note.content !== "string" || !note.content.trim()) {
    throw new Error("note.content must be a non-empty string");
  }
  if (!note.taskId || !note.cloudNoteId) {
    throw new Error("cloud note identifiers are required");
  }

  const folderPath = normalizePath(`映页/${note.date}`);
  await ensureFolderPath(vault, folderPath);

  if (knownPath) {
    const safeKnownPath = normalizePath(knownPath);
    if (!safeKnownPath.startsWith(`${folderPath}/`) || !safeKnownPath.endsWith(".md")) {
      throw new Error("known cloud note path is invalid");
    }
    if (vault.getFileByPath(safeKnownPath)) {
      return { status: "preserved", path: safeKnownPath };
    }
  }

  const title = sanitizeFileName(note.title);
  const taskSuffix = shortIdentifier(note.taskId);
  const cloudSuffix = shortIdentifier(note.cloudNoteId);
  const candidates = [
    `${title}.md`,
    `${title}-${taskSuffix}.md`,
    `${title}-${taskSuffix}-${cloudSuffix}.md`,
  ];

  const primaryPath = normalizePath(`${folderPath}/${candidates[0]}`);
  const primaryFile = vault.getFileByPath(primaryPath);
  if (await isPreviouslyDeliveredNote(vault, primaryFile, note.content)) {
    return { status: "preserved", path: primaryPath };
  }

  for (const fileName of candidates) {
    const notePath = normalizePath(`${folderPath}/${fileName}`);
    if (!vault.getFileByPath(notePath)) {
      await vault.create(notePath, note.content);
      return { status: "created", path: notePath };
    }
  }

  throw new Error("no safe cloud note path is available");
}

function bytesFrom(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Buffer.isBuffer(value)) return new Uint8Array(value);
  throw new Error("asset response must be binary");
}

function sha256Hex(value) {
  return createHash("sha256").update(Buffer.from(bytesFrom(value))).digest("hex");
}

function validateCloudAsset(asset) {
  const extensions = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp" };
  if (
    !asset || typeof asset.assetId !== "string" ||
    !Number.isInteger(asset.ordinal) || asset.ordinal < 1 || asset.ordinal > 20 ||
    !extensions[asset.mimeType] ||
    !Number.isInteger(asset.bytes) || asset.bytes < 1 || asset.bytes > 10 * 1024 * 1024 ||
    !/^[a-f0-9]{64}$/.test(asset.sha256)
  ) {
    throw new Error("cloud asset manifest is invalid");
  }
  return extensions[asset.mimeType];
}

async function writeCloudAssetsSafely(vault, cloudNoteId, assets, downloadAsset) {
  if (!Array.isArray(assets) || assets.length > 20) throw new Error("cloud assets are invalid");
  const folderPath = normalizePath(`映页/_attachments/${sanitizeFileName(cloudNoteId)}`);
  await ensureFolderPath(vault, folderPath);
  const assetPaths = {};
  for (const asset of assets) {
    const extension = validateCloudAsset(asset);
    const base = `${String(asset.ordinal).padStart(2, "0")}-${asset.sha256.slice(0, 8)}`;
    const candidates = [
      normalizePath(`${folderPath}/${base}${extension}`),
      normalizePath(`${folderPath}/${base}-${shortIdentifier(asset.assetId)}${extension}`),
    ];
    const body = bytesFrom(await downloadAsset(asset));
    if (body.byteLength !== asset.bytes || sha256Hex(body) !== asset.sha256) {
      throw new Error("cloud asset integrity check failed");
    }
    let selected = null;
    for (const candidate of candidates) {
      const existing = vault.getFileByPath(candidate);
      if (!existing) {
        await vault.createBinary(candidate, body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength));
        selected = candidate;
        break;
      }
      if (typeof vault.readBinary === "function") {
        const existingBody = await vault.readBinary(existing);
        if (sha256Hex(existingBody) === asset.sha256) {
          selected = candidate;
          break;
        }
      }
    }
    if (!selected) throw new Error("no safe cloud asset path is available");
    assetPaths[asset.assetId] = selected;
  }
  return assetPaths;
}

function rewriteCloudAssetReferences(markdown, assetPaths) {
  let result = String(markdown ?? "");
  for (const [assetId, path] of Object.entries(assetPaths)) {
    const escaped = assetId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    result = result.replace(new RegExp(`!\\[\\]\\(reelleaf-asset://${escaped}\\)`, "g"), `![[${path}]]`);
    result = result.replace(new RegExp(`reelleaf-asset://${escaped}`, "g"), path);
  }
  if (result.includes("reelleaf-asset://")) throw new Error("unresolved cloud asset reference");
  return result;
}

function isUnauthorizedRequestError(error) {
  const message = String(error?.message || error || "");
  return Number(error?.status) === 401 || /\bstatus(?: code)?[: ]+401\b/i.test(message);
}

class CloudInboxSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    void this.renderSettings();
  }

  async renderSettings() {
    const { containerEl } = this;
    containerEl.empty();
    const state = (await this.plugin.loadData()) || {};
    const bound = typeof state.installationId === "string" && typeof state.accessToken === "string";
    let apiBase = state.apiBase || DEFAULT_API_BASE;
    let bindingCode = "";

    containerEl.createEl("h2", { text: "映页（ReelLeaf）" });
    new Setting(containerEl)
      .setName("后端地址")
      .setDesc("正式服务必须使用 HTTPS；本地开发环境可使用 127.0.0.1。")
      .addText((text) => {
        text.setValue(apiBase).setDisabled(bound).onChange((value) => {
          apiBase = value;
        });
      });

    if (bound) {
      new Setting(containerEl)
        .setName("绑定状态")
        .setDesc("当前 Vault 已绑定。访问 token 仅保存在本地，不会显示。")
        .addButton((button) => {
          button.setButtonText("解除绑定").setWarning().onClick(async () => {
            try {
              await this.plugin.revokeBinding();
              this.display();
            } catch (error) {
              console.error("Plugin revocation failed", error instanceof Error ? error.message : "unknown error");
              new Notice("解除绑定失败，请检查后端服务后重试。");
            }
          });
        });
      return;
    }

    new Setting(containerEl)
      .setName("一次性绑定码")
      .setDesc("在微信中获取后粘贴到此处，格式为 XXXXXXXX-123456。")
      .addText((text) => {
        text.setPlaceholder("XXXXXXXX-123456").onChange((value) => {
          bindingCode = value;
        });
        text.inputEl.setAttribute("autocomplete", "off");
      });

    new Setting(containerEl)
      .setName("绑定微信身份")
      .setDesc("绑定码仅提交一次，不会保存到插件数据。")
      .addButton((button) => {
        button.setButtonText("绑定").setCta().onClick(async () => {
          try {
            await this.plugin.bindWithCode(apiBase, bindingCode);
            bindingCode = "";
            this.display();
          } catch (error) {
            console.error("Plugin binding failed", error instanceof Error ? error.message : "unknown error");
            new Notice("绑定失败，请检查绑定码和后端地址。");
          }
        });
      });
  }
}

module.exports = class ReelLeafPlugin extends Plugin {
  async onload() {
    this.syncInFlight = null;
    this.syncRetryIndex = 0;
    this.syncRetryTimer = null;

    if (typeof this.loadData === "function") {
      const state = (await this.loadData()) || {};
      if (LEGACY_API_BASES.has(state.apiBase)) {
        await this.saveData({ ...state, apiBase: DEFAULT_API_BASE });
      }
    }

    this.addSettingTab(new CloudInboxSettingTab(this.app, this));
    this.addCommand({
      id: "sync-cloud-inbox",
      name: "同步云端收件箱",
      callback: () => this.triggerCloudInboxSync({ notify: true, force: true }),
    });

    this.app.workspace.onLayoutReady(() => {
      void this.triggerCloudInboxSync({ force: true });
    });

    this.registerInterval(window.setInterval(() => {
      void this.triggerCloudInboxSync();
    }, AUTO_SYNC_INTERVAL_MS));
    this.registerDomEvent(window, "online", () => {
      void this.triggerCloudInboxSync({ force: true });
    });
  }

  onunload() {
    this.clearSyncRetry();
  }

  clearSyncRetry() {
    if (this.syncRetryTimer !== null) {
      window.clearTimeout(this.syncRetryTimer);
      this.syncRetryTimer = null;
    }
  }

  resetSyncRetry() {
    this.clearSyncRetry();
    this.syncRetryIndex = 0;
  }

  scheduleSyncRetry() {
    if (this.syncRetryTimer !== null) return;
    const delay = SYNC_RETRY_DELAYS_MS[Math.min(
      this.syncRetryIndex,
      SYNC_RETRY_DELAYS_MS.length - 1,
    )];
    this.syncRetryIndex = Math.min(
      this.syncRetryIndex + 1,
      SYNC_RETRY_DELAYS_MS.length - 1,
    );
    this.syncRetryTimer = window.setTimeout(() => {
      this.syncRetryTimer = null;
      void this.triggerCloudInboxSync({ force: true });
    }, delay);
  }

  async triggerCloudInboxSync({ notify = false, force = false } = {}) {
    if (force) this.clearSyncRetry();
    if (this.syncRetryTimer !== null) {
      return { ok: false, retryable: true, scheduled: true };
    }
    if (this.syncInFlight) return this.syncInFlight;

    const syncPromise = this.syncCloudInbox({ notify });
    this.syncInFlight = syncPromise;
    try {
      const result = await syncPromise;
      if (result.ok) {
        this.resetSyncRetry();
      } else if (result.retryable) {
        this.scheduleSyncRetry();
      }
      return result;
    } finally {
      if (this.syncInFlight === syncPromise) this.syncInFlight = null;
    }
  }

  async bindWithCode(apiBaseValue, bindingCodeValue) {
    const apiBase = normalizeApiBase(apiBaseValue);
    const bindingCode = String(bindingCodeValue ?? "").trim().toUpperCase();
    if (!/^[A-F0-9]{8}-\d{6}$/.test(bindingCode)) {
      throw new Error("binding code format is invalid");
    }

    const response = await requestUrl({
      url: `${apiBase}/api/plugin/bind`,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bindingCode }),
    });
    const installationId = response.json?.installationId;
    const accessToken = response.json?.accessToken;
    if (typeof installationId !== "string" || typeof accessToken !== "string") {
      throw new Error("binding response is invalid");
    }

    const state = (await this.loadData()) || {};
    await this.saveData({
      ...state,
      apiBase,
      installationId,
      accessToken,
      deliveries: state.deliveries && typeof state.deliveries === "object" ? state.deliveries : {},
    });
    new Notice("微信身份绑定成功。");
  }

  async revokeBinding() {
    const state = (await this.loadData()) || {};
    const apiBase = normalizeApiBase(state.apiBase || DEFAULT_API_BASE);
    if (typeof state.installationId !== "string" || typeof state.accessToken !== "string") {
      throw new Error("plugin is not bound");
    }

    try {
      await requestUrl({
        url: `${apiBase}/api/plugin/revoke`,
        method: "POST",
        headers: {
          Authorization: `Bearer ${state.accessToken}`,
          "X-Plugin-Installation-Id": state.installationId,
        },
      });
    } catch (error) {
      if (!isUnauthorizedRequestError(error)) throw error;
    }
    await this.clearLocalBinding(state.installationId, state.accessToken);
    new Notice("当前 Vault 已解除绑定。");
  }

  async clearLocalBinding(expectedInstallationId, expectedAccessToken) {
    const state = (await this.loadData()) || {};
    if (
      state.installationId !== expectedInstallationId ||
      state.accessToken !== expectedAccessToken
    ) {
      return false;
    }
    const nextState = { ...state };
    delete nextState.installationId;
    delete nextState.accessToken;
    await this.saveData(nextState);
    return true;
  }

  async syncCloudInbox({ notify = true } = {}) {
    let installationId;
    let accessToken;
    try {
      const state = (await this.loadData()) || {};
      const apiBase = normalizeApiBase(state.apiBase || DEFAULT_API_BASE);
      installationId = state.installationId;
      accessToken = state.accessToken;
      if (typeof installationId !== "string" || typeof accessToken !== "string") {
        if (notify) new Notice("请先在映页插件设置中完成账户绑定。");
        return { ok: false, retryable: false, reason: "not_bound" };
      }
      const headers = {
        Authorization: `Bearer ${accessToken}`,
        "X-Plugin-Installation-Id": installationId,
      };
      let created = 0;
      let preserved = 0;
      let synced = 0;
      const seenCloudNoteIds = new Set();
      state.deliveries = state.deliveries && typeof state.deliveries === "object" ? state.deliveries : {};
      while (true) {
        const response = await requestUrl({
          url: `${apiBase}/api/plugin/cloud-notes?status=ready&limit=25`,
          method: "GET",
          headers,
        });
        const notes = response.json?.notes;
        if (!Array.isArray(notes)) {
          throw new Error("cloud inbox response must contain notes");
        }
        for (const note of notes) {
        if (seenCloudNoteIds.has(note.cloudNoteId)) {
          throw new Error("cloud inbox returned a duplicate ready note after acknowledgement");
        }
        seenCloudNoteIds.add(note.cloudNoteId);
        if (
          typeof note.cloudNoteId !== "string" ||
          typeof note.taskId !== "string" ||
          typeof note.title !== "string" ||
          typeof note.markdown !== "string" ||
          (note.assets !== undefined && !Array.isArray(note.assets))
        ) {
          throw new Error("cloud note identifiers are invalid");
        }
        const deliveryKey = `note:${note.cloudNoteId}`;
        const savedDelivery = state.deliveries[deliveryKey];
        const assets = note.assets || [];
        const assetPaths = await writeCloudAssetsSafely(
          this.app.vault,
          note.cloudNoteId,
          assets,
          async (asset) => {
            const assetResponse = await requestUrl({
              url: `${apiBase}/api/plugin/cloud-assets/${encodeURIComponent(asset.assetId)}`,
              method: "GET",
              headers,
            });
            return assetResponse.arrayBuffer;
          },
        );
        const localMarkdown = rewriteCloudAssetReferences(note.markdown, assetPaths);
        const writeResult = await writeCloudNoteSafely(this.app.vault, {
          date: String(note.createdAt ?? "").slice(0, 10),
          title: note.title,
          content: localMarkdown,
          taskId: note.taskId,
          cloudNoteId: note.cloudNoteId,
        }, savedDelivery?.vaultPath);
        const acknowledgementResult = savedDelivery?.result || writeResult.status;
        state.deliveries[deliveryKey] = {
          vaultPath: writeResult.path,
          result: acknowledgementResult,
          assetPaths,
        };
        await this.saveData(state);
        await requestUrl({
          url: `${apiBase}/api/plugin/cloud-notes/${encodeURIComponent(note.cloudNoteId)}/synced`,
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            vaultPath: writeResult.path,
            assetPaths,
            result: acknowledgementResult,
          }),
        });
          writeResult.status === "created" ? created++ : preserved++;
          synced++;
        }
        if (notes.length < 25) break;
      }

      if (notify) {
        new Notice(synced ? `映页同步完成：新增 ${created} 篇，保留 ${preserved} 篇` : "映页云端收件箱暂无待同步笔记");
      }
      return { ok: true, retryable: false, synced, created, preserved };
    } catch (error) {
      if (isUnauthorizedRequestError(error)) {
        const cleared = await this.clearLocalBinding(installationId, accessToken);
        if (notify && cleared) {
          new Notice("当前 Vault 的绑定已失效，请在插件设置中重新绑定。");
        }
        return { ok: false, retryable: false, reason: "binding_revoked" };
      }
      console.error("Cloud inbox sync failed", error instanceof Error ? error.message : "unknown error");
      if (notify) {
        new Notice("云端收件箱同步失败，请检查网络与绑定状态后重试。");
      }
      return { ok: false, retryable: true, reason: "sync_failed" };
    }
  }
};
