import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { ingestRelease, parseCliArgs, parseManifestForIngest } from "./ingest-release.mjs";
import { buildPkzip2, computeSha256Sums, packKplugin } from "./pack-kplugin.mjs";

const TEST_TMP_BASE = process.env.CANVAS_TASK_ARTIFACTS || os.tmpdir();

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(TEST_TMP_BASE, "kino-ingest-test-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeMinimalWasm() {
  return Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
}

function makeMinimalElf64(eMachine) {
  const buf = Buffer.alloc(64);
  buf[0] = 0x7f;
  buf[1] = 0x45;
  buf[2] = 0x4c;
  buf[3] = 0x46;
  buf[4] = 2; // ELFCLASS64
  buf[5] = 1; // ELFDATA2LSB
  buf[6] = 1; // EV_CURRENT
  buf.writeUInt16LE(3, 16); // ET_DYN (PIE)
  buf.writeUInt16LE(eMachine, 18);
  buf.writeUInt32LE(1, 20);
  buf.writeUInt16LE(64, 52);
  return buf;
}

function buildWasmPluginPackage(dir, { id, version, manifestExtra = "", changelog = null, name = "Demo WASM" }) {
  const pluginDir = path.join(dir, `src-${id}-${version}`);
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    path.join(pluginDir, "kino-plugin.toml"),
    `[plugin]
id = "${id}"
name = "${name}"
version = "${version}"
description = "测试用 WASM 插件描述"
publisher = "Kino"
contract = "^2.0"
runtime = "wasm"

${manifestExtra || `[permissions]
network = true
operations = ["library:read", "notify:send"]
paths = []

[provides.scheduled-task]
key = "sync"
display-name = "同步任务"
`}`,
  );
  writeFileSync(path.join(pluginDir, "plugin.wasm"), makeMinimalWasm());
  if (changelog !== null) {
    writeFileSync(path.join(pluginDir, "CHANGELOG.md"), changelog);
  }
  const outPath = path.join(dir, `${id}-${version}-any.kplugin`);
  packKplugin({
    pluginDir,
    out: outPath,
    warn: () => {},
  });
  return outPath;
}

function buildExecPluginPackage(
  dir,
  { id, version, arch, eMachine, changelog, manifestExtra = "", name = "Demo Exec" },
) {
  const pluginDir = path.join(dir, `src-${id}-${version}-${arch}`);
  mkdirSync(path.join(pluginDir, "bin"), { recursive: true });
  writeFileSync(
    path.join(pluginDir, "kino-plugin.toml"),
    `[plugin]
id = "${id}"
name = "${name}"
version = "${version}"
description = "测试用原生 Exec/KPRC 插件"
publisher = "Kino"
contract = "^2.0"
runtime = "exec"
protocol = "kprc"
arch = "${arch}"

${manifestExtra || `[permissions]
network = true
operations = ["notify:send", "p115.accounts.list"]
paths = []

[provides.resource-source]
key = "feed"
display-name = "频道源"

[provides.scheduled-task]
key = "poll"
display-name = "轮询任务"

[provides.view]
title = "采集面板"
`}`,
  );
  writeFileSync(path.join(pluginDir, "bin", "plugin"), makeMinimalElf64(eMachine));
  if (changelog !== null) {
    writeFileSync(path.join(pluginDir, "CHANGELOG.md"), changelog);
  }
  const outPath = path.join(dir, `${id}-${version}-${arch}.kplugin`);
  packKplugin({
    pluginDir,
    out: outPath,
    warn: () => {},
  });
  return outPath;
}

function buildRawPackageWithChangelog(dir, { filename, manifestToml, changelog }) {
  const entries = [
    { path: "kino-plugin.toml", data: Buffer.from(manifestToml, "utf8") },
    { path: "plugin.wasm", data: makeMinimalWasm() },
  ];
  if (changelog !== null) {
    entries.push({ path: "CHANGELOG.md", data: Buffer.from(changelog, "utf8") });
  }
  const sha256Sums = computeSha256Sums(entries);
  entries.push({ path: "SHA256SUMS", data: sha256Sums });
  const outPath = path.join(dir, filename);
  writeFileSync(outPath, buildPkzip2(entries));
  return outPath;
}

describe("ingest-release.mjs", () => {
  it("ingests a single WASM package, inserts new versions in strict descending SemVer order, preserves metadata, and writes release notes", () => {
    withTempDir((dir) => {
      const pluginsDir = path.join(dir, "plugins");
      const notesOut = path.join(dir, "out", "release-notes.md");

      const pkg100 = buildWasmPluginPackage(dir, {
        id: "kino-demo-wasm",
        version: "1.0.0",
        changelog: `# Changelog\n\n## 1.0.0 (2026-12-01)\n- 首发版本，支持基础同步与告警推送\n`,
      });

      const res1 = ingestRelease({
        artifacts: [
          {
            packagePath: pkg100,
            url: "https://github.com/cilibang123/Kino-Plugins/releases/download/plugins-v1.0.0/kino-demo-wasm-1.0.0-any.kplugin",
          },
        ],
        pluginsDir,
        releaseNotesOut: notesOut,
        releasedAt: "2026-12-01T10:00:00Z",
      });

      assert.equal(res1.action, "created");
      assert.equal(res1.id, "kino-demo-wasm");
      assert.equal(res1.version, "1.0.0");
      assert.equal(readFileSync(notesOut, "utf8"), "- 首发版本，支持基础同步与告警推送\n");

      // Customize existing plugin metadata (icon, summary, author) to confirm preservation on upgrade.
      const entryPath = path.join(pluginsDir, "kino-demo-wasm.json");
      const doc1 = JSON.parse(readFileSync(entryPath, "utf8"));
      doc1.summary = "手工润色后的精简摘要";
      doc1.author = "Kino Core";
      doc1.icon = {
        url: "https://raw.githubusercontent.com/cilibang123/Kino-Plugins/main/icons/kino-demo-wasm.png",
        sha256: "a".repeat(64),
        size: 12345,
      };
      writeFileSync(entryPath, `${JSON.stringify(doc1, null, 2)}\n`);

      // Ingest a newer prerelease 1.2.0-beta.1: latest must stay at stable 1.0.0
      const pkgPre = buildWasmPluginPackage(dir, {
        id: "kino-demo-wasm",
        version: "1.2.0-beta.1",
        changelog: `# Changelog\n\n## 1.2.0-beta.1 (2026-12-08)\n- 测试版新增批量队列\n\n## 1.0.0 (2026-12-01)\n- 首发版本\n`,
      });
      ingestRelease({
        artifacts: [
          {
            packagePath: pkgPre,
            url: "https://github.com/cilibang123/Kino-Plugins/releases/download/plugins-v1.2.0-beta.1/kino-demo-wasm-1.2.0-beta.1-any.kplugin",
          },
        ],
        pluginsDir,
        releasedAt: "2026-12-08T10:00:00Z",
      });

      // Ingest stable 1.1.0: inserted between 1.2.0-beta.1 and 1.0.0; latest advances to 1.1.0
      const pkg110 = buildWasmPluginPackage(dir, {
        id: "kino-demo-wasm",
        version: "1.1.0",
        changelog: `# Changelog\n\n## 1.1.0 (2026-12-10)\n- 修复增量重试边界条件\n\n## 1.0.0 (2026-12-01)\n- 首发版本\n`,
      });
      const res3 = ingestRelease({
        artifacts: [
          {
            packagePath: pkg110,
            url: "https://github.com/cilibang123/Kino-Plugins/releases/download/plugins-v1.1.0/kino-demo-wasm-1.1.0-any.kplugin",
          },
        ],
        pluginsDir,
        releaseNotesOut: notesOut,
        releasedAt: "2026-12-10T10:00:00Z",
      });

      assert.equal(res3.action, "added-version");
      assert.equal(readFileSync(notesOut, "utf8"), "- 修复增量重试边界条件\n");

      const finalDoc = JSON.parse(readFileSync(entryPath, "utf8"));
      assert.equal(finalDoc.summary, "手工润色后的精简摘要");
      assert.equal(finalDoc.author, "Kino Core");
      assert.deepEqual(finalDoc.icon, doc1.icon);
      assert.equal(finalDoc.latest, "1.1.0");
      assert.deepEqual(
        finalDoc.versions.map((v) => v.version),
        ["1.2.0-beta.1", "1.1.0", "1.0.0"],
      );
      assert.equal(finalDoc.versions[0].prerelease, true);
      assert.equal(finalDoc.versions[1].prerelease, false);
    });
  });

  it("extracts real permissions_summary (network, multi-line operations, ro/rw paths, callbacks) and capabilities from kino-plugin.toml", () => {
    withTempDir((dir) => {
      const pluginsDir = path.join(dir, "plugins");
      const manifestExtra = `[permissions]
network = true
operations = [
  "subscriptions:write",
  "library:read",
  "notify:send",
  "library:read",
]
paths = [
  "/media/movies",
  { path = "/data/cache", mode = "rw" },
  { path = "/media/tv", mode = "ro" },
]

[[permissions.callbacks]]
endpoint = "oauth"
methods = ["GET"]
mode = "oauth"

[[permissions.callbacks]]
endpoint = "webhook_hook"
methods = ["POST"]

[provides.view]
title = "视图面板"

[provides.resource-source]
key = "src"
display-name = "资源源"

[provides.scheduled-task]
key = "sync"
display-name = "同步任务"
`;
      const pkg = buildWasmPluginPackage(dir, {
        id: "kino-perm-check",
        version: "0.2.0",
        manifestExtra,
        changelog: `## 0.2.0 (2026-12-12)\n- 补齐多权限与回调声明\n`,
      });

      const res = ingestRelease({
        artifacts: [
          {
            packagePath: pkg,
            url: "https://github.com/cilibang123/Kino-Plugins/releases/download/plugins-v2.1.0/kino-perm-check-0.2.0-any.kplugin",
          },
        ],
        pluginsDir,
        releasedAt: "2026-12-12T08:00:00Z",
      });

      assert.deepEqual(res.capabilities, ["resource_source", "scheduled_task", "view"]);
      assert.deepEqual(res.permissions_summary, {
        network: true,
        operations: ["library:read", "notify:send", "subscriptions:write"],
        paths: ["/data/cache (rw)", "/media/movies", "/media/tv"],
        callbacks: ["oauth", "webhook_hook"],
      });

      const saved = JSON.parse(readFileSync(path.join(pluginsDir, "kino-perm-check.json"), "utf8"));
      assert.equal(saved.category, "resource");
      assert.deepEqual(saved.versions[0].capabilities, ["resource_source", "scheduled_task", "view"]);
      assert.deepEqual(saved.versions[0].permissions_summary, res.permissions_summary);
    });
  });

  it("merges multi-arch Exec packages (linux-x86_64 + linux-aarch64) both in one batch and incrementally", () => {
    withTempDir((dir) => {
      const pluginsDir = path.join(dir, "plugins");
      const changelog = `# Changelog\n\n## 0.3.0 (2026-12-12)\n- 新增 ARM64 与 x86_64 双架构原生 KPRC 二进制支持\n`;

      const pkgX64 = buildExecPluginPackage(dir, {
        id: "kino-exec-demo",
        version: "0.3.0",
        arch: "linux-x86_64",
        eMachine: 62,
        changelog,
      });
      const pkgArm64 = buildExecPluginPackage(dir, {
        id: "kino-exec-demo",
        version: "0.3.0",
        arch: "linux-aarch64",
        eMachine: 183,
        changelog,
      });

      // 1. Single-batch multi-arch merge
      const res = ingestRelease({
        artifacts: [
          {
            packagePath: pkgX64,
            url: "https://github.com/cilibang123/Kino-Plugins/releases/download/plugins-v2.1.0/kino-exec-demo-0.3.0-linux-x86_64.kplugin",
          },
          {
            packagePath: pkgArm64,
            url: "https://github.com/cilibang123/Kino-Plugins/releases/download/plugins-v2.1.0/kino-exec-demo-0.3.0-linux-aarch64.kplugin",
          },
        ],
        pluginsDir,
        releasedAt: "2026-12-12T09:00:00Z",
      });

      assert.equal(res.action, "created");
      assert.equal(res.runtime, "exec");
      assert.equal(res.protocol, "kprc");
      assert.deepEqual(
        res.artifacts.map((a) => a.platform),
        ["linux-aarch64", "linux-x86_64"],
      );

      const saved = JSON.parse(readFileSync(path.join(pluginsDir, "kino-exec-demo.json"), "utf8"));
      assert.equal(saved.versions.length, 1);
      assert.deepEqual(
        saved.versions[0].artifacts.map((a) => a.platform),
        ["linux-aarch64", "linux-x86_64"],
      );

      // 2. Incremental arch supplement for version 0.4.0 (x86_64 first, then aarch64)
      const changelog040 = `## 0.4.0 (2026-12-13)\n- 优化连接池与代理断线重连\n\n## 0.3.0 (2026-12-12)\n- 双架构首发\n`;
      const pkg040X64 = buildExecPluginPackage(dir, {
        id: "kino-exec-demo",
        version: "0.4.0",
        arch: "linux-x86_64",
        eMachine: 62,
        changelog: changelog040,
      });
      const pkg040Arm64 = buildExecPluginPackage(dir, {
        id: "kino-exec-demo",
        version: "0.4.0",
        arch: "linux-aarch64",
        eMachine: 183,
        changelog: changelog040,
      });

      const first = ingestRelease({
        artifacts: [
          {
            packagePath: pkg040X64,
            url: "https://github.com/cilibang123/Kino-Plugins/releases/download/plugins-v2.2.0/kino-exec-demo-0.4.0-linux-x86_64.kplugin",
          },
        ],
        pluginsDir,
        releasedAt: "2026-12-13T09:00:00Z",
      });
      assert.equal(first.action, "added-version");

      const second = ingestRelease({
        artifacts: [
          {
            packagePath: pkg040Arm64,
            url: "https://github.com/cilibang123/Kino-Plugins/releases/download/plugins-v2.2.0/kino-exec-demo-0.4.0-linux-aarch64.kplugin",
          },
        ],
        pluginsDir,
        releasedAt: "2026-12-13T10:00:00Z",
      });
      assert.equal(second.action, "merged-arch");

      const afterMerge = JSON.parse(readFileSync(path.join(pluginsDir, "kino-exec-demo.json"), "utf8"));
      assert.deepEqual(
        afterMerge.versions.map((v) => v.version),
        ["0.4.0", "0.3.0"],
      );
      assert.equal(afterMerge.versions[0].released_at, "2026-12-13T09:00:00Z");
      assert.deepEqual(
        afterMerge.versions[0].artifacts.map((a) => a.platform),
        ["linux-aarch64", "linux-x86_64"],
      );
    });
  });

  it("hard-rejects mismatched release notes across multi-arch packages of the same version", () => {
    withTempDir((dir) => {
      const pluginsDir = path.join(dir, "plugins");
      const pkgX64 = buildExecPluginPackage(dir, {
        id: "kino-mismatch-notes",
        version: "0.5.0",
        arch: "linux-x86_64",
        eMachine: 62,
        changelog: `## 0.5.0 (2026-12-12)\n- x86_64 说明 A\n`,
      });
      const pkgArm64 = buildExecPluginPackage(dir, {
        id: "kino-mismatch-notes",
        version: "0.5.0",
        arch: "linux-aarch64",
        eMachine: 183,
        changelog: `## 0.5.0 (2026-12-12)\n- aarch64 说明 B\n`,
      });

      assert.throws(
        () =>
          ingestRelease({
            artifacts: [
              {
                packagePath: pkgX64,
                url: "https://github.com/cilibang123/Kino-Plugins/releases/download/plugins-v2.1.0/kino-mismatch-notes-0.5.0-linux-x86_64.kplugin",
              },
              {
                packagePath: pkgArm64,
                url: "https://github.com/cilibang123/Kino-Plugins/releases/download/plugins-v2.1.0/kino-mismatch-notes-0.5.0-linux-aarch64.kplugin",
              },
            ],
            pluginsDir,
          }),
        /更新说明不一致/,
      );
      assert.equal(existsSync(path.join(pluginsDir, "kino-mismatch-notes.json")), false);

      // Also reject when supplementing an existing exec version with mismatched notes
      ingestRelease({
        artifacts: [
          {
            packagePath: pkgX64,
            url: "https://github.com/cilibang123/Kino-Plugins/releases/download/plugins-v2.1.0/kino-mismatch-notes-0.5.0-linux-x86_64.kplugin",
          },
        ],
        pluginsDir,
      });
      assert.throws(
        () =>
          ingestRelease({
            artifacts: [
              {
                packagePath: pkgArm64,
                url: "https://github.com/cilibang123/Kino-Plugins/releases/download/plugins-v2.1.0/kino-mismatch-notes-0.5.0-linux-aarch64.kplugin",
              },
            ],
            pluginsDir,
          }),
        /更新日志与现有条目不一致/,
      );
    });
  });

  it("enforces immutable SemVer gate: rejects overwriting existing (version, platform) for WASM and Exec", () => {
    withTempDir((dir) => {
      const pluginsDir = path.join(dir, "plugins");

      // WASM duplicate version overwrite rejected
      const wasmPkg = buildWasmPluginPackage(dir, {
        id: "kino-immut-wasm",
        version: "1.0.0",
        changelog: `## 1.0.0 (2026-12-12)\n- 首发稳定版\n`,
      });
      ingestRelease({
        artifacts: [
          {
            packagePath: wasmPkg,
            url: "https://github.com/cilibang123/Kino-Plugins/releases/download/plugins-v1.0.0/kino-immut-wasm-1.0.0-any.kplugin",
          },
        ],
        pluginsDir,
      });
      assert.throws(
        () =>
          ingestRelease({
            artifacts: [
              {
                packagePath: wasmPkg,
                url: "https://github.com/cilibang123/Kino-Plugins/releases/download/plugins-v1.0.1/kino-immut-wasm-1.0.0-any.kplugin",
              },
            ],
            pluginsDir,
          }),
        /不可变 SemVer 门禁拒绝.*禁止原地覆盖/,
      );

      // Exec duplicate (version, platform) overwrite rejected
      const execPkg = buildExecPluginPackage(dir, {
        id: "kino-immut-exec",
        version: "1.0.0",
        arch: "linux-x86_64",
        eMachine: 62,
        changelog: `## 1.0.0 (2026-12-12)\n- 首发原生版本\n`,
      });
      ingestRelease({
        artifacts: [
          {
            packagePath: execPkg,
            url: "https://github.com/cilibang123/Kino-Plugins/releases/download/plugins-v1.0.0/kino-immut-exec-1.0.0-linux-x86_64.kplugin",
          },
        ],
        pluginsDir,
      });
      assert.throws(
        () =>
          ingestRelease({
            artifacts: [
              {
                packagePath: execPkg,
                url: "https://github.com/cilibang123/Kino-Plugins/releases/download/plugins-v1.0.1/kino-immut-exec-1.0.0-linux-x86_64.kplugin",
              },
            ],
            pluginsDir,
          }),
        /平台 linux-x86_64 已存在，禁止原地覆盖/,
      );
    });
  });

  it("hard-rejects missing CHANGELOG.md, missing target version, placeholder notes, and oversized notes", () => {
    withTempDir((dir) => {
      const pluginsDir = path.join(dir, "plugins");
      const baseToml = `[plugin]
id = "kino-bad-log"
name = "坏日志测试"
version = "1.0.0"
description = "测试 CHANGELOG 硬拒绝"
publisher = "Kino"
contract = "^2.0"
runtime = "wasm"

[permissions]
network = false
operations = []
paths = []

[provides.scheduled-task]
key = "run"
display-name = "任务"
`;

      const cases = [
        {
          label: "missing CHANGELOG.md",
          changelog: null,
          re: /缺少 CHANGELOG\.md/,
        },
        {
          label: "missing target version",
          changelog: "## 0.9.0 (2026-12-01)\n- 旧版本变更\n",
          re: /缺少当前版本 1\.0\.0/,
        },
        {
          label: "placeholder TODO",
          changelog: "## 1.0.0 (2026-12-10)\n- TODO\n",
          re: /不能使用占位词/,
        },
        {
          label: "placeholder Official release",
          changelog: "## 1.0.0 (2026-12-10)\nOfficial release plugins-v2.0.0\n",
          re: /不能使用占位词/,
        },
        {
          label: "placeholder 待补充",
          changelog: "## 1.0.0 (2026-12-10)\n待补充\n",
          re: /不能使用占位词/,
        },
        {
          label: "oversized notes (> 4000 chars)",
          changelog: `## 1.0.0 (2026-12-10)\n${"文".repeat(4001)}\n`,
          re: /超过上限 4000 字符/,
        },
      ];

      for (let i = 0; i < cases.length; i += 1) {
        const c = cases[i];
        const pkgPath = buildRawPackageWithChangelog(dir, {
          filename: `kino-bad-log-${i}.kplugin`,
          manifestToml: baseToml,
          changelog: c.changelog,
        });
        assert.throws(
          () =>
            ingestRelease({
              artifacts: [
                {
                  packagePath: pkgPath,
                  url: `https://github.com/cilibang123/Kino-Plugins/releases/download/plugins-v1.0.0/kino-bad-log-${i}.kplugin`,
                },
              ],
              pluginsDir,
            }),
          c.re,
          `case ${c.label} should fail`,
        );
      }
      assert.equal(existsSync(path.join(pluginsDir, "kino-bad-log.json")), false);
    });
  });

  it("parses CLI arguments across --artifact, --package/--url, and --package/--base-url", () => {
    const a = parseCliArgs([
      "--artifact",
      "dist/a.kplugin=https://example.com/v1/a.kplugin",
      "--plugins-dir",
      "plugins",
      "--release-notes-out",
      "notes.md",
    ]);
    assert.deepEqual(a.artifacts, [
      { packagePath: "dist/a.kplugin", url: "https://example.com/v1/a.kplugin" },
    ]);
    assert.equal(a.pluginsDir, "plugins");
    assert.equal(a.releaseNotesOut, "notes.md");

    const b = parseCliArgs([
      "--package",
      "dist/a.kplugin",
      "--package",
      "dist/b.kplugin",
      "--base-url",
      "https://example.com/releases/download/v1/",
    ]);
    assert.deepEqual(b.artifacts, [
      { packagePath: "dist/a.kplugin", url: "https://example.com/releases/download/v1/a.kplugin" },
      { packagePath: "dist/b.kplugin", url: "https://example.com/releases/download/v1/b.kplugin" },
    ]);

    assert.throws(() => parseCliArgs([]), /至少需要/);
    assert.throws(
      () => parseCliArgs(["--package", "a.kplugin", "--package", "b.kplugin", "--url", "https://x/a.kplugin"]),
      /数量.*必须一致/,
    );
  });

  it("parseManifestForIngest recognizes plural multi-provider provides sections (contract 3.6/3.7)", () => {
    const segManifest = parseManifestForIngest(`[plugin]
id = "kino-segments"
name = "片头片尾"
version = "1.0.0"
description = "整合三家片头片尾来源"
publisher = "Kino"
contract = "^3.7"
runtime = "wasm"

[permissions]
network = true
paths = []

[[provides.segment-providers]]
key = "theintrodb"
display-name = "TheIntroDB"
enabled-by = "enable_theintrodb"

[[provides.segment-providers]]
key = "introdb"
display-name = "IntroDB"
enabled-by = "enable_introdb"

[provides.view]
display-name = "片头片尾"
`);
    assert.deepEqual(segManifest.capabilities, ["segment_provider", "view"]);
    assert.equal(segManifest.category, "media");
    assert.equal(segManifest.contract, "^3.7");

    const chartManifest = parseManifestForIngest(`[plugin]
id = "kino-chart"
name = "榜单"
version = "1.0.0"
description = "合体榜单"
publisher = "Kino"
contract = "^3.6"
runtime = "wasm"

[permissions]
network = true

[[provides.chart-sources]]
key = "douban"
display-name = "豆瓣"
`);
    assert.deepEqual(chartManifest.capabilities, ["chart_source"]);
    assert.equal(chartManifest.category, "chart");
  });

  it("parseManifestForIngest rejects invalid runtime/protocol/arch combinations", () => {
    assert.throws(
      () =>
        parseManifestForIngest(`[plugin]
id = "kino-bad-exec"
name = "Bad"
version = "0.1.0"
description = "desc"
publisher = "Kino"
runtime = "exec"
protocol = "oneshot"
arch = "linux-x86_64"

[provides.scheduled-task]
key = "a"
`),
      /仅支持 "kprc"/,
    );
  });
});
