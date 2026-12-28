## 插件信息

- 插件 ID：
- 本次版本号：
- 运行形态：`wasm` / `exec (kprc)`
- 源码仓库：
- 最低兼容 Kino 合同版本（`[plugin].contract`）：`^3.0`
- 已测试平台：`any`（WASM） / `linux-x86_64` / `linux-aarch64`

## 提交前自查清单

- [ ] 条目文件为 `plugins/<plugin-id>.json`，与包内 `kino-plugin.toml` 的 `[plugin].id` 完全一致
- [ ] 未使用官方保留 ID（`kino-*`、`bark`、`telegram`、`wecom`、`webhook`）
- [ ] 所有 `artifacts[].url` 为不可变的版本化 HTTPS Release 地址（未使用可覆盖的 `latest` 链接）
- [ ] 所有 `artifacts[].sha256`（64 位小写 hex）与 `artifacts[].size`（字节数，≤ 50 MiB）与最终 `.kplugin` 文件一致
- [ ] `capabilities` 与 `permissions_summary` 与包内 `kino-plugin.toml` 完全一致
- [ ] `.kplugin` 包内包含合法 `kino-plugin.toml`、`SHA256SUMS` 与 `plugin.wasm` 或 `bin/plugin`，无凭据、无符号链接、无 `data/` 残留
- [ ] 若为 `runtime = "exec"` 插件，已在 README / Release Notes 中说明本机常驻进程行为、目标架构（`linux-x86_64` / `linux-aarch64`）、GLIBC/静态链接兼容性与潜在风险
- [ ] 已披露所有新增权限、外联域名、遥测或第三方服务交互
- [ ] 已在本地运行校验并提交重新生成的 `index.json`：
  - `node scripts/build-catalog.mjs`
  - `node scripts/build-catalog.mjs --check`
  - `node --test scripts/build-catalog.test.mjs`
  - `node scripts/check-doc-links.mjs`

## 变更说明

请简要描述本次首次上架或版本更新内容，以及需要维护者重点核查的权限或外部交互行为。
