// Shared CHANGELOG.md parser, sanitizer, and validator for Kino plugins.
// Zero external dependencies (Node 22 ESM), aligned 100% with Rust `crates/modules/plugins/src/changelog.rs`.

import { existsSync, lstatSync, readFileSync } from "node:fs";
import path from "node:path";

export const MAX_CHANGELOG_BYTES = 64 * 1024;
export const MAX_RELEASE_NOTES_CHARS = 4000;

// Matches Keep a Changelog links, bracketed versions, optional `v` prefix, and trailing date/notes.
export const CHANGELOG_HEADING_RE =
  /^##[ \t]+\[?v?([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\]?(?:\([^)\n]*\))?(?:[ \t]+.*)?$/;

// C0 (excluding \n=0x0A, \t already expanded to two spaces), DEL (0x7F), C1 (0x80..0x9F),
// and Unicode BiDi controls (U+061C, U+200E..=U+200F, U+202A..=U+202E, U+2066..=U+2069).
const STRIP_CONTROL_AND_BIDI_RE =
  /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

const PLACEHOLDER_EXACT_RE = /^(?:todo|tbd|n\/a|na|none|\.{3,}|…+|无|暂无|待补充|待定|待填写)$/i;
const PLACEHOLDER_OFFICIAL_RELEASE_RE = /^official[ \t]+release\b/i;

function compareUtf8Bytes(a, b) {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function countCodePoints(str) {
  let count = 0;
  for (const _ of str) {
    count += 1;
  }
  return count;
}

function truncateCodePoints(str, maxChars) {
  let count = 0;
  let idx = 0;
  for (const ch of str) {
    if (count >= maxChars) {
      return str.slice(0, idx);
    }
    count += 1;
    idx += ch.length;
  }
  return str;
}

function sanitizeWithoutTruncate(raw) {
  if (raw == null) return "";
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

/**
 * Sanitizes release notes text:
 * - strips leading UTF-8 BOM, normalizes CRLF/CR to LF;
 * - converts tabs to two spaces, removes C0/C1 control chars (keeping LF) & Unicode BiDi controls;
 * - collapses 3+ consecutive newlines to 2, trims leading/trailing whitespace;
 * - truncates by Unicode code points to at most MAX_RELEASE_NOTES_CHARS (4000).
 */
export function sanitizeReleaseNotes(raw) {
  const cleaned = sanitizeWithoutTruncate(raw);
  return truncateCodePoints(cleaned, MAX_RELEASE_NOTES_CHARS);
}

/**
 * Parses a SemVer 2.0.0 version string (allowing optional build metadata `+...`).
 */
export function parseChangelogSemver(raw) {
  const normalized = String(raw ?? "").trim().replace(/^v/, "");
  const match = SEMVER_RE.exec(normalized);
  if (!match) {
    throw new Error(`CHANGELOG.md 包含非法 SemVer 版本号: ${JSON.stringify(raw)}`);
  }
  const pre = match[4] ? match[4].split(".") : [];
  for (const id of pre) {
    if (/^0\d+$/.test(id)) {
      throw new Error(`CHANGELOG.md 预发布版本号不允许前导零: ${JSON.stringify(raw)}`);
    }
  }
  return {
    raw: normalized,
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
    pre,
    build: match[5] ?? null,
  };
}

/**
 * Compares two SemVer strings in ascending precedence order (negative if a < b, 0 if equal, positive if a > b).
 * Per SemVer 2.0.0, build metadata does not affect precedence.
 */
export function compareChangelogSemverAsc(leftRaw, rightRaw) {
  const left = parseChangelogSemver(leftRaw);
  const right = parseChangelogSemver(rightRaw);
  for (const field of ["major", "minor", "patch"]) {
    if (left[field] !== right[field]) return left[field] - right[field];
  }
  if (left.pre.length === 0 && right.pre.length === 0) return 0;
  if (left.pre.length === 0) return 1;
  if (right.pre.length === 0) return -1;
  const maxLen = Math.max(left.pre.length, right.pre.length);
  for (let i = 0; i < maxLen; i += 1) {
    if (i >= left.pre.length) return -1;
    if (i >= right.pre.length) return 1;
    const l = left.pre[i];
    const r = right.pre[i];
    if (l === r) continue;
    const lNum = /^\d+$/.test(l);
    const rNum = /^\d+$/.test(r);
    if (lNum && rNum) return Number.parseInt(l, 10) - Number.parseInt(r, 10);
    if (lNum) return -1;
    if (rNum) return 1;
    return compareUtf8Bytes(l, r);
  }
  return 0;
}

/**
 * Checks whether cleaned release notes are empty or placeholder-only.
 */
export function isPlaceholderReleaseNotes(sanitized) {
  const trimmed = String(sanitized ?? "").trim();
  if (!trimmed) return true;
  if (PLACEHOLDER_EXACT_RE.test(trimmed) || PLACEHOLDER_OFFICIAL_RELEASE_RE.test(trimmed)) {
    return true;
  }

  const lines = trimmed.split("\n");
  const meaningful = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^#{1,6}[ \t]+/.test(line)) continue;
    const body = line.replace(/^(?:[-*+]|\d+[.)])[ \t]+/, "").trim();
    if (body) meaningful.push(body);
  }
  if (meaningful.length === 0) return true;

  return meaningful.every(
    (line) => PLACEHOLDER_EXACT_RE.test(line) || PLACEHOLDER_OFFICIAL_RELEASE_RE.test(line),
  );
}

/**
 * Parses `CHANGELOG.md` into ordered version sections while respecting fenced code blocks (``` / ~~~).
 * Returns `{ sections: Array<{ version, heading, rawBody, notes, line }> }`.
 */
export function parseChangelog(markdown) {
  if (typeof markdown !== "string") {
    throw new Error("CHANGELOG.md 内容必须是 UTF-8 字符串");
  }
  const normalized = (markdown.startsWith("\uFEFF") ? markdown.slice(1) : markdown).replace(
    /\r\n?/g,
    "\n",
  );
  const lines = normalized.split("\n");

  const sections = [];
  let current = null;
  let fenceChar = null;
  let fenceLen = 0;

  const flushCurrent = () => {
    if (!current) return;
    const rawBody = current.lines.join("\n");
    sections.push({
      version: current.version,
      heading: current.heading,
      line: current.line,
      rawBody,
      notes: sanitizeReleaseNotes(rawBody),
    });
    current = null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    if (fenceChar !== null) {
      if (current) current.lines.push(line);
      const closeMatch = FENCE_CLOSE_RE.exec(line);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    const openMatch = FENCE_OPEN_RE.exec(line);
    if (openMatch) {
      const marker = openMatch[1];
      const info = openMatch[2] ?? "";
      if (!(marker[0] === "`" && info.includes("`"))) {
        fenceChar = marker[0];
        fenceLen = marker.length;
        if (current) current.lines.push(line);
        continue;
      }
    }

    const headingMatch = CHANGELOG_HEADING_RE.exec(line);
    if (headingMatch) {
      flushCurrent();
      current = {
        version: headingMatch[1],
        heading: line,
        line: i + 1,
        lines: [],
      };
      continue;
    }

    // Any other H1/H2 heading outside code fences closes the active version section.
    if (/^##?[ \t]+/.test(line)) {
      flushCurrent();
      continue;
    }

    if (current) {
      current.lines.push(line);
    }
  }

  flushCurrent();
  return { sections };
}

/**
 * Extracts and sanitizes the release notes section matching `version` (returns `null` if absent or empty).
 */
export function extractChangelogSection(markdown, version) {
  const target = String(version ?? "").trim().replace(/^v/, "");
  if (!target) return null;
  const { sections } = parseChangelog(markdown);
  const found = sections.find((sec) => sec.version === target);
  return found && found.notes ? found.notes : null;
}

/**
 * Strictly validates `CHANGELOG.md` against Kino's release contract:
 * - UTF-8 byte size <= 64 KiB;
 * - at least one valid SemVer `##` version heading;
 * - all `##` version headings strictly descending in SemVer order with zero duplicates;
 * - `expectedVersion` section exists;
 * - cleaned target section length is 1..=4000 Unicode code points and not a placeholder.
 */
export function validateChangelog(markdown, expectedVersion) {
  if (typeof markdown !== "string") {
    throw new Error("CHANGELOG.md 内容必须是 UTF-8 字符串");
  }
  const byteLen = Buffer.byteLength(markdown, "utf8");
  if (byteLen > MAX_CHANGELOG_BYTES) {
    throw new Error(`CHANGELOG.md 体积 ${byteLen} 字节超过上限 ${MAX_CHANGELOG_BYTES} 字节 (64 KiB)`);
  }

  const targetVersion = String(expectedVersion ?? "").trim().replace(/^v/, "");
  if (!targetVersion) {
    throw new Error("校验 CHANGELOG.md 缺少期望版本号");
  }
  parseChangelogSemver(targetVersion);

  const { sections } = parseChangelog(markdown);
  if (sections.length === 0) {
    throw new Error("CHANGELOG.md 未找到任何合法的版本标题（格式如 `## 0.1.0 (2026-12-10)`）");
  }

  const seenExact = new Set();
  for (let i = 0; i < sections.length; i += 1) {
    const sec = sections[i];
    parseChangelogSemver(sec.version);
    if (seenExact.has(sec.version)) {
      throw new Error(`CHANGELOG.md 存在重复版本章节: ${sec.version}（第 ${sec.line} 行）`);
    }
    seenExact.add(sec.version);

    if (i > 0) {
      const prev = sections[i - 1];
      const cmp = compareChangelogSemverAsc(prev.version, sec.version);
      if (cmp === 0) {
        throw new Error(
          `CHANGELOG.md 存在重复 SemVer 优先级版本: ${prev.version} 与 ${sec.version}（第 ${sec.line} 行）`,
        );
      }
      if (cmp < 0) {
        throw new Error(
          `CHANGELOG.md 版本未按 SemVer 严格降序排列: ${prev.version} 出现在 ${sec.version} 之前（第 ${sec.line} 行）`,
        );
      }
    }
  }

  const targetSection = sections.find((sec) => sec.version === targetVersion);
  if (!targetSection) {
    throw new Error(`CHANGELOG.md 缺少当前版本 ${targetVersion} 的更新日志章节`);
  }

  const cleanedFull = sanitizeWithoutTruncate(targetSection.rawBody);
  const charCount = countCodePoints(cleanedFull);
  if (charCount === 0) {
    throw new Error(`CHANGELOG.md 版本 ${targetVersion} 章节内容不能为空`);
  }
  if (charCount > MAX_RELEASE_NOTES_CHARS) {
    throw new Error(
      `CHANGELOG.md 版本 ${targetVersion} 更新说明清洗后为 ${charCount} 字符，超过上限 ${MAX_RELEASE_NOTES_CHARS} 字符`,
    );
  }
  if (isPlaceholderReleaseNotes(cleanedFull)) {
    throw new Error(
      `CHANGELOG.md 版本 ${targetVersion} 更新说明不能使用占位词（如 TODO / TBD / N/A / ... / 无 / 待补充 / Official release）`,
    );
  }

  return {
    version: targetVersion,
    notes: cleanedFull,
    sections,
  };
}

/**
 * Tiered CHANGELOG gate for `build-kplugin.mjs`:
 * - If `CHANGELOG.md` exists in `pluginDir`, always validate format & current version (fail fast on errors).
 * - If missing and `requireChangelog` is true (`--signing-key-file` or `--require-changelog`), fail hard.
 * - If missing and unsigned local build, emit a prominent `[WARN]` and allow build to proceed.
 */
export function checkPluginDirChangelog({
  pluginDir,
  pluginVersion,
  requireChangelog,
  warn = (msg) => console.warn(msg),
}) {
  const changelogPath = path.join(pluginDir, "CHANGELOG.md");
  if (!existsSync(changelogPath)) {
    if (requireChangelog) {
      throw new Error(
        `官方签名或严格模式构建要求插件根目录存在合法 CHANGELOG.md（须包含版本 ${pluginVersion} 章节）: ${changelogPath}`,
      );
    }
    warn(
      `[WARN] 未找到 CHANGELOG.md（版本 ${pluginVersion}）；无签名本地构建继续打包，正式签名发布前必须补齐: ${changelogPath}`,
    );
    return null;
  }
  const st = lstatSync(changelogPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`CHANGELOG.md 必须是常规文件（不支持符号链接）: ${changelogPath}`);
  }
  const content = readFileSync(changelogPath, "utf8");
  return validateChangelog(content, pluginVersion);
}

/**
 * Extracts and sanitizes release notes from a `.kplugin` archive's optional `CHANGELOG.md`.
 * When `requireChangelog` is true, missing or invalid changelogs fail hard.
 */
export function extractPackageReleaseNotes(entries, version, filename, requireChangelog = false) {
  const buf = entries.get("CHANGELOG.md");
  if (!buf) {
    if (requireChangelog) {
      throw new Error(`插件包 ${filename} 缺少 CHANGELOG.md（--require-changelog 已启用）`);
    }
    return "";
  }
  if (buf.length > MAX_CHANGELOG_BYTES) {
    throw new Error(
      `插件包 ${filename} 内 CHANGELOG.md 体积 ${buf.length} 字节超过上限 ${MAX_CHANGELOG_BYTES} 字节`,
    );
  }
  const markdown = buf.toString("utf8");
  if (requireChangelog) {
    return validateChangelog(markdown, version).notes;
  }
  return extractChangelogSection(markdown, version) ?? "";
}
