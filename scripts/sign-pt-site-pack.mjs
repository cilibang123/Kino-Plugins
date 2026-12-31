#!/usr/bin/env node
// Validates, Ed25519-signs (with `kino-pt-site-pack-v1\0` domain separation), and verifies
// official PT site config packs (`pt-sites/pack.json` + `pt-sites/pack.json.sig`).

import crypto from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  readCheckedSigningKeyPem,
  signBytesEd25519,
  verifySignatureEd25519,
} from "./pack-kplugin.mjs";

export const PT_SITE_PACK_SCHEMA_VERSION = "ptsite.pack.v1";
export const PT_SITE_PACK_SIGNATURE_DOMAIN = Buffer.from("kino-pt-site-pack-v1\0", "utf8");
export const MAX_PACK_BYTES = 8 * 1024 * 1024;
export const MAX_SIG_BYTES = 4 * 1024;

export function validatePackBytes(packBytes) {
  if (!Buffer.isBuffer(packBytes) || packBytes.length === 0) {
    throw new Error("pack.json 为空");
  }
  if (packBytes.length > MAX_PACK_BYTES) {
    throw new Error(`pack.json 超过大小上限 ${MAX_PACK_BYTES} 字节（实际 ${packBytes.length} 字节）`);
  }
  let parsed;
  try {
    parsed = JSON.parse(packBytes.toString("utf8"));
  } catch (err) {
    throw new Error(`pack.json JSON 解析失败: ${err.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("pack.json 顶层必须是 JSON 对象");
  }
  if (parsed.schema_version !== PT_SITE_PACK_SCHEMA_VERSION) {
    throw new Error(
      `pack.json schema_version 无效: ${JSON.stringify(parsed.schema_version)}（期望 ${PT_SITE_PACK_SCHEMA_VERSION}）`,
    );
  }
  const version = typeof parsed.version === "string" ? parsed.version.trim() : "";
  if (!version || !/^\d+(?:\.\d+)*$/.test(version)) {
    throw new Error(`pack.json 缺少有效的点分数字版本号: ${JSON.stringify(parsed.version)}`);
  }
  if (!Array.isArray(parsed.definitions) || parsed.definitions.length === 0) {
    throw new Error("pack.json 必须包含非空 definitions 数组");
  }
  return { version, count: parsed.definitions.length };
}

export function signPtSitePack({ packPath, sigPath, signingKeyFile }) {
  const packBytes = readFileSync(packPath);
  const meta = validatePackBytes(packBytes);
  const pem = readCheckedSigningKeyPem(signingKeyFile);
  const { keyId, signatureJson } = signBytesEd25519(
    packBytes,
    pem,
    PT_SITE_PACK_SIGNATURE_DOMAIN,
  );
  writeFileSync(sigPath, signatureJson, "utf8");
  return { ...meta, keyId, packBytes: packBytes.length, sigPath };
}

export function verifyPtSitePack({ packPath, sigPath, verifyKeyFile = null }) {
  const packBytes = readFileSync(packPath);
  const meta = validatePackBytes(packBytes);
  if (!existsSync(sigPath)) {
    throw new Error(`缺少签名文件: ${sigPath}`);
  }
  const sigBytes = readFileSync(sigPath);
  if (sigBytes.length > MAX_SIG_BYTES) {
    throw new Error(`pack.json.sig 超过上限 ${MAX_SIG_BYTES} 字节（实际 ${sigBytes.length} 字节）`);
  }
  let parsedSig;
  try {
    parsedSig = JSON.parse(sigBytes.toString("utf8"));
  } catch (err) {
    throw new Error(`pack.json.sig JSON 格式无效: ${err.message}`);
  }
  const keys = Object.keys(parsedSig ?? {}).sort();
  if (keys.length !== 2 || keys[0] !== "key_id" || keys[1] !== "signature") {
    throw new Error('pack.json.sig 只能包含 "key_id" 与 "signature" 两个字段');
  }
  if (!/^[0-9a-f]{16}$/.test(String(parsedSig.key_id))) {
    throw new Error(`pack.json.sig key_id 无效: ${JSON.stringify(parsedSig.key_id)}`);
  }
  if (Buffer.from(String(parsedSig.signature), "base64").length !== 64) {
    throw new Error("pack.json.sig 中的 Ed25519 签名长度不为 64 字节");
  }
  if (verifyKeyFile) {
    const pubKey = crypto.createPublicKey(readFileSync(verifyKeyFile));
    verifySignatureEd25519(packBytes, sigBytes, pubKey, PT_SITE_PACK_SIGNATURE_DOMAIN);
  }
  return { ...meta, keyId: parsedSig.key_id, packBytes: packBytes.length };
}

function parseCli(argv) {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const opts = {
    packPath: path.join(repoRoot, "pt-sites/pack.json"),
    sigPath: null,
    signingKeyFile: null,
    verifyKeyFile: null,
    check: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--pack") opts.packPath = path.resolve(argv[++i] ?? "");
    else if (arg === "--sig") opts.sigPath = path.resolve(argv[++i] ?? "");
    else if (arg === "--signing-key-file") opts.signingKeyFile = path.resolve(argv[++i] ?? "");
    else if (arg === "--verify-key-file") opts.verifyKeyFile = path.resolve(argv[++i] ?? "");
    else if (arg === "--check") opts.check = true;
    else throw new Error(`未知参数: ${arg}`);
  }
  if (!opts.sigPath) opts.sigPath = `${opts.packPath}.sig`;
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const opts = parseCli(process.argv.slice(2));
  if (opts.signingKeyFile) {
    const res = signPtSitePack(opts);
    console.log(
      `已签名 pt-sites pack v${res.version}（${res.count} 个站点，${res.packBytes} B，key_id=${res.keyId}）-> ${res.sigPath}`,
    );
  }
  if (opts.check || !opts.signingKeyFile) {
    const res = verifyPtSitePack(opts);
    console.log(
      `校验通过 pt-sites pack v${res.version}（${res.count} 个站点，${res.packBytes} B，key_id=${res.keyId}）`,
    );
  }
}
