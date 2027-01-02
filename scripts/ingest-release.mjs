#!/usr/bin/env node
// Immutable SemVer release ingester for Kino-Plugins `plugins/<id>.json`.
// Zero external dependencies (Node 20+ ESM):
// - Inspects one or more `.kplugin` packages belonging to the same `(plugin_id, version)`
// - Verifies archive integrity (`SHA256SUMS`), `kino-plugin.toml`, and `CHANGELOG.md`
// - Extracts real `capabilities` and `permissions_summary` from `kino-plugin.toml`
// - Enforces SemVer immutability (rejects overwriting existing `(version, platform)` or non-arch-merge versions)
// - Inserts new versions in strict descending SemVer order and optionally writes GitHub Release notes.

import crypto from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  compareSemverDesc,
  DEFAULT_REPOSITORY_URL,
  parseSemver,
  validatePluginEntry,
} from "./build-catalog.mjs";
import {
  compareUtf8Bytes,
  inspectKpluginArchive,
  MAX_MANIFEST_BYTES,
  validatePluginId,
} from "./pack-kplugin.mjs";
import {
  compareChangelogSemverAsc,
  extractPackageReleaseNotes,
} from "./plugin-changelog.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const PROVIDE_SECTION_TO_CAPABILITY = Object.freeze({
  "provides.notify-channel": "notify_channel",
  "provides.online-channel": "online_channel",
  "provides.scheduled-task": "scheduled_task",
  "provides.segment-provider": "segment_provider",
  "provides.segment-providers": "segment_provider",
  "provides.subtitle-provider": "subtitle_provider",
  "provides.danmaku-provider": "danmaku_provider",
  "provides.resource-source": "resource_source",
  "provides.chart-source": "chart_source",
  "provides.chart-sources": "chart_source",
  "provides.view": "view",
});

const SUPPORTED_EXEC_ARCHES = new Set(["linux-x86_64", "linux-aarch64"]);
const RFC3339_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function scanOutsideQuotes(text, onChar) {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (onChar(ch, i) === false) {
      return;
    }
  }
}

function stripTomlComment(line) {
  let cut = line.length;
  scanOutsideQuotes(line, (ch, idx) => {
    if (ch === "#") {
      cut = idx;
      return false;
    }
  });
  return line.slice(0, cut);
}

function countUnquotedBrackets(text) {
  let delta = 0;
  scanOutsideQuotes(text, (ch) => {
    if (ch === "[" || ch === "{") delta += 1;
    else if (ch === "]" || ch === "}") delta -= 1;
  });
  return delta;
}

function parseTomlString(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed
      .slice(1, -1)
      .replace(/\\(["\\ntr])/g, (_, esc) =>
        esc === "n" ? "\n" : esc === "t" ? "\t" : esc === "r" ? "\r" : esc,
      );
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return null;
}

function splitTopLevelCommas(inner) {
  const parts = [];
  let start = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  scanOutsideQuotes(inner, (ch, idx) => {
    if (ch === "{") braceDepth += 1;
    else if (ch === "}") braceDepth -= 1;
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth -= 1;
    else if (ch === "," && braceDepth === 0 && bracketDepth === 0) {
      const piece = inner.slice(start, idx).trim();
      if (piece) parts.push(piece);
      start = idx + 1;
    }
  });
  const tail = inner.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function parseTomlValue(raw) {
  const trimmed = raw.trim();
  const str = parseTomlString(trimmed);
  if (str !== null) return str;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    return inner ? splitTopLevelCommas(inner).map((item) => parseTomlValue(item)) : [];
  }
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const obj = {};
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return obj;
    for (const pair of splitTopLevelCommas(inner)) {
      const eq = pair.indexOf("=");
      if (eq !== -1) obj[pair.slice(0, eq).trim()] = parseTomlValue(pair.slice(eq + 1));
    }
    return obj;
  }
  return trimmed;
}

function inferCategory(capabilities) {
  if (capabilities.includes("notify_channel")) return "notify";
  if (capabilities.includes("subtitle_provider")) return "subtitle";
  if (capabilities.includes("segment_provider") || capabilities.includes("danmaku_provider") || capabilities.includes("online_channel")) return "media";
  if (capabilities.includes("resource_source")) return "resource";
  if (capabilities.includes("chart_source")) return "chart";
  if (capabilities.includes("scheduled_task")) return "automation";
  return "tools";
}

function summarizeDescription(description, fallback) {
  const firstLine = description.split(/\r?\n/)[0]?.trim() ?? "";
  if (!firstLine) return fallback;
  return firstLine.length > 160 ? `${firstLine.slice(0, 157)}...` : firstLine;
}

/**
 * Parses full metadata, capabilities, and permissions_summary from `kino-plugin.toml`.
 */
export function parseManifestForIngest(manifestBytes) {
  const buf = Buffer.isBuffer(manifestBytes) ? manifestBytes : Buffer.from(manifestBytes, "utf8");
  if (buf.length > MAX_MANIFEST_BYTES) {
    throw new Error(`kino-plugin.toml 大小 ${buf.length} 超过上限 ${MAX_MANIFEST_BYTES} 字节`);
  }
  const tomlText = buf.toString("utf8");

  const sections = new Map();
  const arrayTables = new Map();
  let currentSection = null;
  let currentArrayItem = null;

  const rawLines = tomlText.split(/\r?\n/);
  for (let i = 0; i < rawLines.length; i += 1) {
    const cleaned = stripTomlComment(rawLines[i]).trim();
    if (!cleaned) continue;

    const arrMatch = /^\[\[([^\]]+)\]\]$/.exec(cleaned);
    if (arrMatch) {
      const name = arrMatch[1].trim();
      if (!arrayTables.has(name)) arrayTables.set(name, []);
      currentArrayItem = {};
      arrayTables.get(name).push(currentArrayItem);
      currentSection = name;
      continue;
    }

    const secMatch = /^\[([^\]]+)\]$/.exec(cleaned);
    if (secMatch) {
      const name = secMatch[1].trim();
      if (!sections.has(name)) sections.set(name, {});
      currentSection = name;
      currentArrayItem = null;
      continue;
    }

    const eqIdx = cleaned.indexOf("=");
    if (eqIdx === -1 || !currentSection) continue;
    const key = cleaned.slice(0, eqIdx).trim();
    let valBuf = cleaned.slice(eqIdx + 1).trim();
    let bracketBalance = countUnquotedBrackets(valBuf);
    while (bracketBalance > 0 && i + 1 < rawLines.length) {
      i += 1;
      const nextPart = stripTomlComment(rawLines[i]).trim();
      if (!nextPart) continue;
      valBuf += ` ${nextPart}`;
      bracketBalance += countUnquotedBrackets(nextPart);
    }
    const value = parseTomlValue(valBuf);
    if (currentArrayItem !== null) currentArrayItem[key] = value;
    else sections.get(currentSection)[key] = value;
  }

  const plugin = sections.get("plugin") ?? {};
  const permissions = sections.get("permissions") ?? {};
  const str = (v, fb = "") => (typeof v === "string" ? v.trim() : fb);

  const id = str(plugin.id);
  const name = str(plugin.name);
  const version = str(plugin.version);
  const description = str(plugin.description);
  const publisher = str(plugin.publisher);
  const contract = str(plugin.contract, "^3.0");
  const runtime = str(plugin.runtime, "wasm");
  const rawProtocol = Object.hasOwn(plugin, "protocol") ? str(plugin.protocol) : null;
  const arch = Object.hasOwn(plugin, "arch") ? str(plugin.arch) : null;

  if (!id) throw new Error("kino-plugin.toml 缺少必填字段 [plugin].id");
  validatePluginId(id);
  for (const [label, val] of [
    ["plugin.name", name],
    ["plugin.description", description],
    ["plugin.publisher", publisher],
    ["plugin.contract", contract],
  ]) {
    if (!val) throw new Error(`kino-plugin.toml 缺少必填字段 [${label}]`);
  }
  if (!version || !parseSemver(version)) {
    throw new Error(
      `kino-plugin.toml [plugin].version (${JSON.stringify(version)}) 不是合法的 SemVer（不支持 +build）`,
    );
  }
  if (runtime !== "wasm" && runtime !== "exec") {
    throw new Error(
      `kino-plugin.toml [plugin].runtime 无效: ${JSON.stringify(runtime)}，只允许 "wasm" 或 "exec"`,
    );
  }

  let protocol = null;
  let platform = "any";
  if (runtime === "wasm") {
    if (rawProtocol !== null) {
      throw new Error(`wasm 运行时插件 ${id}@${version} 不允许声明 [plugin].protocol`);
    }
    if (arch !== null) {
      throw new Error(`wasm 运行时插件 ${id}@${version} 不允许声明 [plugin].arch`);
    }
    platform = "any";
  } else {
    protocol = rawProtocol ?? "kprc";
    if (protocol !== "kprc") {
      throw new Error(
        `exec 运行时插件 ${id}@${version} 的 [plugin].protocol 无效: ${JSON.stringify(protocol)}，仅支持 "kprc"`,
      );
    }
    if (!arch || !SUPPORTED_EXEC_ARCHES.has(arch)) {
      throw new Error(
        `exec 运行时插件 ${id}@${version} 的 [plugin].arch 无效（${arch === null ? "缺失" : JSON.stringify(arch)}），仅支持 "linux-x86_64" 或 "linux-aarch64"`,
      );
    }
    platform = arch;
  }

  const capabilities = [
    ...new Set(
      Object.entries(PROVIDE_SECTION_TO_CAPABILITY)
        .filter(([secName]) => sections.has(secName) || arrayTables.has(secName))
        .map(([, capName]) => capName),
    ),
  ].sort(compareUtf8Bytes);
  if (capabilities.length === 0) {
    throw new Error(
      `kino-plugin.toml 必须至少声明一种能力节（${Object.keys(PROVIDE_SECTION_TO_CAPABILITY)
        .map((s) => `[${s}]`)
        .join(" / ")}）`,
    );
  }

  const operations = Array.isArray(permissions.operations)
    ? [...new Set(permissions.operations.filter((item) => typeof item === "string"))].sort(
        compareUtf8Bytes,
      )
    : [];

  const rawPathEntries = [
    ...(Array.isArray(permissions.paths) ? permissions.paths : []),
    ...(arrayTables.get("permissions.paths") ?? []),
  ];
  const paths = [
    ...new Set(
      rawPathEntries
        .map((entry) => {
          if (typeof entry === "string") return entry.trim() || null;
          if (entry && typeof entry === "object" && typeof entry.path === "string") {
            const p = entry.path.trim();
            if (!p) return null;
            return entry.mode === "rw" ? `${p} (rw)` : p;
          }
          return null;
        })
        .filter(Boolean),
    ),
  ].sort(compareUtf8Bytes);

  const rawCallbackEntries = [
    ...(arrayTables.get("permissions.callbacks") ?? []),
    ...(Array.isArray(permissions.callbacks) ? permissions.callbacks : []),
  ];
  const callbacks = [
    ...new Set(
      rawCallbackEntries
        .map((cb) => {
          if (typeof cb === "string") return cb.trim() || null;
          if (cb && typeof cb === "object" && typeof cb.endpoint === "string") {
            return cb.endpoint.trim() || null;
          }
          return null;
        })
        .filter(Boolean),
    ),
  ].sort(compareUtf8Bytes);

  return {
    id,
    name,
    version,
    description,
    summary: summarizeDescription(description, name),
    category: inferCategory(capabilities),
    publisher,
    contract,
    runtime,
    protocol,
    arch,
    platform,
    capabilities,
    permissions_summary: {
      network: Boolean(permissions.network),
      operations,
      paths,
      callbacks,
    },
  };
}

function normalizePermissionsSummary(ps) {
  return {
    network: Boolean(ps?.network),
    operations: [...new Set(Array.isArray(ps?.operations) ? ps.operations : [])].sort(
      compareUtf8Bytes,
    ),
    paths: [...new Set(Array.isArray(ps?.paths) ? ps.paths : [])].sort(compareUtf8Bytes),
    callbacks: [...new Set(Array.isArray(ps?.callbacks) ? ps.callbacks : [])].sort(
      compareUtf8Bytes,
    ),
  };
}

function nowUtcRfc3339() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function assertRfc3339(val, label) {
  if (typeof val !== "string" || !RFC3339_RE.test(val) || Number.isNaN(Date.parse(val))) {
    throw new Error(`${label} 必须是合法的 RFC 3339 时间戳（例如 2026-12-10T12:00:00Z）`);
  }
}

/**
 * Ingests one or more `.kplugin` packages for a single `(plugin_id, version)` into `plugins/<id>.json`.
 *
 * @param {object} options
 * @param {Array<{ packagePath: string, url: string }>} options.artifacts
 * @param {string} [options.pluginsDir]
 * @param {string|null} [options.releaseNotesOut]
 * @param {string|null} [options.releasedAt]
 * @param {"official"|"community"} [options.origin]
 * @param {string|null} [options.author]
 * @param {string|null} [options.homepage]
 * @param {string|null} [options.source]
 * @param {string|null} [options.license]
 */
export function ingestRelease(options) {
  const inputArtifacts = options?.artifacts;
  if (!Array.isArray(inputArtifacts) || inputArtifacts.length === 0) {
    throw new Error("至少需要提供一个 .kplugin 包及对应下载 URL");
  }

  const pluginsDir = path.resolve(options.pluginsDir ?? path.join(REPO_ROOT, "plugins"));
  const releasedAt = options.releasedAt ?? nowUtcRfc3339();
  assertRfc3339(releasedAt, "--released-at");

  const inspected = [];
  for (const item of inputArtifacts) {
    if (!item || typeof item.packagePath !== "string" || !item.packagePath.trim()) {
      throw new Error("artifact.packagePath 不能为空");
    }
    if (typeof item.url !== "string" || !item.url.trim()) {
      throw new Error(`插件包 ${item.packagePath} 缺少对应的下载 URL`);
    }
    const absPath = path.resolve(item.packagePath);
    if (!existsSync(absPath)) {
      throw new Error(`找不到插件包文件: ${absPath}`);
    }
    const st = lstatSync(absPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`拒绝处理符号链接或非常规文件: ${absPath}`);
    }

    const bytes = readFileSync(absPath);
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    const filename = path.basename(absPath);

    const entries = inspectKpluginArchive(bytes);
    const manifestBytes = entries.get("kino-plugin.toml");
    if (!manifestBytes) {
      throw new Error(`插件包 ${filename} 缺少 kino-plugin.toml`);
    }
    const manifest = parseManifestForIngest(manifestBytes);
    const notes = extractPackageReleaseNotes(entries, manifest.version, filename, true);

    inspected.push({
      filename,
      absPath,
      url: item.url.trim(),
      sha256,
      size: bytes.length,
      manifest,
      notes,
    });
  }

  const primary = inspected[0];
  const pluginId = primary.manifest.id;
  const version = primary.manifest.version;
  const runtime = primary.manifest.runtime;
  const protocol = primary.manifest.protocol;
  const minContract = primary.manifest.contract;
  const capabilities = primary.manifest.capabilities;
  const permissionsSummary = primary.manifest.permissions_summary;
  const notes = primary.notes;

  const seenPlatforms = new Set();
  const newArtifacts = [];
  for (const pkg of inspected) {
    if (pkg.manifest.id !== pluginId || pkg.manifest.version !== version) {
      throw new Error(
        `同一入库批次仅允许同一 (plugin_id, version)：预期 ${pluginId}@${version}，实际收到 ${pkg.manifest.id}@${pkg.manifest.version} (${pkg.filename})`,
      );
    }
    if (pkg.manifest.runtime !== runtime) {
      throw new Error(
        `同一版本 ${pluginId}@${version} 出现冲突运行时：${runtime} vs ${pkg.manifest.runtime} (${pkg.filename})`,
      );
    }
    if (pkg.manifest.protocol !== protocol) {
      throw new Error(
        `同一版本 ${pluginId}@${version} 出现冲突协议：${protocol} vs ${pkg.manifest.protocol} (${pkg.filename})`,
      );
    }
    if (pkg.manifest.contract !== minContract) {
      throw new Error(
        `同一版本 ${pluginId}@${version} 出现冲突契约版本：${minContract} vs ${pkg.manifest.contract} (${pkg.filename})`,
      );
    }
    if (pkg.notes !== notes) {
      throw new Error(
        `多架构同版本包 ${pluginId}@${version} 的 CHANGELOG.md 更新说明不一致（${primary.filename} vs ${pkg.filename}）`,
      );
    }
    if (JSON.stringify(pkg.manifest.capabilities) !== JSON.stringify(capabilities)) {
      throw new Error(
        `多架构同版本包 ${pluginId}@${version} 的 capabilities 不一致（${primary.filename} vs ${pkg.filename}）`,
      );
    }
    if (JSON.stringify(pkg.manifest.permissions_summary) !== JSON.stringify(permissionsSummary)) {
      throw new Error(
        `多架构同版本包 ${pluginId}@${version} 的 permissions_summary 不一致（${primary.filename} vs ${pkg.filename}）`,
      );
    }
    if (seenPlatforms.has(pkg.manifest.platform)) {
      throw new Error(
        `同一批次中插件 ${pluginId}@${version} 存在重复平台产物: ${pkg.manifest.platform} (${pkg.filename})`,
      );
    }
    seenPlatforms.add(pkg.manifest.platform);
    newArtifacts.push({
      platform: pkg.manifest.platform,
      url: pkg.url,
      sha256: pkg.sha256,
      size: pkg.size,
    });
  }
  if (runtime === "wasm" && newArtifacts.length > 1) {
    throw new Error(`WASM 插件 ${pluginId}@${version} 仅允许单个产物包`);
  }
  newArtifacts.sort((a, b) => compareUtf8Bytes(a.platform, b.platform));

  const entryPath = path.join(pluginsDir, `${pluginId}.json`);
  const parsedSemver = parseSemver(version);
  const isPrerelease = parsedSemver.prerelease.length > 0;

  let entryDoc;
  let action;

  if (existsSync(entryPath)) {
    const existingRaw = readFileSync(entryPath, "utf8");
    try {
      entryDoc = JSON.parse(existingRaw);
    } catch (err) {
      throw new Error(`解析现有插件条目 ${entryPath} 失败: ${err.message}`);
    }
    if (!entryDoc || typeof entryDoc !== "object" || Array.isArray(entryDoc)) {
      throw new Error(`现有插件条目 ${entryPath} 顶层必须是 JSON 对象`);
    }
    if (entryDoc.id !== pluginId) {
      throw new Error(`现有插件条目 ${entryPath} 的 id="${entryDoc.id}" 与包内 id="${pluginId}" 不一致`);
    }
    if (!Array.isArray(entryDoc.versions)) {
      throw new Error(`现有插件条目 ${entryPath} 缺少 versions 数组`);
    }

    const existingVer = entryDoc.versions.find(
      (v) =>
        v &&
        typeof v.version === "string" &&
        (v.version === version || compareChangelogSemverAsc(v.version, version) === 0),
    );

    if (existingVer) {
      // Immutable SemVer gate: only disjoint-platform exec arch supplement is permitted.
      if (existingVer.runtime !== "exec" || runtime !== "exec") {
        throw new Error(
          `不可变 SemVer 门禁拒绝：插件 ${pluginId} 版本 ${version} 已存在，禁止原地覆盖已发布版本`,
        );
      }
      if (existingVer.yanked !== null) {
        throw new Error(
          `不可变 SemVer 门禁拒绝：插件 ${pluginId} 版本 ${version} 已被撤回（yanked），禁止补充架构产物`,
        );
      }
      const existingPlatforms = new Set(
        Array.isArray(existingVer.artifacts) ? existingVer.artifacts.map((a) => a.platform) : [],
      );
      for (const art of newArtifacts) {
        if (existingPlatforms.has(art.platform)) {
          throw new Error(
            `不可变 SemVer 门禁拒绝：插件 ${pluginId}@${version} 平台 ${art.platform} 已存在，禁止原地覆盖已发布产物`,
          );
        }
      }
      const existingProtocol = existingVer.protocol ?? "kprc";
      if (existingProtocol !== protocol) {
        throw new Error(
          `多架构补充失败：${pluginId}@${version} 协议与现有条目不一致（${existingProtocol} vs ${protocol}）`,
        );
      }
      if (existingVer.notes !== notes) {
        throw new Error(
          `多架构补充失败：${pluginId}@${version} 更新日志与现有条目不一致`,
        );
      }
      const existingCaps = [...new Set(existingVer.capabilities ?? [])].sort(compareUtf8Bytes);
      if (JSON.stringify(existingCaps) !== JSON.stringify(capabilities)) {
        throw new Error(
          `多架构补充失败：${pluginId}@${version} capabilities 与现有条目不一致`,
        );
      }
      const existingPerm = normalizePermissionsSummary(existingVer.permissions_summary);
      if (JSON.stringify(existingPerm) !== JSON.stringify(permissionsSummary)) {
        throw new Error(
          `多架构补充失败：${pluginId}@${version} permissions_summary 与现有条目不一致`,
        );
      }
      if (existingVer.min_contract !== undefined && existingVer.min_contract !== minContract) {
        throw new Error(
          `多架构补充失败：${pluginId}@${version} min_contract 与现有条目不一致（${existingVer.min_contract} vs ${minContract}）`,
        );
      }

      existingVer.artifacts = [...existingVer.artifacts, ...newArtifacts].sort((a, b) =>
        compareUtf8Bytes(a.platform, b.platform),
      );
      entryDoc.versions.sort((a, b) => compareSemverDesc(a.version, b.version));
      action = "merged-arch";
    } else {
      const nextVer = {
        version,
        prerelease: isPrerelease,
        released_at: releasedAt,
        yanked: null,
        notes,
        runtime,
        ...(runtime === "exec" ? { protocol } : {}),
        min_contract: minContract,
        capabilities,
        permissions_summary: permissionsSummary,
        artifacts: newArtifacts,
      };
      entryDoc.versions = [...entryDoc.versions, nextVer].sort((a, b) =>
        compareSemverDesc(a.version, b.version),
      );

      const currentLatestParsed = parseSemver(entryDoc.latest);
      const currentLatestIsPre = Boolean(currentLatestParsed?.prerelease.length);
      if (
        !isPrerelease &&
        (!currentLatestParsed ||
          currentLatestIsPre ||
          compareSemverDesc(version, entryDoc.latest) < 0)
      ) {
        entryDoc.latest = version;
      }
      action = "added-version";
    }
  } else {
    const origin = options.origin ?? "official";
    const defaultHomepage = options.homepage ?? options.repository ?? DEFAULT_REPOSITORY_URL;
    const defaultLicense = options.license ?? (origin === "official" ? "Proprietary" : "MIT");
    const defaultSource = options.source !== undefined ? options.source : origin === "official" ? null : defaultHomepage;

    entryDoc = {
      id: pluginId,
      name: primary.manifest.name,
      summary: primary.manifest.summary,
      description: primary.manifest.description,
      category: primary.manifest.category,
      author: options.author ?? primary.manifest.publisher ?? "Kino Official",
      homepage: defaultHomepage,
      source: defaultSource,
      license: defaultLicense,
      origin,
      latest: version,
      versions: [
        {
          version,
          prerelease: isPrerelease,
          released_at: releasedAt,
          yanked: null,
          notes,
          runtime,
          ...(runtime === "exec" ? { protocol } : {}),
          min_contract: minContract,
          capabilities,
          permissions_summary: permissionsSummary,
          artifacts: newArtifacts,
        },
      ],
    };
    action = "created";
  }

  // Fail-closed catalog schema & semantic verification before touching disk.
  validatePluginEntry(entryDoc, `${pluginId}.json`, {
    allowOfficial: entryDoc.origin === "official",
  });

  mkdirSync(pluginsDir, { recursive: true });
  writeFileSync(entryPath, `${JSON.stringify(entryDoc, null, 2)}\n`, "utf8");

  let releaseNotesOutPath = null;
  if (options.releaseNotesOut) {
    releaseNotesOutPath = path.resolve(options.releaseNotesOut);
    mkdirSync(path.dirname(releaseNotesOutPath), { recursive: true });
    writeFileSync(releaseNotesOutPath, `${notes}\n`, "utf8");
  }

  return {
    id: pluginId,
    name: entryDoc.name,
    version,
    action,
    entryPath,
    releaseNotesOut: releaseNotesOutPath,
    notes,
    runtime,
    protocol,
    capabilities,
    permissions_summary: permissionsSummary,
    artifacts: newArtifacts,
  };
}

export function parseCliArgs(argv) {
  const opts = {
    artifacts: [],
    packages: [],
    urls: [],
    baseUrl: null,
    pluginsDir: null,
    releaseNotesOut: null,
    releasedAt: null,
    origin: "official",
    author: null,
    homepage: null,
    repository: null,
    source: undefined,
    license: null,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const eqIdx = raw.indexOf("=");
    const flag = eqIdx === -1 ? raw : raw.slice(0, eqIdx);

    const nextValue = () => {
      if (eqIdx !== -1) return raw.slice(eqIdx + 1);
      if (i + 1 >= argv.length) throw new Error(`参数 ${flag} 缺少取值`);
      i += 1;
      return argv[i];
    };

    switch (flag) {
      case "--artifact": {
        const pair = nextValue();
        const sep = pair.indexOf("=");
        if (sep <= 0 || sep === pair.length - 1) {
          throw new Error(`--artifact 参数格式无效，期望 <PATH>=<URL>（实际为 ${pair}）`);
        }
        opts.artifacts.push({
          packagePath: pair.slice(0, sep),
          url: pair.slice(sep + 1),
        });
        break;
      }
      case "--package":
        opts.packages.push(nextValue());
        break;
      case "--url":
        opts.urls.push(nextValue());
        break;
      case "--base-url":
        opts.baseUrl = nextValue();
        break;
      case "--plugins-dir":
        opts.pluginsDir = nextValue();
        break;
      case "--release-notes-out":
        opts.releaseNotesOut = nextValue();
        break;
      case "--released-at":
        opts.releasedAt = nextValue();
        break;
      case "--origin":
        opts.origin = nextValue();
        break;
      case "--author":
        opts.author = nextValue();
        break;
      case "--homepage":
        opts.homepage = nextValue();
        break;
      case "--repository":
        opts.repository = nextValue();
        break;
      case "--source": {
        const v = nextValue();
        opts.source = v === "null" ? null : v;
        break;
      }
      case "--license":
        opts.license = nextValue();
        break;
      case "--json":
        if (eqIdx !== -1) throw new Error("--json 不接受参数值");
        opts.json = true;
        break;
      case "--help":
      case "-h":
        console.log(
          [
            "用法: node scripts/ingest-release.mjs \\",
            "  (--artifact <PKG.kplugin>=<HTTPS_URL> | --package <PKG.kplugin> [--url <HTTPS_URL> | --base-url <BASE_URL>])... \\",
            "  [--plugins-dir <DIR>] [--release-notes-out <FILE>] [--released-at <RFC3339>] \\",
            "  [--origin official|community] [--author <NAME>] [--homepage <URL>] [--license <SPDX>] [--json]",
          ].join("\n"),
        );
        process.exit(0);
        break;
      default:
        throw new Error(`未知参数: ${flag}`);
    }
  }

  if (opts.packages.length > 0) {
    if (opts.urls.length > 0 && opts.urls.length !== opts.packages.length) {
      throw new Error(
        `--package 数量 (${opts.packages.length}) 与 --url 数量 (${opts.urls.length}) 必须一致`,
      );
    }
    if (opts.urls.length === 0 && !opts.baseUrl) {
      throw new Error("使用 --package 时必须配合等量 --url 或提供 --base-url");
    }
    for (let i = 0; i < opts.packages.length; i += 1) {
      const pkgPath = opts.packages[i];
      const url =
        opts.urls.length > 0
          ? opts.urls[i]
          : `${opts.baseUrl.replace(/\/+$/, "")}/${path.basename(pkgPath)}`;
      opts.artifacts.push({ packagePath: pkgPath, url });
    }
  } else if (opts.urls.length > 0) {
    throw new Error("传入了 --url 但缺少对应的 --package");
  }

  if (opts.artifacts.length === 0) {
    throw new Error("至少需要通过 --artifact 或 --package 指定一个 .kplugin 包");
  }

  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const result = ingestRelease(opts);
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(
        `ingest-release 成功 (${result.action}): ${result.id}@${result.version} -> ${result.entryPath} (${result.artifacts.map((a) => a.platform).join(", ")})`,
      );
    }
  } catch (err) {
    console.error(`ingest-release 失败: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
