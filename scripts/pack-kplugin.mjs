#!/usr/bin/env node
// Standalone `.kplugin` PKZIP 2.0 packager & optional Ed25519 signer for Kino plugin authors.
// Zero external dependencies: works on Node 20+ using only built-in modules.
// Archive layout, whitelist, SHA256SUMS, ELF64 checks, and SIGNATURE JSON are 100% aligned
// with Kino's `crates/modules/plugins/src/package/{mod.rs,zip.rs,signature.rs,elf.rs}`.

import crypto from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { checkPluginDirChangelog } from "./plugin-changelog.mjs";

export const MAX_PACKAGE_BYTES = 50 * 1024 * 1024;
export const MAX_ARCHIVE_ENTRIES = 5_000;
export const MAX_INFLATED_TOTAL_BYTES = 200 * 1024 * 1024;
export const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 256 * 1024;

const RATIO_THRESHOLD_BYTES = 64 * 1024;
const MAX_COMPRESSION_RATIO = 100;
const MAX_PATH_BYTES = 512;
const MAX_SEGMENT_BYTES = 255;
const MAX_PATH_DEPTH = 16;

const OPTIONAL_STATIC_FILES = Object.freeze([
  "README.md",
  "CHANGELOG.md",
  "icon.png",
  "icon.webp",
  "icon.svg",
  "schema/plugin-config.json",
  "schema/instance-config.json",
]);

const ALLOWED_ASSET_EXTENSIONS = Object.freeze([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".svg",
  ".json",
  ".css",
  ".txt",
  ".woff2",
]);

const KNOWN_PROVIDES_SECTIONS = Object.freeze([
  "provides.notify-channel",
  "provides.online-channel",
  "provides.scheduled-task",
  "provides.segment-provider",
  "provides.segment-providers",
  "provides.subtitle-provider",
  "provides.danmaku-provider",
  "provides.resource-source",
  "provides.chart-source",
  "provides.chart-sources",
  "provides.view",
]);

const FORBIDDEN_ROUTE_IDS = new Set([
  "status",
  "upload",
  "safe-mode",
  "incoming",
  "system",
  "retained-data",
  "market",
]);

const EXEC_ARCH_TO_ELF_MACHINE = Object.freeze({
  "linux-x86_64": 62,
  "linux-aarch64": 183,
});

// ASN.1 SPKI DER prefix for an Ed25519 public key (12 bytes + 32-byte raw key = 44 bytes).
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

const FORBIDDEN_RAW_KEY_FLAGS = new Set([
  "--signing-key",
  "--private-key",
  "--key",
  "--secret-key",
  "--signing-key-pem",
]);

const SEMVER_NO_BUILD_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/;

const PLUGIN_ID_RE = /^[a-z][a-z0-9_-]{2,56}$/;

let crc32Table = null;
function computeCrc32(buf) {
  if (typeof zlib.crc32 === "function") {
    return zlib.crc32(buf) >>> 0;
  }
  if (!crc32Table) {
    crc32Table = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
      let c = i;
      for (let k = 0; k < 8; k += 1) {
        c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      crc32Table[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = crc32Table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function compareUtf8Bytes(a, b) {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

export function validatePluginId(id) {
  if (typeof id !== "string" || !PLUGIN_ID_RE.test(id)) {
    throw new Error(
      `[plugin].id (${JSON.stringify(id)}) 格式无效：必须匹配 ^[a-z][a-z0-9_-]{2,56}$（3~57 位小写字母开头，仅含小写字母、数字、下划线或短横线，禁止点号）`,
    );
  }
  if (FORBIDDEN_ROUTE_IDS.has(id)) {
    throw new Error(`[plugin].id 不能使用宿主保留路由名称: ${id}`);
  }
}

export function parseTomlSectionString(tomlText, sectionName, keyName) {
  let inSection = false;
  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const secMatch = /^\[([^\]]+)\]/.exec(line);
    if (secMatch) {
      inSection = secMatch[1].trim() === sectionName;
      continue;
    }
    if (!inSection) continue;
    const kvMatch = /^([A-Za-z0-9_-]+)\s*=\s*"((?:[^"\\]|\\.)*)"/.exec(line);
    if (kvMatch && kvMatch[1] === keyName) {
      return kvMatch[2].replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
  }
  return null;
}

function listTomlSections(tomlText) {
  const sections = new Set();
  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^\[\[?([^\]]+?)\]\]?\s*(?:#.*)?$/.exec(line);
    if (match) {
      sections.add(match[1].trim());
    }
  }
  return sections;
}

export function parseManifestSummary(manifestBytes) {
  if (manifestBytes.length > MAX_MANIFEST_BYTES) {
    throw new Error(`kino-plugin.toml 大小 ${manifestBytes.length} 超过上限 ${MAX_MANIFEST_BYTES} 字节`);
  }
  const text = manifestBytes.toString("utf8");
  const id = parseTomlSectionString(text, "plugin", "id");
  const name = parseTomlSectionString(text, "plugin", "name");
  const version = parseTomlSectionString(text, "plugin", "version");
  const description = parseTomlSectionString(text, "plugin", "description");
  const publisher = parseTomlSectionString(text, "plugin", "publisher");
  const contract = parseTomlSectionString(text, "plugin", "contract") ?? "^3.0";
  const runtime = parseTomlSectionString(text, "plugin", "runtime") ?? "wasm";
  const protocol = parseTomlSectionString(text, "plugin", "protocol");
  const arch = parseTomlSectionString(text, "plugin", "arch");

  if (!id) throw new Error("kino-plugin.toml 缺少必填字段 [plugin].id");
  validatePluginId(id);
  for (const [k, v] of [
    ["plugin.name", name],
    ["plugin.description", description],
    ["plugin.publisher", publisher],
    ["plugin.contract", contract],
  ]) {
    if (!v || !v.trim()) throw new Error(`kino-plugin.toml 缺少必填字段 [${k}]`);
  }
  if (!version || version.length > 64 || !SEMVER_NO_BUILD_RE.test(version)) {
    throw new Error(`kino-plugin.toml [plugin].version (${JSON.stringify(version)}) 不是合法的 SemVer（不支持 +build）`);
  }
  if (runtime !== "wasm" && runtime !== "exec") {
    throw new Error(`kino-plugin.toml [plugin].runtime 无效: ${JSON.stringify(runtime)}，只允许 "wasm" 或 "exec"`);
  }

  let effectiveProtocol = null;
  let effectivePlatform = "any";
  if (runtime === "wasm") {
    if (arch !== null) {
      throw new Error(`wasm 运行时插件不允许声明 [plugin].arch = ${JSON.stringify(arch)}`);
    }
    if (protocol !== null) {
      throw new Error(`wasm 运行时插件不允许声明 [plugin].protocol = ${JSON.stringify(protocol)}`);
    }
    effectivePlatform = "any";
  } else {
    effectiveProtocol = protocol ?? "kprc";
    if (effectiveProtocol !== "kprc") {
      throw new Error(
        `exec 运行时 [plugin].protocol 无效: ${JSON.stringify(protocol)}，仅支持 "kprc"`,
      );
    }
    if (!arch || !Object.hasOwn(EXEC_ARCH_TO_ELF_MACHINE, arch)) {
      throw new Error(
        `exec 运行时清单 [plugin].arch 无效（${arch === null ? "缺失" : JSON.stringify(arch)}），仅支持 "linux-x86_64" 或 "linux-aarch64"`,
      );
    }
    effectivePlatform = arch;
  }

  const sections = listTomlSections(text);
  const provides = KNOWN_PROVIDES_SECTIONS.filter((sec) => sections.has(sec));
  if (provides.length === 0) {
    throw new Error(
      `kino-plugin.toml 必须至少声明一种能力节（${KNOWN_PROVIDES_SECTIONS.map((s) => `[${s}]`).join(" / ")}）`,
    );
  }

  return {
    id,
    name,
    version,
    description,
    publisher,
    contract,
    runtime,
    protocol: effectiveProtocol,
    arch,
    platform: effectivePlatform,
    provides,
  };
}

export function extractEd25519PublicKeyRaw(keyObject) {
  if (keyObject.asymmetricKeyType !== "ed25519") {
    throw new Error(`签名密钥必须是 Ed25519（实际为 ${keyObject.asymmetricKeyType ?? "unknown"}）`);
  }
  const publicKey =
    keyObject.type === "public" ? keyObject : crypto.createPublicKey(keyObject);
  const spki = publicKey.export({ format: "der", type: "spki" });
  if (spki.length !== 44 || !spki.subarray(0, 12).equals(ED25519_SPKI_PREFIX)) {
    throw new Error("无法从 Ed25519 公钥提取 32 字节原始公钥");
  }
  return spki.subarray(12);
}

export function computeKeyId(rawPublicKey32) {
  if (!Buffer.isBuffer(rawPublicKey32) || rawPublicKey32.length !== 32) {
    throw new Error("Ed25519 原始公钥必须正好为 32 字节");
  }
  return crypto.createHash("sha256").update(rawPublicKey32).digest("hex").slice(0, 16);
}

export function readCheckedSigningKeyPem(keyFilePath) {
  const resolved = path.resolve(keyFilePath);
  if (!existsSync(resolved)) {
    throw new Error(`签名私钥文件不存在: ${resolved}`);
  }
  const st = statSync(resolved);
  if (!st.isFile()) {
    throw new Error(`签名私钥路径不是常规文件: ${resolved}`);
  }
  if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
    const oct = (st.mode & 0o777).toString(8).padStart(4, "0");
    throw new Error(
      `签名私钥文件权限过宽（当前 ${oct}，同组或其他用户可访问），请先执行 chmod 600: ${resolved}`,
    );
  }
  return readFileSync(resolved);
}

export function signBytesEd25519(payloadBytes, pemBuffer, domainPrefix = null) {
  const privateKey = crypto.createPrivateKey(pemBuffer);
  const rawPubKey = extractEd25519PublicKeyRaw(privateKey);
  const keyId = computeKeyId(rawPubKey);
  const message = domainPrefix
    ? Buffer.concat([Buffer.from(domainPrefix), Buffer.from(payloadBytes)])
    : Buffer.from(payloadBytes);
  const sigBytes = crypto.sign(null, message, privateKey);
  if (sigBytes.length !== 64) {
    throw new Error(`Ed25519 签名长度异常: ${sigBytes.length}`);
  }
  const signatureJson = Buffer.from(
    `${JSON.stringify({ key_id: keyId, signature: sigBytes.toString("base64") })}\n`,
    "utf8",
  );
  return { keyId, rawPubKey, signatureBytes: sigBytes, signatureJson };
}

export function verifySignatureEd25519(
  payloadBytes,
  signatureJsonBytes,
  publicKeyPemOrObject,
  domainPrefix = null,
) {
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(signatureJsonBytes).toString("utf8"));
  } catch (err) {
    throw new Error(`SIGNATURE JSON 解析失败: ${err.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("SIGNATURE 必须是 JSON 对象");
  }
  const keys = Object.keys(parsed).sort();
  if (keys.length !== 2 || keys[0] !== "key_id" || keys[1] !== "signature") {
    throw new Error('SIGNATURE 只能包含 "key_id" 与 "signature" 两个字段');
  }
  if (typeof parsed.key_id !== "string" || !/^[a-f0-9]{16}$/.test(parsed.key_id)) {
    throw new Error("SIGNATURE.key_id 必须是 16 位小写十六进制字符");
  }
  if (typeof parsed.signature !== "string") {
    throw new Error("SIGNATURE.signature 必须是 Base64 字符串");
  }
  const sigBytes = Buffer.from(parsed.signature, "base64");
  if (sigBytes.length !== 64) {
    throw new Error(`Ed25519 签名长度必须为 64 字节（实际 ${sigBytes.length} 字节）`);
  }

  const pubKey =
    typeof publicKeyPemOrObject === "string" || Buffer.isBuffer(publicKeyPemOrObject)
      ? crypto.createPublicKey(publicKeyPemOrObject)
      : publicKeyPemOrObject;
  const rawPubKey = extractEd25519PublicKeyRaw(pubKey);
  const expectedKeyId = computeKeyId(rawPubKey);
  if (parsed.key_id !== expectedKeyId) {
    throw new Error(`签名 key_id 不匹配：签名声明 ${parsed.key_id}，公钥实际 ${expectedKeyId}`);
  }
  const message = domainPrefix
    ? Buffer.concat([Buffer.from(domainPrefix), Buffer.from(payloadBytes)])
    : Buffer.from(payloadBytes);
  const ok = crypto.verify(null, message, pubKey, sigBytes);
  if (!ok) {
    throw new Error("Ed25519 签名验证失败");
  }
  return { keyId: parsed.key_id, valid: true };
}

export function computeSha256Sums(entries) {
  const contentEntries = entries
    .filter((entry) => entry.path !== "SHA256SUMS" && entry.path !== "SIGNATURE")
    .sort((a, b) => compareUtf8Bytes(a.path, b.path));
  if (contentEntries.length === 0) {
    throw new Error("插件包内容条目不能为空");
  }
  const lines = contentEntries.map((entry) => {
    const digest = crypto.createHash("sha256").update(entry.data).digest("hex");
    return `${digest}  ${entry.path}\n`;
  });
  return Buffer.from(lines.join(""), "utf8");
}

function validateArchivePath(entryPath) {
  if (!entryPath || entryPath.startsWith("/") || entryPath.endsWith("/") || entryPath.includes("\\")) {
    throw new Error(`非法归档路径: ${entryPath}`);
  }
  const pathBytes = Buffer.byteLength(entryPath, "utf8");
  if (pathBytes > MAX_PATH_BYTES) {
    throw new Error(`归档路径过长 (${pathBytes} > ${MAX_PATH_BYTES}): ${entryPath}`);
  }
  for (const byte of Buffer.from(entryPath, "utf8")) {
    if (byte < 0x20 || byte === 0x7f) {
      throw new Error(`归档路径包含控制字符: ${entryPath}`);
    }
  }
  const segments = entryPath.split("/");
  if (segments.length > MAX_PATH_DEPTH) {
    throw new Error(`归档路径层级超限 (${segments.length} > ${MAX_PATH_DEPTH}): ${entryPath}`);
  }
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new Error(`归档路径包含非法段: ${entryPath}`);
    }
    if (Buffer.byteLength(seg, "utf8") > MAX_SEGMENT_BYTES) {
      throw new Error(`归档路径段过长: ${entryPath}`);
    }
  }
}

export function buildPkzip2(rawEntries) {
  if (rawEntries.length > MAX_ARCHIVE_ENTRIES) {
    throw new Error(`归档条目数 ${rawEntries.length} 超过上限 ${MAX_ARCHIVE_ENTRIES}`);
  }

  const sorted = [...rawEntries].sort((a, b) => compareUtf8Bytes(a.path, b.path));
  const seenLower = new Set();
  let totalInflated = 0;

  for (const entry of sorted) {
    validateArchivePath(entry.path);
    const lower = entry.path.toLowerCase();
    if (seenLower.has(lower)) {
      throw new Error(`归档存在大小写重复条目: ${entry.path}`);
    }
    seenLower.add(lower);

    totalInflated += entry.data.length;
    if (totalInflated > MAX_INFLATED_TOTAL_BYTES) {
      throw new Error(`归档解压总大小超过上限 ${MAX_INFLATED_TOTAL_BYTES} 字节`);
    }
    if (
      (entry.path === "plugin.wasm" || entry.path === "bin/plugin") &&
      entry.data.length > MAX_ARTIFACT_BYTES
    ) {
      throw new Error(`${entry.path} 大小 ${entry.data.length} 超过上限 ${MAX_ARTIFACT_BYTES} 字节`);
    }
    if (entry.data.length >= 0xffffffff) {
      throw new Error(`条目 ${entry.path} 超过 PKZIP 2.0 单文件上限`);
    }
  }

  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const entry of sorted) {
    const nameBuf = Buffer.from(entry.path, "utf8");
    const raw = entry.data;
    const crc = computeCrc32(raw);
    const deflated = zlib.deflateRawSync(raw, { level: zlib.constants.Z_DEFAULT_COMPRESSION });

    const ratioSafe = !(
      raw.length > RATIO_THRESHOLD_BYTES &&
      raw.length > Math.max(deflated.length, 1) * MAX_COMPRESSION_RATIO
    );
    const useDeflate = deflated.length < raw.length && ratioSafe;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : raw;
    const flags = 0x0800; // UTF-8 filenames; no encryption, no data descriptor.

    if (offset >= 0xffffffff || payload.length >= 0xffffffff) {
      throw new Error("归档体积超过 PKZIP 2.0 上限（不支持 Zip64）");
    }

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(payload.length >>> 0, 18);
    lfh.writeUInt32LE(raw.length >>> 0, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4); // UNIX + 2.0
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(payload.length >>> 0, 20);
    cd.writeUInt32LE(raw.length >>> 0, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    const unixMode = entry.path === "bin/plugin" ? 0o100700 : 0o100644;
    cd.writeUInt32LE((unixMode << 16) >>> 0, 38);
    cd.writeUInt32LE(offset >>> 0, 42);

    localParts.push(lfh, nameBuf, payload);
    cdParts.push(cd, nameBuf);
    offset += lfh.length + nameBuf.length + payload.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(cdBuf.length >>> 0, 12);
  eocd.writeUInt32LE(offset >>> 0, 16);
  eocd.writeUInt16LE(0, 20);

  const archive = Buffer.concat([...localParts, cdBuf, eocd]);
  if (archive.length > MAX_PACKAGE_BYTES) {
    throw new Error(`插件包大小 ${archive.length} 字节超过上限 ${MAX_PACKAGE_BYTES} 字节`);
  }
  return archive;
}

export function inspectKpluginArchive(archiveBytes) {
  const buf = Buffer.from(archiveBytes);
  if (buf.length < 22) throw new Error("归档过短，缺少 PKZIP EOCD");
  const eocdPos = buf.length - 22;
  if (buf.readUInt32LE(eocdPos) !== 0x06054b50) {
    throw new Error("未在归档末尾找到合法 EOCD（仅支持无注释的规范 PKZIP 2.0）");
  }
  const totalEntries = buf.readUInt16LE(eocdPos + 10);
  const cdSize = buf.readUInt32LE(eocdPos + 12);
  const cdOffset = buf.readUInt32LE(eocdPos + 16);
  if (cdOffset + cdSize !== eocdPos) {
    throw new Error("中央目录与 EOCD 偏移不一致");
  }

  const entries = new Map();
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error("中央目录条目签名无效");
    }
    const method = buf.readUInt16LE(cursor + 10);
    const crc = buf.readUInt32LE(cursor + 16);
    const compSize = buf.readUInt32LE(cursor + 20);
    const uncompSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const lfhOffset = buf.readUInt32LE(cursor + 42);
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    cursor += 46 + nameLen + extraLen + commentLen;

    if (buf.readUInt32LE(lfhOffset) !== 0x04034b50) {
      throw new Error(`条目 ${name} 的本地文件头签名无效`);
    }
    const lfhNameLen = buf.readUInt16LE(lfhOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(lfhOffset + 28);
    const dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen;
    const payload = buf.subarray(dataStart, dataStart + compSize);
    const raw = method === 0 ? Buffer.from(payload) : zlib.inflateRawSync(payload);
    if (raw.length !== uncompSize) {
      throw new Error(`条目 ${name} 解压长度不符（期望 ${uncompSize}，实际 ${raw.length}）`);
    }
    if (computeCrc32(raw) !== crc) {
      throw new Error(`条目 ${name} CRC-32 校验失败`);
    }
    entries.set(name, raw);
  }

  const sha256SumsRaw = entries.get("SHA256SUMS");
  if (!sha256SumsRaw) throw new Error("插件包缺少 SHA256SUMS");
  const expectedSums = computeSha256Sums(
    [...entries.entries()].map(([p, data]) => ({ path: p, data })),
  );
  if (!sha256SumsRaw.equals(expectedSums)) {
    throw new Error("SHA256SUMS 内容与包内文件哈希不匹配");
  }
  return entries;
}

function validateExecElfBinary(binBytes, declaredArch, filePath) {
  if (!declaredArch || !Object.hasOwn(EXEC_ARCH_TO_ELF_MACHINE, declaredArch)) {
    throw new Error(
      `exec 运行时清单 [plugin].arch 无效（${declaredArch == null ? "缺失" : JSON.stringify(declaredArch)}），仅支持 "linux-x86_64" 或 "linux-aarch64"`,
    );
  }
  if (
    binBytes.length < 64 ||
    binBytes[0] !== 0x7f ||
    binBytes[1] !== 0x45 ||
    binBytes[2] !== 0x4c ||
    binBytes[3] !== 0x46
  ) {
    throw new Error(`exec 产物缺少 \\x7fELF 魔数或不足 64 字节（仅支持 64 位小端 ELF，不支持脚本）: ${filePath}`);
  }
  if (binBytes[4] !== 2 || binBytes[5] !== 1) {
    throw new Error(`exec 产物必须是 64 位小端 ELF（EI_CLASS=2, EI_DATA=1）: ${filePath}`);
  }
  const eType = binBytes.readUInt16LE(16);
  if (eType !== 2 && eType !== 3) {
    throw new Error(`exec 产物必须是可执行 ELF（ET_EXEC=2 或 PIE ET_DYN=3），实际 ${eType}: ${filePath}`);
  }
  const eMachine = binBytes.readUInt16LE(18);
  const expectedMachine = EXEC_ARCH_TO_ELF_MACHINE[declaredArch];
  if (eMachine !== expectedMachine) {
    throw new Error(
      `exec 产物 ELF e_machine=${eMachine} 与清单 [plugin].arch=${declaredArch}（期望 ${expectedMachine}）不匹配: ${filePath}`,
    );
  }
}

function collectOptionalEntries(pluginDir) {
  const entries = [];
  for (const relPath of OPTIONAL_STATIC_FILES) {
    const absPath = path.join(pluginDir, relPath);
    if (!existsSync(absPath)) continue;
    const st = lstatSync(absPath);
    if (st.isSymbolicLink()) {
      throw new Error(`拒绝打包符号链接文件: ${relPath}`);
    }
    if (!st.isFile()) {
      throw new Error(`可选文件不是常规文件: ${relPath}`);
    }
    entries.push({ path: relPath, data: readFileSync(absPath) });
  }

  const assetsRoot = path.join(pluginDir, "assets");
  if (existsSync(assetsRoot)) {
    const rootStat = lstatSync(assetsRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new Error("assets 必须是常规目录（不支持符号链接）");
    }
    const walk = (dir, relPrefix) => {
      const children = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        compareUtf8Bytes(a.name, b.name),
      );
      for (const child of children) {
        if (child.name.startsWith(".")) {
          throw new Error(`assets 目录不允许隐藏文件或点目录: ${relPrefix}/${child.name}`);
        }
        const abs = path.join(dir, child.name);
        const rel = `${relPrefix}/${child.name}`;
        const st = lstatSync(abs);
        if (st.isSymbolicLink()) {
          throw new Error(`assets 目录拒绝符号链接: ${rel}`);
        }
        if (st.isDirectory()) {
          walk(abs, rel);
        } else if (st.isFile()) {
          const lower = child.name.toLowerCase();
          if (!ALLOWED_ASSET_EXTENSIONS.some((ext) => lower.endsWith(ext))) {
            throw new Error(`assets 包含未允许扩展名的文件: ${rel}`);
          }
          entries.push({ path: rel, data: readFileSync(abs) });
        }
      }
    };
    walk(assetsRoot, "assets");
  }
  return entries;
}

export function packKplugin(options, { warn } = {}) {
  const pluginDir = path.resolve(options.pluginDir);
  if (!existsSync(pluginDir) || !statSync(pluginDir).isDirectory()) {
    throw new Error(`插件目录不存在或不是目录: ${pluginDir}`);
  }

  const manifestPath = options.manifestPath
    ? path.resolve(options.manifestPath)
    : path.join(pluginDir, "kino-plugin.toml");
  if (!existsSync(manifestPath) || !statSync(manifestPath).isFile()) {
    throw new Error(`找不到清单文件: ${manifestPath}`);
  }
  const manifestBytes = readFileSync(manifestPath);
  const manifest = parseManifestSummary(manifestBytes);

  const warnFn = options.warn ?? warn;
  checkPluginDirChangelog({
    pluginDir,
    pluginVersion: manifest.version,
    requireChangelog: Boolean(options.signingKeyFile || options.requireChangelog),
    ...(warnFn ? { warn: warnFn } : {}),
  });

  let artifactEntry;
  if (manifest.runtime === "wasm") {
    const wasmFile = options.wasmPath
      ? path.resolve(options.wasmPath)
      : path.join(pluginDir, "plugin.wasm");
    if (!existsSync(wasmFile) || !statSync(wasmFile).isFile()) {
      throw new Error(`找不到 WASM 产物文件: ${wasmFile}（可用 --wasm-path 指定）`);
    }
    const wasmBytes = readFileSync(wasmFile);
    if (
      wasmBytes.length < 4 ||
      wasmBytes[0] !== 0x00 ||
      wasmBytes[1] !== 0x61 ||
      wasmBytes[2] !== 0x73 ||
      wasmBytes[3] !== 0x6d
    ) {
      throw new Error(`WASM 产物缺少 \\0asm 魔数: ${wasmFile}`);
    }
    artifactEntry = { path: "plugin.wasm", data: wasmBytes };
  } else {
    const binFile = options.binPath
      ? path.resolve(options.binPath)
      : path.join(pluginDir, "bin", "plugin");
    if (!existsSync(binFile) || !statSync(binFile).isFile()) {
      throw new Error(`找不到原生可执行文件: ${binFile}（可用 --bin-path 指定）`);
    }
    const binBytes = readFileSync(binFile);
    validateExecElfBinary(binBytes, manifest.arch, binFile);
    artifactEntry = { path: "bin/plugin", data: binBytes };
  }

  const entries = [
    { path: "kino-plugin.toml", data: manifestBytes },
    artifactEntry,
    ...collectOptionalEntries(pluginDir),
  ];

  const sha256SumsBytes = computeSha256Sums(entries);
  entries.push({ path: "SHA256SUMS", data: sha256SumsBytes });

  let keyId = null;
  if (options.signingKeyFile) {
    const pemBuffer = readCheckedSigningKeyPem(options.signingKeyFile);
    const signed = signBytesEd25519(sha256SumsBytes, pemBuffer);
    keyId = signed.keyId;
    entries.push({ path: "SIGNATURE", data: signed.signatureJson });
  }

  const archiveBytes = buildPkzip2(entries);
  const defaultName = `${manifest.id}-${manifest.version}-${manifest.platform}.kplugin`;
  const outPath = path.resolve(options.out ?? defaultName);
  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, archiveBytes);

  const sha256 = crypto.createHash("sha256").update(archiveBytes).digest("hex");
  return {
    id: manifest.id,
    version: manifest.version,
    runtime: manifest.runtime,
    protocol: manifest.protocol,
    arch: manifest.arch,
    platform: manifest.platform,
    provides: manifest.provides,
    outPath,
    size: archiveBytes.length,
    sha256,
    signed: keyId !== null,
    keyId,
    entries: entries.map((e) => e.path).sort(compareUtf8Bytes),
  };
}

export function parseCliArgs(argv) {
  const opts = {
    pluginDir: null,
    out: null,
    signingKeyFile: null,
    manifestPath: null,
    wasmPath: null,
    binPath: null,
    requireChangelog: false,
    json: false,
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
      case "--plugin-dir":
        opts.pluginDir = nextValue();
        break;
      case "--out":
        opts.out = nextValue();
        break;
      case "--signing-key-file":
        opts.signingKeyFile = nextValue();
        break;
      case "--manifest-path":
        opts.manifestPath = nextValue();
        break;
      case "--wasm-path":
        opts.wasmPath = nextValue();
        break;
      case "--bin-path":
        opts.binPath = nextValue();
        break;
      case "--require-changelog":
        if (eqIdx !== -1) throw new Error("--require-changelog 不接受参数值");
        opts.requireChangelog = true;
        break;
      case "--json":
        if (eqIdx !== -1) throw new Error("--json 不接受参数值");
        opts.json = true;
        break;
      case "--help":
      case "-h":
        console.log(
          "用法: node scripts/pack-kplugin.mjs --plugin-dir <DIR> [--out <FILE.kplugin>] [--wasm-path <WASM>] [--bin-path <BIN>] [--manifest-path <TOML>] [--signing-key-file <PEM>] [--require-changelog] [--json]",
        );
        process.exit(0);
        break;
      default:
        throw new Error(`未知参数: ${flag}`);
    }
  }

  if (!opts.pluginDir) {
    throw new Error("缺少必填参数 --plugin-dir");
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const result = packKplugin(opts);
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`已生成 .kplugin 安装包: ${result.outPath}`);
      console.log(`  plugin_id : ${result.id}`);
      console.log(`  version   : ${result.version}`);
      console.log(`  runtime   : ${result.runtime}${result.protocol ? ` (${result.protocol})` : ""}`);
      console.log(`  platform  : ${result.platform}`);
      console.log(`  size      : ${result.size} bytes`);
      console.log(`  sha256    : ${result.sha256}`);
      console.log(`  signed    : ${result.signed ? `yes (key_id=${result.keyId})` : "no"}`);
      console.log(`  entries   : ${result.entries.join(", ")}`);
    }
  } catch (err) {
    console.error(`pack-kplugin 失败: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
