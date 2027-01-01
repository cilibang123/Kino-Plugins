import assert from "node:assert/strict";
import crypto from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildCatalog,
  MARKET_INDEX_SIGNATURE_DOMAIN,
  parseCliArgs as parseCatalogCliArgs,
  validatePluginEntry,
} from "./build-catalog.mjs";
import { checkDocLinks } from "./check-doc-links.mjs";
import {
  computeKeyId,
  extractEd25519PublicKeyRaw,
  inspectKpluginArchive,
  MAX_PACKAGE_BYTES,
  packKplugin,
  parseCliArgs as parsePackCliArgs,
  verifySignatureEd25519,
} from "./pack-kplugin.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEST_TMP_BASE = process.env.CANVAS_TASK_ARTIFACTS || os.tmpdir();

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(TEST_TMP_BASE, "kino-plugins-test-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeValidCommunityEntry(overrides = {}) {
  return {
    id: "alice-demo-task",
    name: "Alice 定时任务示例",
    summary: "测试用社区多版本插件",
    description: "用于单元测试验证多版本、预发布与撤回逻辑。",
    category: "automation",
    author: "alice",
    homepage: "https://github.com/alice/kino-demo-task",
    source: "https://github.com/alice/kino-demo-task",
    license: "MIT",
    origin: "community",
    latest: "1.1.0",
    versions: [
      {
        version: "1.2.0-beta.1",
        prerelease: true,
        released_at: "2026-12-08T10:00:00Z",
        yanked: null,
        notes: "测试版提供原生常驻 KPRC 双架构包",
        runtime: "exec",
        protocol: "kprc",
        min_contract: "^2.0",
        capabilities: ["scheduled_task"],
        permissions_summary: {
          network: true,
          operations: [],
          paths: [],
          callbacks: [],
        },
        artifacts: [
          {
            platform: "linux-x86_64",
            url: "https://github.com/alice/kino-demo-task/releases/download/v1.2.0-beta.1/alice-demo-task-1.2.0-beta.1-linux-x86_64.kplugin",
            sha256: "b".repeat(64),
            size: 1204000,
          },
          {
            platform: "linux-aarch64",
            url: "https://github.com/alice/kino-demo-task/releases/download/v1.2.0-beta.1/alice-demo-task-1.2.0-beta.1-linux-aarch64.kplugin",
            sha256: "c".repeat(64),
            size: 1150000,
          },
        ],
      },
      {
        version: "1.1.0",
        prerelease: false,
        released_at: "2026-12-05T10:00:00Z",
        yanked: null,
        notes: "修复问题并优化日志",
        runtime: "wasm",
        min_contract: "^2.0",
        capabilities: ["scheduled_task"],
        permissions_summary: {
          network: true,
          operations: ["notify:send"],
          paths: [],
          callbacks: [],
        },
        artifacts: [
          {
            platform: "any",
            url: "https://github.com/alice/kino-demo-task/releases/download/v1.1.0/alice-demo-task-1.1.0-any.kplugin",
            sha256: "d".repeat(64),
            size: 51200,
          },
        ],
      },
      {
        version: "1.0.0",
        prerelease: false,
        released_at: "2026-12-01T10:00:00Z",
        yanked: "存在边界问题，请升级至 1.1.0",
        notes: "首发版本",
        runtime: "wasm",
        min_contract: "^2.0",
        capabilities: ["scheduled_task"],
        permissions_summary: {
          network: true,
          operations: ["notify:send"],
          paths: [],
          callbacks: [],
        },
        artifacts: [
          {
            platform: "any",
            url: "https://github.com/alice/kino-demo-task/releases/download/v1.0.0/alice-demo-task-1.0.0-any.kplugin",
            sha256: "a".repeat(64),
            size: 48120,
          },
        ],
      },
    ],
    ...overrides,
  };
}

function makeMinimalWasm() {
  return Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
}

function makeMinimalElf64(eMachine, { eiClass = 2, eiData = 1, eType = 3 } = {}) {
  const buf = Buffer.alloc(64);
  buf[0] = 0x7f;
  buf[1] = 0x45; // E
  buf[2] = 0x4c; // L
  buf[3] = 0x46; // F
  buf[4] = eiClass; // ELFCLASS64 = 2
  buf[5] = eiData; // ELFDATA2LSB = 1
  buf[6] = 1; // EV_CURRENT
  buf.writeUInt16LE(eType, 16); // ET_EXEC = 2, ET_DYN (PIE) = 3
  buf.writeUInt16LE(eMachine, 18);
  buf.writeUInt32LE(1, 20);
  buf.writeUInt16LE(64, 52);
  return buf;
}

describe("build-catalog.mjs", () => {
  it("validates templates/plugin.json cleanly", () => {
    const templatePath = path.join(REPO_ROOT, "templates", "plugin.json");
    const parsed = JSON.parse(readFileSync(templatePath, "utf8"));
    const validated = validatePluginEntry(parsed, `${parsed.id}.json`);
    assert.equal(validated.id, "author-my-plugin");
    assert.equal(validated.origin, "community");
    assert.equal(validated.versions.length, 2);
  });

  it("builds deterministic multi-version index.json and passes --check", () => {
    withTempDir((dir) => {
      const pluginsDir = path.join(dir, "plugins");
      const outPath = path.join(dir, "index.json");
      const entryA = makeValidCommunityEntry({ id: "zeta-plugin" });
      const entryB = makeValidCommunityEntry({ id: "alpha-plugin" });

      mkdirSync(pluginsDir, { recursive: true });
      writeFileSync(path.join(pluginsDir, "zeta-plugin.json"), JSON.stringify(entryA, null, 2));
      writeFileSync(path.join(pluginsDir, "alpha-plugin.json"), JSON.stringify(entryB, null, 2));

      const res1 = buildCatalog({
        pluginsDir,
        out: outPath,
        generatedAt: "2026-12-08T15:00:00Z",
      });
      assert.equal(res1.pluginCount, 2);
      assert.equal(res1.signed, false);
      assert.equal(res1.keyId, null);

      const firstRaw = readFileSync(outPath, "utf8");
      const doc = JSON.parse(firstRaw);
      assert.equal(doc.schema, 1);
      assert.equal(doc.repository, "https://github.com/cilibang123/Kino-Plugins");
      assert.deepEqual(
        doc.plugins.map((p) => p.id),
        ["alpha-plugin", "zeta-plugin"],
      );
      // Versions sorted descending by SemVer: 1.2.0-beta.1 > 1.1.0 > 1.0.0
      assert.deepEqual(
        doc.plugins[0].versions.map((v) => v.version),
        ["1.2.0-beta.1", "1.1.0", "1.0.0"],
      );
      assert.equal(doc.plugins[0].versions[0].min_contract, "^2.0");
      assert.equal(doc.plugins[0].versions[0].protocol, "kprc");
      // Artifacts sorted ascending by platform
      assert.deepEqual(
        doc.plugins[0].versions[0].artifacts.map((a) => a.platform),
        ["linux-aarch64", "linux-x86_64"],
      );

      // Deterministic rebuild without --generated-at preserves timestamp & bytes
      buildCatalog({ pluginsDir, out: outPath });
      assert.equal(readFileSync(outPath, "utf8"), firstRaw);

      // --check passes
      const checked = buildCatalog({ pluginsDir, out: outPath, check: true });
      assert.equal(checked.pluginCount, 2);

      // Tampering index.json fails --check
      writeFileSync(outPath, firstRaw.replace("Alice 定时任务示例", "篡改名称"));
      assert.throws(
        () => buildCatalog({ pluginsDir, out: outPath, check: true }),
        /--check 失败/,
      );
    });
  });

  it("rejects community submissions spoofing reserved official IDs (kino, kino-*, kino_*, bark, etc.)", () => {
    for (const badId of [
      "kino",
      "kino-fake",
      "kino_fake",
      "kino-p115-checkin",
      "bark",
      "telegram",
      "wecom",
      "webhook",
    ]) {
      const entry = makeValidCommunityEntry({ id: badId, origin: "community" });
      assert.throws(
        () => validatePluginEntry(entry, `${badId}.json`, { allowOfficial: false }),
        /严禁冒用官方保留 ID/,
      );
    }

    // Even claiming origin="official" without --allow-official must be rejected
    const spoofedOfficial = makeValidCommunityEntry({ id: "kino-spoof", origin: "official" });
    assert.throws(
      () => validatePluginEntry(spoofedOfficial, "kino-spoof.json", { allowOfficial: false }),
      /--allow-official/,
    );

    // Allowed when explicitly running with --allow-official (including closed-source Proprietary license & source: null)
    const closedOfficial = makeValidCommunityEntry({
      id: "kino-spoof",
      origin: "official",
      source: null,
      license: "Proprietary",
    });
    const allowed = validatePluginEntry(closedOfficial, "kino-spoof.json", { allowOfficial: true });
    assert.equal(allowed.id, "kino-spoof");
    assert.equal(allowed.origin, "official");
    assert.equal(allowed.license, "Proprietary");
    assert.equal(allowed.source, null);
  });

  it("rejects dotted plugin IDs, non-HTTPS URLs, mutable latest URLs, bad SHA-256, and oversized packages", () => {
    // Dotted ID rejected (PG constraint) & host route ID "market" rejected (105-1 P1-5)
    assert.throws(
      () => validatePluginEntry(makeValidCommunityEntry({ id: "alice.dotted" }), "alice.dotted.json"),
      /禁止点号/,
    );
    assert.throws(
      () => validatePluginEntry(makeValidCommunityEntry({ id: "market" }), "market.json"),
      /宿主保留路由名称/,
    );

    // Filename != id rejected
    assert.throws(
      () => validatePluginEntry(makeValidCommunityEntry(), "wrong-name.json"),
      /文件名必须严格等于/,
    );

    // Non-HTTPS artifact URL rejected
    const httpEntry = makeValidCommunityEntry();
    httpEntry.versions[1].artifacts[0].url = "http://example.com/releases/v1.1.0/a.kplugin";
    assert.throws(
      () => validatePluginEntry(httpEntry, `${httpEntry.id}.json`),
      /必须使用 https:\/\//,
    );

    // Mutable /releases/latest/ URL rejected
    const latestUrlEntry = makeValidCommunityEntry();
    latestUrlEntry.versions[1].artifacts[0].url =
      "https://github.com/alice/repo/releases/latest/download/a.kplugin";
    assert.throws(
      () => validatePluginEntry(latestUrlEntry, `${latestUrlEntry.id}.json`),
      /禁止使用可覆盖的 latest 链接/,
    );

    // Bad SHA-256 (uppercase / short) rejected
    const badShaEntry = makeValidCommunityEntry();
    badShaEntry.versions[1].artifacts[0].sha256 = "A".repeat(64);
    assert.throws(
      () => validatePluginEntry(badShaEntry, `${badShaEntry.id}.json`),
      /64 位小写十六进制/,
    );

    // Oversized package > 50 MiB rejected
    const hugeEntry = makeValidCommunityEntry();
    hugeEntry.versions[1].artifacts[0].size = MAX_PACKAGE_BYTES + 1;
    assert.throws(
      () => validatePluginEntry(hugeEntry, `${hugeEntry.id}.json`),
      /50 MiB/,
    );

    // latest pointing to yanked version rejected
    const yankedLatest = makeValidCommunityEntry({ latest: "1.0.0" });
    assert.throws(
      () => validatePluginEntry(yankedLatest, `${yankedLatest.id}.json`),
      /已被标记为 yanked/,
    );

    // Duplicate SemVer rejected
    const dupVer = makeValidCommunityEntry();
    dupVer.versions.push({ ...dupVer.versions[1] });
    assert.throws(
      () => validatePluginEntry(dupVer, `${dupVer.id}.json`),
      /重复版本号/,
    );

    // Non-105-1 category values (e.g. legacy "task" / "utility") rejected
    for (const badCat of ["task", "utility", "integration"]) {
      assert.throws(
        () => validatePluginEntry(makeValidCommunityEntry({ category: badCat }), "alice-demo-task.json"),
        /category 无效/,
      );
    }

    // Kebab-case capability rejected with snake_case hint
    const kebabCap = makeValidCommunityEntry();
    kebabCap.versions[1].capabilities = ["segment-provider"];
    assert.throws(
      () => validatePluginEntry(kebabCap, `${kebabCap.id}.json`),
      /snake_case.*segment_provider/,
    );

    // WASM accepts wasm32-wasip2 and rejects linux-x86_64 & protocol;
    // exec accepts kprc (or omitted protocol) + linux-x86_64/linux-aarch64 and rejects oneshot / any / wasm32-wasip2
    const wasmTargetEntry = makeValidCommunityEntry();
    wasmTargetEntry.versions[1].artifacts[0].platform = "wasm32-wasip2";
    assert.equal(
      validatePluginEntry(wasmTargetEntry, `${wasmTargetEntry.id}.json`).versions[1].artifacts[0].platform,
      "wasm32-wasip2",
    );

    const execOmittedProtocol = makeValidCommunityEntry();
    delete execOmittedProtocol.versions[0].protocol;
    assert.equal(
      validatePluginEntry(execOmittedProtocol, `${execOmittedProtocol.id}.json`).versions[0].runtime,
      "exec",
    );

    const badWasmPlatform = makeValidCommunityEntry();
    badWasmPlatform.versions[1].artifacts[0].platform = "linux-x86_64";
    assert.throws(
      () => validatePluginEntry(badWasmPlatform, `${badWasmPlatform.id}.json`),
      /wasm 运行时插件仅允许/,
    );

    const badWasmProtocol = makeValidCommunityEntry();
    badWasmProtocol.versions[1].protocol = "kprc";
    assert.throws(
      () => validatePluginEntry(badWasmProtocol, `${badWasmProtocol.id}.json`),
      /protocol 仅适用于 runtime = "exec"/,
    );

    const badExecOneshot = makeValidCommunityEntry();
    badExecOneshot.versions[0].protocol = "oneshot";
    assert.throws(
      () => validatePluginEntry(badExecOneshot, `${badExecOneshot.id}.json`),
      /protocol 仅支持 "kprc"/,
    );

    const badExecAnyPlatform = makeValidCommunityEntry();
    badExecAnyPlatform.versions[0].artifacts = [
      {
        platform: "any",
        url: "https://github.com/alice/kino-demo-task/releases/download/v1.2.0-beta.1/alice-demo-task-1.2.0-beta.1-any.kplugin",
        sha256: "e".repeat(64),
        size: 1204000,
      },
    ];
    assert.throws(
      () => validatePluginEntry(badExecAnyPlatform, `${badExecAnyPlatform.id}.json`),
      /exec 运行时插件仅允许 platform = "linux-x86_64" 或 "linux-aarch64"/,
    );

    const badExecWasmPlatform = makeValidCommunityEntry();
    badExecWasmPlatform.versions[0].artifacts[0].platform = "wasm32-wasip2";
    assert.throws(
      () => validatePluginEntry(badExecWasmPlatform, `${badExecWasmPlatform.id}.json`),
      /exec 运行时插件仅允许 platform = "linux-x86_64" 或 "linux-aarch64"/,
    );
  });

  it("enforces release notes length/placeholder rules and strict descending SemVer version order", () => {
    // Non-descending versions order rejected
    const outOfOrder = makeValidCommunityEntry();
    outOfOrder.versions = [outOfOrder.versions[2], outOfOrder.versions[1], outOfOrder.versions[0]];
    assert.throws(
      () => validatePluginEntry(outOfOrder, `${outOfOrder.id}.json`),
      /未按 SemVer 严格降序排列/,
    );

    // Empty / control-only notes on non-yanked version rejected
    for (const emptyNotes of ["", "   \n\t  ", "\uFEFF\u200E\x00"]) {
      const e = makeValidCommunityEntry();
      e.versions[1].notes = emptyNotes;
      assert.throws(() => validatePluginEntry(e, `${e.id}.json`), /notes 不能为空/);
    }

    // Placeholder notes on non-yanked version rejected
    for (const ph of [
      "TODO",
      "TBD",
      "N/A",
      "...",
      "无",
      "待补充",
      "Official release plugins-v2.0.0",
      "- TODO",
    ]) {
      const e = makeValidCommunityEntry();
      e.versions[1].notes = ph;
      assert.throws(() => validatePluginEntry(e, `${e.id}.json`), /不能使用占位词/);
    }

    // Oversized notes (> 4000 Unicode code points) rejected; 4000 Unicode code points accepted
    const exact4000 = makeValidCommunityEntry();
    exact4000.versions[1].notes = "🚀".repeat(4000);
    assert.equal(validatePluginEntry(exact4000, `${exact4000.id}.json`).versions[1].notes.length, 8000);

    const over4000 = makeValidCommunityEntry();
    over4000.versions[1].notes = "文".repeat(4001);
    assert.throws(() => validatePluginEntry(over4000, `${over4000.id}.json`), /超过上限 4000 字符/);

    // Yanked version may have empty/placeholder notes, still bounded by 4000 chars
    const yankedEmpty = makeValidCommunityEntry();
    yankedEmpty.versions[2].notes = "";
    assert.equal(validatePluginEntry(yankedEmpty, `${yankedEmpty.id}.json`).versions[2].notes, "");
  });

  it("signs index.json with ephemeral Ed25519 key pair and verifies index.json.sig", () => {
    withTempDir((dir) => {
      const pluginsDir = path.join(dir, "plugins");
      mkdirSync(pluginsDir, { recursive: true });
      const entry = makeValidCommunityEntry({ id: "kino-theintrodb", origin: "official" });
      writeFileSync(path.join(pluginsDir, "kino-theintrodb.json"), JSON.stringify(entry, null, 2));

      const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
      const privPem = privateKey.export({ type: "pkcs8", format: "pem" });
      const pubPem = publicKey.export({ type: "spki", format: "pem" });
      const expectedKeyId = computeKeyId(extractEd25519PublicKeyRaw(publicKey));

      const privPath = path.join(dir, "ephemeral-ed25519.pem");
      const pubPath = path.join(dir, "ephemeral-ed25519.pub.pem");
      writeFileSync(privPath, privPem, { mode: 0o600 });
      chmodSync(privPath, 0o600);
      writeFileSync(pubPath, pubPem, { mode: 0o644 });

      const outPath = path.join(dir, "index.json");
      const sigPath = path.join(dir, "index.json.sig");

      const res = buildCatalog({
        pluginsDir,
        out: outPath,
        sigOut: sigPath,
        signingKeyFile: privPath,
        allowOfficial: true,
        generatedAt: "2026-12-08T16:00:00Z",
      });

      assert.equal(res.signed, true);
      assert.equal(res.keyId, expectedKeyId);

      const indexBytes = readFileSync(outPath);
      const sigBytes = readFileSync(sigPath);
      const verified = verifySignatureEd25519(
        indexBytes,
        sigBytes,
        pubPem,
        MARKET_INDEX_SIGNATURE_DOMAIN,
      );
      assert.equal(verified.valid, true);
      assert.equal(verified.keyId, expectedKeyId);

      // Raw signature without domain prefix MUST fail domain-separated verification (105-1 P1-1)
      assert.throws(() => verifySignatureEd25519(indexBytes, sigBytes, pubPem), /验证失败/);

      // --check with --verify-key-file succeeds
      const checked = buildCatalog({
        pluginsDir,
        out: outPath,
        sigOut: sigPath,
        verifyKeyFile: pubPath,
        allowOfficial: true,
        check: true,
      });
      assert.equal(checked.signed, true);
      assert.equal(checked.keyId, expectedKeyId);

      // Tampering index.json fails Ed25519 verification
      const tampered = Buffer.from(indexBytes.toString("utf8").replace("首发版本", "篡改版本"), "utf8");
      assert.throws(
        () => verifySignatureEd25519(tampered, sigBytes, pubPem, MARKET_INDEX_SIGNATURE_DOMAIN),
        /验证失败/,
      );

      // Extra unknown fields in index.json.sig rejected (matches Rust RawSignature deny_unknown_fields)
      const parsedSig = JSON.parse(sigBytes.toString("utf8"));
      const sigWithExtra = Buffer.from(
        JSON.stringify({ ...parsedSig, algorithm: "ed25519" }),
        "utf8",
      );
      assert.throws(
        () => verifySignatureEd25519(indexBytes, sigWithExtra, pubPem, MARKET_INDEX_SIGNATURE_DOMAIN),
        /只能包含/,
      );
      writeFileSync(sigPath, sigWithExtra);
      assert.throws(
        () =>
          buildCatalog({
            pluginsDir,
            out: outPath,
            sigOut: sigPath,
            allowOfficial: true,
            check: true,
          }),
        /只能包含/,
      );
      writeFileSync(sigPath, sigBytes);
      assert.equal(existsSync(sigPath), true);

      // Unsigned rebuild MUST remove stale index.json.sig (P2-4)
      const unsignedRes = buildCatalog({
        pluginsDir,
        out: outPath,
        sigOut: sigPath,
        allowOfficial: true,
        generatedAt: "2026-12-08T16:05:00Z",
      });
      assert.equal(unsignedRes.signed, false);
      assert.equal(existsSync(sigPath), false);

      // World-readable private key file rejected
      chmodSync(privPath, 0o644);
      assert.throws(
        () =>
          buildCatalog({
            pluginsDir,
            out: outPath,
            signingKeyFile: privPath,
            allowOfficial: true,
          }),
        /权限过宽/,
      );

      // Raw signing key CLI flag rejected
      assert.throws(() => parseCatalogCliArgs(["--signing-key", "secret"]), /禁止通过命令行参数传递私钥/);
    });
  });
});

describe("pack-kplugin.mjs", () => {
  it("packs examples/rust-wasm-minimal with a valid WASM header and packs/signs exec/kprc dual-arch ELFs", () => {
    withTempDir((dir) => {
      // 1. Pack examples/rust-wasm-minimal with a minimal valid WASM binary (\0asm v1)
      const wasmBin = path.join(dir, "minimal.wasm");
      writeFileSync(wasmBin, makeMinimalWasm());
      const wasmOut = path.join(dir, "example-rust-wasm.kplugin");
      const wasmRes = packKplugin({
        pluginDir: path.join(REPO_ROOT, "examples", "rust-wasm-minimal"),
        wasmPath: wasmBin,
        out: wasmOut,
      });
      assert.equal(wasmRes.id, "example-rust-wasm");
      assert.equal(wasmRes.runtime, "wasm");
      assert.equal(wasmRes.protocol, null);
      assert.equal(wasmRes.platform, "any");
      assert.match(wasmRes.sha256, /^[a-f0-9]{64}$/);
      assert.ok(wasmRes.size > 0);

      const wasmEntries = inspectKpluginArchive(readFileSync(wasmOut));
      assert.ok(wasmEntries.has("kino-plugin.toml"));
      assert.ok(wasmEntries.has("plugin.wasm"));
      assert.ok(wasmEntries.has("SHA256SUMS"));
      assert.match(wasmEntries.get("kino-plugin.toml").toString("utf8"), /contract = "\^3\.0"/);

      // 2. Pack exec/kprc dual-arch ELFs (linux-x86_64 & linux-aarch64) with Ed25519 signature verification
      const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
      const privPath = path.join(dir, "pack-test.pem");
      writeFileSync(privPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
      chmodSync(privPath, 0o600);

      for (const { arch, eMachine, protocolLine } of [
        { arch: "linux-x86_64", eMachine: 62, protocolLine: 'protocol = "kprc"\n' },
        { arch: "linux-aarch64", eMachine: 183, protocolLine: "" },
      ]) {
        const pluginDir = path.join(dir, `kprc-${arch}`);
        mkdirSync(path.join(pluginDir, "bin"), { recursive: true });
        writeFileSync(
          path.join(pluginDir, "kino-plugin.toml"),
          `[plugin]
id = "example-rust-kprc"
name = "Rust KPRC 原生示例"
version = "0.2.0"
description = "测试 exec/kprc 双架构 ELF 打包与 Ed25519 验签"
publisher = "Test"
contract = "^2.0"
runtime = "exec"
${protocolLine}arch = "${arch}"

[permissions]
network = true

[provides.scheduled-task]
key = "sync"
display-name = "原生同步任务"
`,
        );
        writeFileSync(path.join(pluginDir, "bin", "plugin"), makeMinimalElf64(eMachine));
        writeFileSync(
          path.join(pluginDir, "CHANGELOG.md"),
          "# Changelog\n\n## 0.2.0 (2026-12-10)\n- 支持双架构原生 KPRC 二进制与 Ed25519 验签\n",
        );

        const outPath = path.join(dir, `example-rust-kprc-0.2.0-${arch}.kplugin`);
        const res = packKplugin({
          pluginDir,
          out: outPath,
          signingKeyFile: privPath,
        });
        assert.equal(res.id, "example-rust-kprc");
        assert.equal(res.runtime, "exec");
        assert.equal(res.protocol, "kprc");
        assert.equal(res.platform, arch);
        assert.equal(res.signed, true);

        const entries = inspectKpluginArchive(readFileSync(outPath));
        assert.ok(entries.has("kino-plugin.toml"));
        assert.ok(entries.has("bin/plugin"));
        assert.ok(entries.has("SHA256SUMS"));
        assert.ok(entries.has("SIGNATURE"));
        const sigCheck = verifySignatureEd25519(
          entries.get("SHA256SUMS"),
          entries.get("SIGNATURE"),
          publicKey,
        );
        assert.equal(sigCheck.valid, true);
        assert.equal(sigCheck.keyId, res.keyId);
      }
    });
  });

  it("enforces 2.0 fail-closed checks (rejects oneshot, arch=any, shebang/bad ELF, wasm protocol/arch, raw key flags)", () => {
    withTempDir((dir) => {
      const elfDir = path.join(dir, "elf-plugin");
      mkdirSync(path.join(elfDir, "bin"), { recursive: true });
      const writeManifest = (body) => writeFileSync(path.join(elfDir, "kino-plugin.toml"), body);

      // Valid exec/kprc manifest for ELF checks
      const validX64Manifest = `[plugin]
id = "test-elf-plugin"
name = "ELF 测试"
version = "0.1.0"
description = "测试 ELF 架构校验"
publisher = "Test"
contract = "^2.0"
runtime = "exec"
protocol = "kprc"
arch = "linux-x86_64"

[permissions]
network = false

[provides.scheduled-task]
key = "run"
display-name = "测试任务"
`;
      writeManifest(validX64Manifest);

      // Mismatched aarch64 ELF fails
      const binFile = path.join(elfDir, "bin", "plugin");
      writeFileSync(binFile, makeMinimalElf64(183));
      assert.throws(
        () => packKplugin({ pluginDir: elfDir, out: path.join(dir, "bad-arch.kplugin") }),
        /e_machine=183.*不匹配/,
      );

      // Shebang script masquerading as ELF fails closed
      writeFileSync(binFile, "#!/bin/sh\necho '{}'\n");
      assert.throws(
        () => packKplugin({ pluginDir: elfDir, out: path.join(dir, "bad-shebang.kplugin") }),
        /ELF 魔数/,
      );

      // 32-bit ELF / non-executable ELF fails closed
      writeFileSync(binFile, makeMinimalElf64(62, { eiClass: 1 }));
      assert.throws(
        () => packKplugin({ pluginDir: elfDir, out: path.join(dir, "bad-elf32.kplugin") }),
        /64 位小端 ELF/,
      );
      writeFileSync(binFile, makeMinimalElf64(62, { eType: 1 }));
      assert.throws(
        () => packKplugin({ pluginDir: elfDir, out: path.join(dir, "bad-rel.kplugin") }),
        /可执行 ELF/,
      );

      // protocol = "oneshot" rejected fail-closed even with valid ELF
      writeFileSync(binFile, makeMinimalElf64(62));
      writeManifest(validX64Manifest.replace('protocol = "kprc"', 'protocol = "oneshot"'));
      assert.throws(
        () => packKplugin({ pluginDir: elfDir, out: path.join(dir, "bad-oneshot.kplugin") }),
        /protocol 无效.*仅支持 "kprc"/,
      );

      // arch = "any" rejected fail-closed
      writeManifest(validX64Manifest.replace('arch = "linux-x86_64"', 'arch = "any"'));
      assert.throws(
        () => packKplugin({ pluginDir: elfDir, out: path.join(dir, "bad-any.kplugin") }),
        /arch 无效.*仅支持 "linux-x86_64" 或 "linux-aarch64"/,
      );

      // Missing arch on exec rejected fail-closed
      writeManifest(validX64Manifest.replace('arch = "linux-x86_64"\n', ""));
      assert.throws(
        () => packKplugin({ pluginDir: elfDir, out: path.join(dir, "missing-arch.kplugin") }),
        /arch 无效（缺失）/,
      );

      // wasm declaring protocol rejected
      writeFileSync(path.join(elfDir, "plugin.wasm"), makeMinimalWasm());
      writeManifest(`[plugin]
id = "test-bad-wasm"
name = "wasm 禁 protocol 测试"
version = "0.1.0"
description = "测试 wasm 禁 protocol"
publisher = "Test"
contract = "^2.0"
runtime = "wasm"
protocol = "kprc"

[permissions]
network = false

[provides.scheduled-task]
key = "run"
display-name = "测试任务"
`);
      assert.throws(
        () => packKplugin({ pluginDir: elfDir, out: path.join(dir, "bad-wasm-proto.kplugin") }),
        /wasm 运行时插件不允许声明 \[plugin\]\.protocol/,
      );

      // wasm declaring arch rejected
      writeManifest(`[plugin]
id = "test-bad-wasm"
name = "wasm 禁 arch 测试"
version = "0.1.0"
description = "测试 wasm 禁 arch"
publisher = "Test"
contract = "^2.0"
runtime = "wasm"
arch = "any"

[permissions]
network = false

[provides.scheduled-task]
key = "run"
display-name = "测试任务"
`);
      assert.throws(
        () => packKplugin({ pluginDir: elfDir, out: path.join(dir, "bad-wasm-arch.kplugin") }),
        /wasm 运行时插件不允许声明 \[plugin\]\.arch/,
      );

      // wasm with invalid magic rejected
      writeManifest(`[plugin]
id = "test-bad-wasm"
name = "wasm 魔数测试"
version = "0.1.0"
description = "测试 wasm 魔数"
publisher = "Test"
contract = "^2.0"
runtime = "wasm"

[permissions]
network = false

[provides.scheduled-task]
key = "run"
display-name = "测试任务"
`);
      writeFileSync(path.join(elfDir, "plugin.wasm"), Buffer.from("not-wasm"));
      assert.throws(
        () => packKplugin({ pluginDir: elfDir, out: path.join(dir, "bad-wasm-magic.kplugin") }),
        /缺少 \\0asm 魔数/,
      );

      assert.throws(() => parsePackCliArgs(["--private-key", "xxx"]), /禁止通过命令行参数传递私钥/);
    });
  });

  it("enforces tiered CHANGELOG.md gate (--signing-key-file / --require-changelog vs local unsigned warn)", () => {
    withTempDir((dir) => {
      const pluginDir = path.join(dir, "changelog-gate-plugin");
      mkdirSync(pluginDir, { recursive: true });
      writeFileSync(
        path.join(pluginDir, "kino-plugin.toml"),
        `[plugin]
id = "test-changelog-gate"
name = "Changelog 门禁测试"
version = "0.1.0"
description = "测试分级更新日志校验"
publisher = "Test"
contract = "^2.0"
runtime = "wasm"

[permissions]
network = false

[provides.scheduled-task]
key = "run"
display-name = "测试任务"
`,
      );
      writeFileSync(path.join(pluginDir, "plugin.wasm"), makeMinimalWasm());

      const { privateKey } = crypto.generateKeyPairSync("ed25519");
      const privPath = path.join(dir, "gate.pem");
      writeFileSync(privPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
      chmodSync(privPath, 0o600);

      // 1. Local unsigned build without CHANGELOG.md emits [WARN] and succeeds
      const warnings = [];
      const unsignedOut = path.join(dir, "unsigned.kplugin");
      const unsignedRes = packKplugin(
        { pluginDir, out: unsignedOut },
        { warn: (m) => warnings.push(m) },
      );
      assert.equal(unsignedRes.signed, false);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /\[WARN\].*CHANGELOG\.md/);

      // 2. --require-changelog without CHANGELOG.md fails hard
      assert.throws(
        () => packKplugin({ pluginDir, out: path.join(dir, "req.kplugin"), requireChangelog: true }),
        /要求插件根目录存在合法 CHANGELOG\.md/,
      );

      // 3. --signing-key-file without CHANGELOG.md fails hard
      assert.throws(
        () => packKplugin({ pluginDir, out: path.join(dir, "sig.kplugin"), signingKeyFile: privPath }),
        /要求插件根目录存在合法 CHANGELOG\.md/,
      );

      // 4. Present but invalid CHANGELOG.md fails hard even for unsigned local build
      writeFileSync(path.join(pluginDir, "CHANGELOG.md"), "## 0.1.0 (2026-12-10)\nTODO\n");
      assert.throws(
        () => packKplugin({ pluginDir, out: path.join(dir, "bad-cl.kplugin") }),
        /不能使用占位词/,
      );

      // 5. Valid CHANGELOG.md passes --require-changelog and embeds CHANGELOG.md into archive
      writeFileSync(
        path.join(pluginDir, "CHANGELOG.md"),
        "# Changelog\n\n## 0.1.0 (2026-12-10)\n- 首发版本并启用更新日志门禁\n",
      );
      const strictOut = path.join(dir, "strict.kplugin");
      const strictRes = packKplugin({ pluginDir, out: strictOut, requireChangelog: true });
      assert.ok(strictRes.entries.includes("CHANGELOG.md"));

      // 6. CLI flag parsing for --require-changelog
      const parsedArgs = parsePackCliArgs(["--plugin-dir", pluginDir, "--require-changelog"]);
      assert.equal(parsedArgs.requireChangelog, true);
      assert.throws(
        () => parsePackCliArgs(["--plugin-dir", pluginDir, "--require-changelog=true"]),
        /--require-changelog 不接受参数值/,
      );
    });
  });
});

describe("plugin icon asset validation", () => {
  it("accepts valid icon metadata and rejects oversized, non-HTTPS, or unsupported extensions", () => {
    const valid = makeValidCommunityEntry({
      icon: {
        url: "https://raw.githubusercontent.com/cilibang123/Kino-Plugins/main/icons/alice-demo-task.png",
        sha256: "a".repeat(64),
        size: 16384,
      },
    });
    const out = validatePluginEntry(valid, "alice-demo-task.json");
    assert.deepEqual(out.icon, valid.icon);

    const noIcon = validatePluginEntry(makeValidCommunityEntry({ icon: null }), "alice-demo-task.json");
    assert.equal("icon" in noIcon, false);

    assert.throws(
      () =>
        validatePluginEntry(
          makeValidCommunityEntry({
            icon: {
              url: "https://example.com/icon.gif",
              sha256: "a".repeat(64),
              size: 1024,
            },
          }),
          "alice-demo-task.json",
        ),
      /\.png \/ \.webp \/ \.svg/,
    );
    assert.throws(
      () =>
        validatePluginEntry(
          makeValidCommunityEntry({
            icon: {
              url: "https://example.com/icon.png",
              sha256: "a".repeat(64),
              size: 256 * 1024 + 1,
            },
          }),
          "alice-demo-task.json",
        ),
      /256 KiB/,
    );
    assert.throws(
      () =>
        validatePluginEntry(
          makeValidCommunityEntry({
            icon: {
              url: "http://example.com/icon.png",
              sha256: "a".repeat(64),
              size: 1024,
            },
          }),
          "alice-demo-task.json",
        ),
      /https:\/\//,
    );
  });

  it("accepts Plan 106 coarse-grained host API scopes in permissions_summary.operations", () => {
    const entry = makeValidCommunityEntry();
    entry.versions[1].permissions_summary.operations = [
      "library:read",
      "library:read_assets",
      "library:write",
      "playback:issue_scoped_link",
      "subscriptions:read",
      "subscriptions:write",
      "notify:send",
      "ai:complete",
      "subtitles:read_text",
      "subtitles:write_text",
    ];
    entry.versions[1].capabilities = ["danmaku_provider", "online_channel", "scheduled_task"];
    const validated = validatePluginEntry(entry, `${entry.id}.json`);
    const v110 = validated.versions.find((v) => v.version === "1.1.0");
    assert.deepEqual(v110.capabilities, ["danmaku_provider", "online_channel", "scheduled_task"]);
    assert.deepEqual(v110.permissions_summary.operations, [
      "ai:complete",
      "library:read",
      "library:read_assets",
      "library:write",
      "notify:send",
      "playback:issue_scoped_link",
      "subscriptions:read",
      "subscriptions:write",
      "subtitles:read_text",
      "subtitles:write_text",
    ]);

    // 4 strictly narrower least-privilege operations remain allowed
    const narrow = makeValidCommunityEntry();
    narrow.versions[1].permissions_summary.operations = [
      "sources.pt.list",
      "p115.accounts.list",
      "p115.recyclebin.list",
      "p115.offline.submit",
    ];
    assert.deepEqual(
      validatePluginEntry(narrow, `${narrow.id}.json`).versions.find((v) => v.version === "1.1.0")
        .permissions_summary.operations,
      [
        "p115.accounts.list",
        "p115.offline.submit",
        "p115.recyclebin.list",
        "sources.pt.list",
      ],
    );

    // 4 removed legacy aliases (Plan 111 P1-2) must be rejected fail-closed
    for (const removedOp of [
      "notify.send",
      "p115.account.proxy",
      "p115.recyclebin.clear",
      "sources.pt.proxy",
    ]) {
      const bad = makeValidCommunityEntry();
      bad.versions[1].permissions_summary.operations = [removedOp];
      assert.throws(
        () => validatePluginEntry(bad, `${bad.id}.json`),
        /包含未知宿主操作/,
      );
    }
  });
});

describe("check-doc-links.mjs", () => {
  it("reports zero broken links in the repository and catches broken anchors/paths", () => {
    const repoResult = checkDocLinks(REPO_ROOT);
    assert.ok(repoResult.fileCount >= 7);
    assert.deepEqual(repoResult.failures, []);

    withTempDir((dir) => {
      writeFileSync(path.join(dir, "a.md"), "# 标题一\n\n[坏文件](./missing.md)\n[坏锚点](#不存在)\n");
      const res = checkDocLinks(dir);
      assert.equal(res.failures.length, 2);
    });
  });
});

