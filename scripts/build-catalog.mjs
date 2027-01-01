#!/usr/bin/env node
// Builds, validates, and optionally Ed25519-signs Kino plugin market `index.json` (Plan 105 schema = 1).
// Zero external dependencies: works on Node 20+ using only built-in modules.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  compareUtf8Bytes,
  computeKeyId,
  extractEd25519PublicKeyRaw,
  MAX_PACKAGE_BYTES,
  readCheckedSigningKeyPem,
  signBytesEd25519,
  validatePluginId,
  verifySignatureEd25519,
} from "./pack-kplugin.mjs";
import {
  compareChangelogSemverAsc,
  isPlaceholderReleaseNotes,
  MAX_RELEASE_NOTES_CHARS,
  sanitizeReleaseNotes,
} from "./plugin-changelog.mjs";
import crypto from "node:crypto";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_REPOSITORY_URL = "https://github.com/cilibang123/Kino-Plugins";
export const INDEX_SCHEMA_VERSION = 1;
export const MAX_INDEX_BYTES = 4 * 1024 * 1024;
export const MAX_SIG_BYTES = 4 * 1024;
export const MAX_ICON_BYTES = 256 * 1024;
// Domain separation prefix aligned with Kino 105-1 `MARKET_INDEX_SIGNATURE_DOMAIN`.
export const MARKET_INDEX_SIGNATURE_DOMAIN = Buffer.from("kino-plugin-market-index-v1\0", "utf8");

// Aligned with `crates/kino-plugin-contract/src/manifest.rs` (`is_reserved_id`).
export const RESERVED_OFFICIAL_IDS = Object.freeze(new Set(["bark", "telegram", "wecom", "webhook"]));

export function isReservedOfficialId(id) {
  return (
    typeof id === "string" &&
    (id === "kino" || id.startsWith("kino-") || id.startsWith("kino_") || RESERVED_OFFICIAL_IDS.has(id))
  );
}

// Aligned with Kino 105-1 `scripts/build-market-index.mjs` & `market/mod.rs`.
const ALLOWED_CATEGORIES = new Set([
  "notify",
  "subtitle",
  "media",
  "resource",
  "chart",
  "automation",
  "tools",
]);

// Strict snake_case aligned with `crates/kino-plugin-contract/src/extension.rs` & 105-1 `build-market-index.mjs`.
const ALLOWED_CAPABILITIES = new Set([
  "notify_channel",
  "online_channel",
  "scheduled_task",
  "segment_provider",
  "subtitle_provider",
  "danmaku_provider",
  "resource_source",
  "chart_source",
  "view",
]);

// Aligned with `crates/kino-plugin-contract/src/operations.rs` (`ALLOWED_HOST_OPERATIONS`).
const ALLOWED_HOST_OPERATIONS = new Set([
  // Coarse-grained Host API Scopes (Plan 106 Card 106-1', Plan 155 contract 3.5)
  "library:read",
  "library:read_assets",
  "library:write",
  "playback:issue_scoped_link",
  "subscriptions:read",
  "subscriptions:write",
  "organize:read",
  "organize:write",
  "diagnostics:read",
  "diagnostics:write",
  "p115:read",
  "p115:proxy",
  "p115:recyclebin",
  "p115:offline",
  "sources:read",
  "sources:pt",
  "notify:send",
  "ai:complete",
  "subtitles:read_text",
  "subtitles:write_text",
  // Narrow least-privilege operation names (strictly narrower than coarse scopes, Plan 111 P1-2)
  "sources.pt.list",
  "p115.accounts.list",
  "p115.recyclebin.list",
  "p115.offline.submit",
]);

const ALLOWED_PLATFORMS = new Set(["any", "wasm32-wasip2", "linux-x86_64", "linux-aarch64"]);
const ALLOWED_ENTRY_KEYS = new Set([
  "id",
  "name",
  "summary",
  "description",
  "category",
  "author",
  "homepage",
  "source",
  "license",
  "icon",
  "origin",
  "latest",
  "versions",
]);
const ALLOWED_ICON_KEYS = new Set(["url", "sha256", "size"]);
const ALLOWED_ICON_EXTENSIONS = Object.freeze([".png", ".webp", ".svg"]);
const ALLOWED_VERSION_KEYS = new Set([
  "version",
  "prerelease",
  "released_at",
  "yanked",
  "notes",
  "runtime",
  "protocol",
  "min_contract",
  "capabilities",
  "permissions_summary",
  "artifacts",
]);
const ALLOWED_PERM_KEYS = new Set(["network", "operations", "paths", "callbacks"]);
const ALLOWED_ARTIFACT_KEYS = new Set(["platform", "url", "sha256", "size"]);

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/;
const RFC3339_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const SLUG_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const STRIP_CONTROL_AND_BIDI_RE =
  /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

function countCodePoints(str) {
  let count = 0;
  for (const _ of str) {
    count += 1;
  }
  return count;
}

function sanitizeNotesUnbounded(raw) {
  let text = String(raw);
  if (text.startsWith("\uFEFF")) {
    text = text.slice(1);
  }
  text = text.replace(/\r\n?/g, "\n");
  text = text.replace(/\t/g, "  ");
  text = text.replace(STRIP_CONTROL_AND_BIDI_RE, "");
  text = text.replace(/\n{3,}/g, "\n\n");
  return text.trim();
}

const FORBIDDEN_RAW_KEY_FLAGS = new Set([
  "--signing-key",
  "--private-key",
  "--key",
  "--secret-key",
  "--signing-key-pem",
]);

export function parseSemver(raw) {
  if (typeof raw !== "string" || raw.length > 64) return null;
  const m = SEMVER_RE.exec(raw);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split(".") : [],
  };
}

export function compareSemverDesc(aRaw, bRaw) {
  const a = parseSemver(aRaw);
  const b = parseSemver(bRaw);
  if (!a || !b) return compareUtf8Bytes(bRaw, aRaw);
  if (a.major !== b.major) return b.major - a.major;
  if (a.minor !== b.minor) return b.minor - a.minor;
  if (a.patch !== b.patch) return b.patch - a.patch;
  // Release > prerelease
  if (a.prerelease.length === 0 && b.prerelease.length > 0) return -1;
  if (a.prerelease.length > 0 && b.prerelease.length === 0) return 1;
  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const ai = a.prerelease[i];
    const bi = b.prerelease[i];
    if (ai === undefined) return 1;
    if (bi === undefined) return -1;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const diff = Number(bi) - Number(ai);
      if (diff !== 0) return diff;
    } else if (aNum !== bNum) {
      // Numeric identifiers have lower precedence than non-numeric
      return aNum ? 1 : -1;
    } else {
      const diff = compareUtf8Bytes(bi, ai);
      if (diff !== 0) return diff;
    }
  }
  return 0;
}

function assertAllowedKeys(obj, allowedSet, context) {
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new Error(`${context}: 不允许的未知字段 "${key}"`);
    }
  }
}

function assertNonEmptyString(val, context, maxLen) {
  if (typeof val !== "string" || !val.trim()) {
    throw new Error(`${context}: 必须是非空字符串`);
  }
  if (maxLen !== undefined && val.length > maxLen) {
    throw new Error(`${context}: 长度 ${val.length} 超过上限 ${maxLen}`);
  }
}

function assertHttpsUrl(val, context, { requireImmutableKplugin = false } = {}) {
  if (typeof val !== "string") {
    throw new Error(`${context}: 必须是 HTTPS URL 字符串`);
  }
  let parsed;
  try {
    parsed = new URL(val);
  } catch {
    throw new Error(`${context}: 不是有效的 URL (${JSON.stringify(val)})`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`${context}: 必须使用 https:// 协议（实际为 ${parsed.protocol}）`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${context}: 不允许在 URL 中包含用户名或密码`);
  }
  if (!parsed.hostname) {
    throw new Error(`${context}: 缺少有效主机名`);
  }
  if (requireImmutableKplugin) {
    if (parsed.hash) {
      throw new Error(`${context}: 下载地址不允许包含 URL 片段 (#)`);
    }
    const decodedPath = decodeURIComponent(parsed.pathname);
    if (decodedPath.split("/").some((seg) => seg === ".." || seg === ".")) {
      throw new Error(`${context}: 下载地址路径不允许包含相对段 "." 或 ".."`);
    }
    if (!decodedPath.endsWith(".kplugin")) {
      throw new Error(`${context}: 插件包下载地址必须指向 .kplugin 文件`);
    }
    if (/\/releases\/latest(?:\/|$)/i.test(decodedPath) || /\/latest\.kplugin$/i.test(decodedPath)) {
      throw new Error(`${context}: 必须使用不可变的版本化 Release 地址，禁止使用可覆盖的 latest 链接`);
    }
  }
}

function assertRfc3339(val, context) {
  if (typeof val !== "string" || !RFC3339_RE.test(val) || Number.isNaN(Date.parse(val))) {
    throw new Error(`${context}: 必须是合法的 RFC 3339 时间戳（例如 2026-12-08T12:00:00Z）`);
  }
}

export function validatePluginEntry(entry, filename, { allowOfficial = false } = {}) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error(`${filename}: 顶层必须是 JSON 对象`);
  }
  assertAllowedKeys(entry, ALLOWED_ENTRY_KEYS, filename);

  if (typeof entry.id !== "string") {
    throw new Error(`${filename}: 缺少字符串字段 id`);
  }
  try {
    validatePluginId(entry.id);
  } catch (err) {
    throw new Error(`${filename}: ${err.message}`);
  }
  if (filename !== `${entry.id}.json`) {
    throw new Error(`${filename}: 文件名必须严格等于 "${entry.id}.json"`);
  }

  if (entry.origin !== "official" && entry.origin !== "community") {
    throw new Error(`${filename}: origin 必须是 "official" 或 "community"`);
  }
  const reserved = isReservedOfficialId(entry.id);
  if (entry.origin === "community" && reserved) {
    throw new Error(
      `${filename}: 社区条目严禁冒用官方保留 ID "${entry.id}"（kino / kino-* / kino_* / bark / telegram / wecom / webhook）`,
    );
  }
  if ((entry.origin === "official" || reserved) && !allowOfficial) {
    throw new Error(
      `${filename}: 官方条目或官方保留 ID "${entry.id}" 在社区校验模式下被禁止（官方发布请传 --allow-official）`,
    );
  }

  assertNonEmptyString(entry.name, `${filename}: name`, 80);
  assertNonEmptyString(entry.summary, `${filename}: summary`, 160);
  assertNonEmptyString(entry.description, `${filename}: description`, 2000);
  if (typeof entry.category !== "string" || !ALLOWED_CATEGORIES.has(entry.category)) {
    throw new Error(
      `${filename}: category 无效（${JSON.stringify(entry.category)}），可选: ${[...ALLOWED_CATEGORIES].join(", ")}`,
    );
  }
  assertNonEmptyString(entry.author, `${filename}: author`, 80);

  if (entry.homepage !== null) {
    assertHttpsUrl(entry.homepage, `${filename}: homepage`);
  }
  if (entry.source !== undefined && entry.source !== null) {
    assertHttpsUrl(entry.source, `${filename}: source`);
  }
  if (entry.license !== undefined) {
    assertNonEmptyString(entry.license, `${filename}: license`, 80);
  }

  let normalizedIcon = null;
  if (entry.icon !== undefined && entry.icon !== null) {
    const iconCtx = `${filename}: icon`;
    if (typeof entry.icon !== "object" || Array.isArray(entry.icon)) {
      throw new Error(`${iconCtx} 必须是对象或 null`);
    }
    assertAllowedKeys(entry.icon, ALLOWED_ICON_KEYS, iconCtx);
    assertHttpsUrl(entry.icon.url, `${iconCtx}.url`);
    const iconPath = new URL(entry.icon.url).pathname.toLowerCase();
    const iconSegments = decodeURIComponent(iconPath).split("/");
    if (iconSegments.some((seg) => seg === "." || seg === "..")) {
      throw new Error(`${iconCtx}.url 不允许包含相对路径段 "." 或 ".."`);
    }
    if (!ALLOWED_ICON_EXTENSIONS.some((ext) => iconPath.endsWith(ext))) {
      throw new Error(`${iconCtx}.url 必须指向 .png / .webp / .svg 图标文件`);
    }
    if (typeof entry.icon.sha256 !== "string" || !SHA256_RE.test(entry.icon.sha256)) {
      throw new Error(`${iconCtx}.sha256 必须是 64 位小写十六进制 SHA-256`);
    }
    if (!Number.isInteger(entry.icon.size) || entry.icon.size < 1 || entry.icon.size > MAX_ICON_BYTES) {
      throw new Error(`${iconCtx}.size 必须是 1 ~ ${MAX_ICON_BYTES} 之间的整数（≤ 256 KiB）`);
    }
    normalizedIcon = {
      url: entry.icon.url,
      sha256: entry.icon.sha256,
      size: entry.icon.size,
    };
  }

  if (!parseSemver(entry.latest)) {
    throw new Error(`${filename}: latest (${JSON.stringify(entry.latest)}) 不是合法的 SemVer`);
  }
  if (!Array.isArray(entry.versions) || entry.versions.length === 0) {
    throw new Error(`${filename}: versions 必须是非空数组`);
  }

  const seenVersions = new Set();
  const normalizedVersions = [];

  for (let i = 0; i < entry.versions.length; i += 1) {
    const v = entry.versions[i];
    const ctx = `${filename}: versions[${i}]`;
    if (!v || typeof v !== "object" || Array.isArray(v)) {
      throw new Error(`${ctx}: 必须是对象`);
    }
    assertAllowedKeys(v, ALLOWED_VERSION_KEYS, ctx);

    const parsedVer = parseSemver(v.version);
    if (!parsedVer) {
      throw new Error(`${ctx}.version (${JSON.stringify(v.version)}) 不是合法的 SemVer（不支持 +build）`);
    }
    if (seenVersions.has(v.version)) {
      throw new Error(`${filename}: 存在重复版本号 "${v.version}"`);
    }
    seenVersions.add(v.version);

    if (i > 0) {
      const prevVersion = entry.versions[i - 1].version;
      const cmp = compareChangelogSemverAsc(prevVersion, v.version);
      if (cmp === 0) {
        throw new Error(`${filename}: 存在重复 SemVer 优先级版本 "${prevVersion}" 与 "${v.version}"`);
      }
      if (cmp < 0) {
        throw new Error(
          `${filename}: versions 未按 SemVer 严格降序排列（"${prevVersion}" 出现在 "${v.version}" 之前）`,
        );
      }
    }

    if (typeof v.prerelease !== "boolean") {
      throw new Error(`${ctx}.prerelease 必须是布尔值`);
    }
    const hasPrereleaseTag = parsedVer.prerelease.length > 0;
    if (hasPrereleaseTag !== v.prerelease) {
      throw new Error(
        `${ctx}: version "${v.version}" 与 prerelease=${v.prerelease} 不一致`,
      );
    }

    assertRfc3339(v.released_at, `${ctx}.released_at`);
    if (v.yanked !== null && (typeof v.yanked !== "string" || !v.yanked.trim() || v.yanked.length > 300)) {
      throw new Error(`${ctx}.yanked 必须是 null 或不超过 300 字的非空撤回原因`);
    }
    if (typeof v.notes !== "string") {
      throw new Error(`${ctx}.notes 必须是字符串（≤ ${MAX_RELEASE_NOTES_CHARS} 字符）`);
    }
    const cleanedUnbounded = sanitizeNotesUnbounded(v.notes);
    const notesCharCount = countCodePoints(cleanedUnbounded);
    if (notesCharCount > MAX_RELEASE_NOTES_CHARS) {
      throw new Error(
        `${ctx}.notes 清洗后长度为 ${notesCharCount} 个 Unicode 字符，超过上限 ${MAX_RELEASE_NOTES_CHARS} 字符`,
      );
    }
    const cleanedNotes = sanitizeReleaseNotes(v.notes);
    if (v.yanked === null) {
      if (notesCharCount === 0) {
        throw new Error(`${ctx}.notes 不能为空（非撤回版本必须提供 1..=${MAX_RELEASE_NOTES_CHARS} 字符的有效更新说明）`);
      }
      if (isPlaceholderReleaseNotes(cleanedNotes)) {
        throw new Error(
          `${ctx}.notes 不能使用占位词（如 TODO / TBD / N/A / ... / 无 / 待补充 / Official release）`,
        );
      }
    }
    if (v.runtime !== "wasm" && v.runtime !== "exec") {
      throw new Error(`${ctx}.runtime 必须是 "wasm" 或 "exec"`);
    }
    if (v.protocol !== undefined) {
      if (v.runtime === "wasm") {
        throw new Error(`${ctx}.protocol 仅适用于 runtime = "exec"`);
      }
      if (v.protocol !== "kprc") {
        throw new Error(`${ctx}.protocol 仅支持 "kprc"（oneshot 已在 2.0 合同中移除）`);
      }
    }
    if (v.min_contract !== undefined) {
      assertNonEmptyString(v.min_contract, `${ctx}.min_contract`, 32);
    }

    if (!Array.isArray(v.capabilities) || v.capabilities.length === 0) {
      throw new Error(`${ctx}.capabilities 必须是非空数组`);
    }
    const capSet = new Set();
    for (const cap of v.capabilities) {
      if (typeof cap !== "string" || !ALLOWED_CAPABILITIES.has(cap)) {
        const snakeHint =
          typeof cap === "string" && ALLOWED_CAPABILITIES.has(cap.replaceAll("-", "_"))
            ? `（请改用 snake_case: "${cap.replaceAll("-", "_")}"）`
            : "";
        throw new Error(`${ctx}.capabilities 包含未知能力: ${JSON.stringify(cap)}${snakeHint}`);
      }
      if (capSet.has(cap)) {
        throw new Error(`${ctx}.capabilities 包含重复项: ${cap}`);
      }
      capSet.add(cap);
    }

    const ps = v.permissions_summary;
    const psCtx = `${ctx}.permissions_summary`;
    if (!ps || typeof ps !== "object" || Array.isArray(ps)) {
      throw new Error(`${psCtx} 必须是对象`);
    }
    assertAllowedKeys(ps, ALLOWED_PERM_KEYS, psCtx);
    if (typeof ps.network !== "boolean") {
      throw new Error(`${psCtx}.network 必须是布尔值`);
    }
    if (!Array.isArray(ps.operations)) {
      throw new Error(`${psCtx}.operations 必须是数组`);
    }
    const opSet = new Set();
    for (const op of ps.operations) {
      if (typeof op !== "string" || !ALLOWED_HOST_OPERATIONS.has(op)) {
        throw new Error(`${psCtx}.operations 包含未知宿主操作: ${JSON.stringify(op)}`);
      }
      if (opSet.has(op)) throw new Error(`${psCtx}.operations 包含重复项: ${op}`);
      opSet.add(op);
    }
    if (!Array.isArray(ps.paths) || ps.paths.length > 64) {
      throw new Error(`${psCtx}.paths 必须是数组（≤ 64 项）`);
    }
    const pathSet = new Set();
    for (const p of ps.paths) {
      if (typeof p !== "string" || !p.trim() || p.length > 256) {
        throw new Error(`${psCtx}.paths 条目必须是非空字符串（≤ 256 字符）`);
      }
      if (pathSet.has(p)) throw new Error(`${psCtx}.paths 包含重复项: ${p}`);
      pathSet.add(p);
    }
    if (!Array.isArray(ps.callbacks) || ps.callbacks.length > 16) {
      throw new Error(`${psCtx}.callbacks 必须是数组（≤ 16 项）`);
    }
    const cbSet = new Set();
    for (const cb of ps.callbacks) {
      if (typeof cb !== "string" || !SLUG_RE.test(cb)) {
        throw new Error(`${psCtx}.callbacks 条目必须是合法端点标识: ${JSON.stringify(cb)}`);
      }
      if (cbSet.has(cb)) throw new Error(`${psCtx}.callbacks 包含重复项: ${cb}`);
      cbSet.add(cb);
    }

    if (!Array.isArray(v.artifacts) || v.artifacts.length === 0) {
      throw new Error(`${ctx}.artifacts 必须至少包含一个产物`);
    }
    const platformSet = new Set();
    const normalizedArtifacts = [];
    for (let j = 0; j < v.artifacts.length; j += 1) {
      const art = v.artifacts[j];
      const artCtx = `${ctx}.artifacts[${j}]`;
      if (!art || typeof art !== "object" || Array.isArray(art)) {
        throw new Error(`${artCtx} 必须是对象`);
      }
      assertAllowedKeys(art, ALLOWED_ARTIFACT_KEYS, artCtx);
      if (typeof art.platform !== "string" || !ALLOWED_PLATFORMS.has(art.platform)) {
        throw new Error(
          `${artCtx}.platform 无效（${JSON.stringify(art.platform)}），仅支持 any / wasm32-wasip2 / linux-x86_64 / linux-aarch64`,
        );
      }
      if (v.runtime === "wasm" && art.platform !== "any" && art.platform !== "wasm32-wasip2") {
        throw new Error(`${artCtx}.platform: wasm 运行时插件仅允许 platform = "any" 或 "wasm32-wasip2"`);
      }
      if (v.runtime === "exec" && art.platform !== "linux-x86_64" && art.platform !== "linux-aarch64") {
        throw new Error(
          `${artCtx}.platform: exec 运行时插件仅允许 platform = "linux-x86_64" 或 "linux-aarch64"（不允许 ${JSON.stringify(art.platform)}）`,
        );
      }
      if (platformSet.has(art.platform)) {
        throw new Error(`${ctx}.artifacts 存在重复平台: ${art.platform}`);
      }
      platformSet.add(art.platform);

      assertHttpsUrl(art.url, `${artCtx}.url`, { requireImmutableKplugin: true });
      if (typeof art.sha256 !== "string" || !SHA256_RE.test(art.sha256)) {
        throw new Error(`${artCtx}.sha256 必须是 64 位小写十六进制 SHA-256`);
      }
      if (!Number.isInteger(art.size) || art.size < 1 || art.size > MAX_PACKAGE_BYTES) {
        throw new Error(
          `${artCtx}.size 必须是 1 ~ ${MAX_PACKAGE_BYTES} 之间的整数（≤ 50 MiB）`,
        );
      }
      normalizedArtifacts.push({
        platform: art.platform,
        url: art.url,
        sha256: art.sha256,
        size: art.size,
      });
    }
    normalizedArtifacts.sort((a, b) => compareUtf8Bytes(a.platform, b.platform));

    const normVer = {
      version: v.version,
      prerelease: v.prerelease,
      released_at: v.released_at,
      yanked: v.yanked,
      notes: cleanedNotes,
      runtime: v.runtime,
      ...(v.protocol !== undefined ? { protocol: v.protocol } : {}),
      ...(v.min_contract !== undefined ? { min_contract: v.min_contract } : {}),
      capabilities: [...capSet].sort(compareUtf8Bytes),
      permissions_summary: {
        network: ps.network,
        operations: [...opSet].sort(compareUtf8Bytes),
        paths: [...pathSet].sort(compareUtf8Bytes),
        callbacks: [...cbSet].sort(compareUtf8Bytes),
      },
      artifacts: normalizedArtifacts,
    };
    normalizedVersions.push(normVer);
  }

  const latestEntry = normalizedVersions.find((v) => v.version === entry.latest);
  if (!latestEntry) {
    throw new Error(`${filename}: latest "${entry.latest}" 不在 versions 列表中`);
  }
  if (latestEntry.yanked !== null) {
    throw new Error(`${filename}: latest "${entry.latest}" 已被标记为 yanked，必须指向未撤回版本`);
  }

  normalizedVersions.sort((a, b) => compareSemverDesc(a.version, b.version));

  return {
    id: entry.id,
    name: entry.name,
    summary: entry.summary,
    description: entry.description,
    category: entry.category,
    author: entry.author,
    homepage: entry.homepage,
    ...(entry.source !== undefined ? { source: entry.source } : {}),
    ...(entry.license !== undefined ? { license: entry.license } : {}),
    ...(normalizedIcon !== null ? { icon: normalizedIcon } : {}),
    origin: entry.origin,
    latest: entry.latest,
    versions: normalizedVersions,
  };
}

function nowUtcRfc3339() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function stablePluginContentJson(doc) {
  return JSON.stringify({
    schema: doc.schema,
    signed: doc.signed,
    key_id: doc.key_id,
    repository: doc.repository,
    plugins: doc.plugins,
  });
}

export function buildCatalog(options = {}) {
  const pluginsDir = path.resolve(options.pluginsDir ?? path.join(REPO_ROOT, "plugins"));
  const outPath = path.resolve(options.out ?? path.join(REPO_ROOT, "index.json"));
  const sigOutPath = path.resolve(options.sigOut ?? `${outPath}.sig`);
  const repository = options.repository ?? DEFAULT_REPOSITORY_URL;
  const allowOfficial = Boolean(options.allowOfficial);
  const checkOnly = Boolean(options.check);

  const filenames = existsSync(pluginsDir)
    ? readdirSync(pluginsDir)
        .filter((name) => name.endsWith(".json"))
        .sort(compareUtf8Bytes)
    : [];

  const plugins = [];
  const seenIds = new Set();
  for (const filename of filenames) {
    const raw = readFileSync(path.join(pluginsDir, filename), "utf8");
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`${filename}: JSON 解析失败: ${err.message}`);
    }
    const validated = validatePluginEntry(parsed, filename, { allowOfficial });
    if (seenIds.has(validated.id)) {
      throw new Error(`${filename}: 插件 ID 重复 (${validated.id})`);
    }
    seenIds.add(validated.id);
    plugins.push(validated);
  }
  plugins.sort((a, b) => compareUtf8Bytes(a.id, b.id));

  let signingPem = null;
  let keyId = null;
  if (options.signingKeyFile) {
    signingPem = readCheckedSigningKeyPem(options.signingKeyFile);
    const privKey = crypto.createPrivateKey(signingPem);
    keyId = computeKeyId(extractEd25519PublicKeyRaw(privKey));
  }

  let existingDoc = null;
  let existingRaw = null;
  if (existsSync(outPath)) {
    existingRaw = readFileSync(outPath, "utf8");
    try {
      existingDoc = JSON.parse(existingRaw);
    } catch {
      existingDoc = null;
    }
  }

  if (checkOnly) {
    if (!existingDoc || existingRaw === null) {
      throw new Error(`--check 失败：找不到现有索引文件 ${outPath}，请先运行 node scripts/build-catalog.mjs`);
    }
    assertRfc3339(existingDoc.generated_at, `${path.basename(outPath)}.generated_at`);
    const expectedSigned = signingPem ? true : Boolean(existingDoc.signed);
    const expectedKeyId = signingPem
      ? keyId
      : expectedSigned
        ? existingDoc.key_id
        : null;
    if (expectedSigned && (typeof expectedKeyId !== "string" || !/^[a-f0-9]{16}$/.test(expectedKeyId))) {
      throw new Error("--check 失败：index.json 声明 signed=true 但 key_id 无效");
    }
    const expectedDoc = {
      schema: INDEX_SCHEMA_VERSION,
      generated_at: existingDoc.generated_at,
      signed: expectedSigned,
      key_id: expectedKeyId,
      repository,
      plugins,
    };
    const expectedRaw = `${JSON.stringify(expectedDoc, null, 2)}\n`;
    if (Buffer.byteLength(existingRaw, "utf8") > MAX_INDEX_BYTES) {
      throw new Error(`--check 失败：index.json 大小超过宿主上限 ${MAX_INDEX_BYTES} 字节（4 MiB）`);
    }
    if (existingRaw !== expectedRaw) {
      throw new Error(
        `--check 失败：${outPath} 与 plugins/*.json 生成结果不一致，请重新运行 node scripts/build-catalog.mjs 并提交更新`,
      );
    }
    if (expectedSigned) {
      if (!existsSync(sigOutPath)) {
        throw new Error(`--check 失败：index.json 声明 signed=true 但缺少签名文件 ${sigOutPath}`);
      }
      const sigRaw = readFileSync(sigOutPath);
      if (sigRaw.length > MAX_SIG_BYTES) {
        throw new Error(`--check 失败：index.json.sig 大小超过宿主上限 ${MAX_SIG_BYTES} 字节（4 KiB）`);
      }
      if (options.verifyKeyFile) {
        const pubPem = readFileSync(path.resolve(options.verifyKeyFile));
        verifySignatureEd25519(
          Buffer.from(existingRaw, "utf8"),
          sigRaw,
          pubPem,
          MARKET_INDEX_SIGNATURE_DOMAIN,
        );
      } else {
        const parsedSig = JSON.parse(sigRaw.toString("utf8"));
        const sigKeys = Object.keys(parsedSig ?? {}).sort();
        if (
          !parsedSig ||
          typeof parsedSig !== "object" ||
          Array.isArray(parsedSig) ||
          sigKeys.length !== 2 ||
          sigKeys[0] !== "key_id" ||
          sigKeys[1] !== "signature"
        ) {
          throw new Error('--check 失败：index.json.sig 只能包含 "key_id" 与 "signature" 两个字段');
        }
        if (parsedSig.key_id !== expectedKeyId || typeof parsedSig.signature !== "string") {
          throw new Error("--check 失败：index.json.sig 格式或 key_id 与 index.json 不一致");
        }
        if (Buffer.from(parsedSig.signature, "base64").length !== 64) {
          throw new Error("--check 失败：index.json.sig 中的 Ed25519 签名长度不为 64 字节");
        }
      }
    }
    return {
      pluginCount: plugins.length,
      outPath,
      sigOutPath: expectedSigned ? sigOutPath : null,
      signed: expectedSigned,
      keyId: expectedKeyId,
      generatedAt: existingDoc.generated_at,
    };
  }

  let generatedAt = options.generatedAt ?? null;
  if (generatedAt !== null) {
    assertRfc3339(generatedAt, "--generated-at");
  } else {
    const candidate = {
      schema: INDEX_SCHEMA_VERSION,
      signed: Boolean(signingPem),
      key_id: keyId,
      repository,
      plugins,
    };
    if (
      existingDoc &&
      typeof existingDoc.generated_at === "string" &&
      RFC3339_RE.test(existingDoc.generated_at) &&
      stablePluginContentJson(existingDoc) === stablePluginContentJson(candidate)
    ) {
      // Preserve timestamp when catalog content & signing metadata are unchanged (deterministic rebuilds).
      generatedAt = existingDoc.generated_at;
    } else {
      generatedAt = nowUtcRfc3339();
    }
  }

  const indexDoc = {
    schema: INDEX_SCHEMA_VERSION,
    generated_at: generatedAt,
    signed: Boolean(signingPem),
    key_id: keyId,
    repository,
    plugins,
  };
  const indexBytes = Buffer.from(`${JSON.stringify(indexDoc, null, 2)}\n`, "utf8");
  if (indexBytes.length > MAX_INDEX_BYTES) {
    throw new Error(`生成的 index.json 大小 ${indexBytes.length} 超过宿主上限 ${MAX_INDEX_BYTES} 字节（4 MiB）`);
  }
  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, indexBytes);

  let wroteSigPath = null;
  if (signingPem) {
    const signed = signBytesEd25519(indexBytes, signingPem, MARKET_INDEX_SIGNATURE_DOMAIN);
    if (signed.signatureJson.length > MAX_SIG_BYTES) {
      throw new Error(`生成的 index.json.sig 大小超过上限 ${MAX_SIG_BYTES} 字节（4 KiB）`);
    }
    mkdirSync(path.dirname(sigOutPath), { recursive: true });
    writeFileSync(sigOutPath, signed.signatureJson);
    wroteSigPath = sigOutPath;
  } else {
    // Prevent stale detached signatures from lingering after an unsigned rebuild.
    rmSync(sigOutPath, { force: true });
  }

  return {
    pluginCount: plugins.length,
    outPath,
    sigOutPath: wroteSigPath,
    signed: Boolean(signingPem),
    keyId,
    generatedAt,
  };
}

export function parseCliArgs(argv) {
  const opts = {
    pluginsDir: null,
    out: null,
    sigOut: null,
    signingKeyFile: null,
    verifyKeyFile: null,
    generatedAt: null,
    repository: DEFAULT_REPOSITORY_URL,
    allowOfficial: false,
    check: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const eqIdx = raw.indexOf("=");
    const flag = eqIdx === -1 ? raw : raw.slice(0, eqIdx);

    if (FORBIDDEN_RAW_KEY_FLAGS.has(flag)) {
      throw new Error(`禁止通过命令行参数传递私钥内容 (${flag})；请使用 --signing-key-file <PEM_PATH>`);
    }

    const nextValue = () => {
      if (eqIdx !== -1) return raw.slice(eqIdx + 1);
      if (i + 1 >= argv.length) throw new Error(`参数 ${flag} 缺少取值`);
      i += 1;
      return argv[i];
    };

    switch (flag) {
      case "--plugins-dir":
        opts.pluginsDir = nextValue();
        break;
      case "--out":
        opts.out = nextValue();
        break;
      case "--sig-out":
        opts.sigOut = nextValue();
        break;
      case "--signing-key-file":
        opts.signingKeyFile = nextValue();
        break;
      case "--verify-key-file":
        opts.verifyKeyFile = nextValue();
        break;
      case "--generated-at":
        opts.generatedAt = nextValue();
        break;
      case "--repository":
        opts.repository = nextValue();
        break;
      case "--allow-official":
        if (eqIdx !== -1) throw new Error("--allow-official 不接受参数值");
        opts.allowOfficial = true;
        break;
      case "--check":
        if (eqIdx !== -1) throw new Error("--check 不接受参数值");
        opts.check = true;
        break;
      case "--help":
      case "-h":
        console.log(
          "用法: node scripts/build-catalog.mjs [--plugins-dir <DIR>] [--out <index.json>] [--sig-out <index.json.sig>] [--signing-key-file <PEM>] [--verify-key-file <PUB_PEM>] [--generated-at <RFC3339>] [--allow-official] [--check]",
        );
        process.exit(0);
        break;
      default:
        throw new Error(`未知参数: ${flag}`);
    }
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const res = buildCatalog(opts);
    const mode = opts.check ? "校验通过" : "已生成";
    console.log(
      `index.json ${mode}：共 ${res.pluginCount} 个插件，signed=${res.signed}，key_id=${res.keyId ?? "null"}，generated_at=${res.generatedAt}`,
    );
  } catch (err) {
    console.error(`build-catalog 失败: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
