# Kino 插件商店上架指南

本文说明第三方社区作者如何向 `cilibang123/Kino-Plugins` 公开插件市场提交首次上架、发布新版本以及撤回问题版本（底层运行协议与清单字段沿用 `kino-plugin.toml`）。插件清单规范、运行协议与打包方法请先阅读[插件开发指南](docs/PLUGIN_DEVELOPMENT.md)。

> **收录范围说明**：本仓库面向 Kino 通用影音与家庭/亲友 NAS 场景，不收录 R18 成人内容插件（未来由独立仓库 `Momo-Plugins` 承载）。
>
> **不想提 PR 审核、想自己建私人/独立插件仓库？** 直接跳到文末 [第 6 节：3 步自建个人第三方 GitHub 插件源（免私钥、免提 PR）](#6-3-步自建个人第三方-github-插件源免私钥免提-pr)，用户只需把你的 GitHub 仓库地址贴进 Kino 插件市场即可一键安装。

---

## 1. 上架前准备

第三方插件的源码、CI 构建与 Release 由作者在自己的公开仓库维护，本仓库只收录元数据、权限摘要、不可变下载地址与校验值。上架前请准备好：

1. 一个公开可访问的源码仓库（HTTPS 链接）；
2. 一个不可变的版本化 GitHub Release（例如 tag `v1.0.0`），至少包含一个合规的 `.kplugin` 安装包；
3. 每个 `.kplugin` 安装包的精确 **64 位小写 SHA-256** 与 **字节大小**（≤ 50 MiB，`52,428,800` 字节）；
4. 清晰的版本说明，以及对新增权限、外联域名、遥测或数据上传行为的完整披露。

### 平台标识（`artifacts[].platform`）规范

| 平台键 | 适用插件类型 | 说明 |
| --- | --- | --- |
| `any` | `runtime = "wasm"` | 单包跨架构通用（WASM 推荐填 `any`，也支持 `wasm32-wasip2`；`exec` 禁止使用 `any`） |
| `wasm32-wasip2` | `runtime = "wasm"` | 可选精确 WASM 目标标识（宿主优先匹配 `wasm32-wasip2`，回退 `any`） |
| `linux-x86_64` | `runtime = "exec"`（`protocol = "kprc"`）Linux 64 位 x86_64 ELF | 主流 x86 NAS / Docker 环境，建议优先提供 |
| `linux-aarch64` | `runtime = "exec"`（`protocol = "kprc"`）Linux 64 位 ARM64 ELF | 树莓派 / RK3588 / ARM NAS Docker 环境 |

同一版本内不得重复声明相同的 `platform`。

### 分类（`category`）与能力（`capabilities`）取值

- **`category`（7 选 1）**：`notify`（通知）、`subtitle`（字幕）、`media`（媒体增强/片头片尾）、`resource`（资源源）、`chart`（榜单来源）、`automation`（定时任务与自动化）、`tools`（通用工具）。
- **`capabilities`（严格 `snake_case`）**：`notify_channel`、`scheduled_task`、`segment_provider`、`subtitle_provider`、`resource_source`、`chart_source`、`view`。

---

## 2. 硬性安全与合规红线

以下任意一条不满足，CI 将直接拒绝合并：

- **禁止冒用官方保留 ID**：社区插件（`origin = "community"`）严禁使用 `kino`、`kino-*`、`kino_*` 以及保留 ID `bark`、`telegram`、`wecom`、`webhook`；且社区 PR 不允许新增或修改 `origin = "official"` 条目。
- **插件 ID 一致且合规**：文件名必须严格为 `plugins/<id>.json`，与包内 `kino-plugin.toml` 的 `[plugin].id` 完全一致，且必须匹配 `^[a-z][a-z0-9_-]{2,56}$`（**禁止点号**，禁用宿主机保留路由 `status`、`upload`、`safe-mode`、`incoming`、`system`、`retained-data`、`market`）。
- **不可变 HTTPS 下载地址**：`artifacts[].url` 必须是 `https://` 开头且以 `.kplugin` 结尾的版本化 Release 地址，严禁 `http://`、`file://`、URL 含 `@` 凭据信息或可被覆盖的 `/releases/latest/` 链接。
- **校验值真实有效**：每个产物必须填写 64 位小写 `sha256` 与精确 `size` 整数（`1` ~ `52428800` 字节）。
- **权限如实一致**：`capabilities` 与 `permissions_summary`（`network`、`operations`、`paths`、`callbacks`）必须与 `.kplugin` 内 `kino-plugin.toml` 完全一致。
- **严禁私货与凭据**：安装包内严禁包含 `data/`、真实密码/Token/Cookie/私钥、符号链接，或未经声明的运行时远程下载执行代码。

---

## 3. 首次上架流程（SOP）

1. Fork 本仓库并创建新分支（例如 `git checkout -b add-plugin-alice-demo`）。
2. 复制模板文件到 `plugins/<你的插件ID>.json`：
   ```bash
   cp templates/plugin.json plugins/<your-plugin-id>.json
   ```
3. 编辑 `plugins/<your-plugin-id>.json`：
   - 将 `id`、`name`、`summary`、`description`、`category`、`author`、`homepage`、`source`、`license` 替换为真实信息；
   - 保持 `"origin": "community"`；
   - 在 `versions[]` 中填写真实版本号、发布时间（RFC 3339 UTC）、更新说明、`runtime`（`exec` 时 `protocol` 仅支持 `"kprc"`）、`min_contract`（2.0 合同填 `"^2.0"`）、`capabilities`、`permissions_summary` 与 `artifacts[]`；
   - 将 `latest` 指向 `versions[]` 中最新的未撤回正式版本（`yanked: null`）；
   - 删掉模板中不需要的示例版本。
4. 在本地重建索引并运行全部校验脚本：
   ```bash
   node scripts/build-catalog.mjs
   node scripts/build-catalog.mjs --check
   node --test scripts/build-catalog.test.mjs
   node scripts/check-doc-links.mjs
   ```
5. 提交 `plugins/<your-plugin-id>.json` 与更新后的 `index.json`，推送到你的 Fork 并发起 Pull Request，按 [PR 模板](.github/PULL_REQUEST_TEMPLATE.md)逐项勾选核对。

### 索引条目示例（WASM 单包）

```json
{
  "id": "alice-bangumi-sync",
  "name": "Bangumi 追番同步",
  "summary": "定时同步 Bangumi 在看列表并推送开播提醒",
  "description": "基于 Kino WASM 沙箱运行，定时拉取指定用户的 Bangumi 追番进度并发送通知。",
  "category": "media",
  "author": "alice",
  "homepage": "https://github.com/alice/kino-bangumi-sync",
  "source": "https://github.com/alice/kino-bangumi-sync",
  "license": "MIT",
  "origin": "community",
  "latest": "1.0.0",
  "versions": [
    {
      "version": "1.0.0",
      "prerelease": false,
      "released_at": "2026-12-08T12:00:00Z",
      "yanked": null,
      "notes": "首发版本：支持每日定时同步与通知推送",
      "runtime": "wasm",
      "min_contract": "^2.0",
      "capabilities": ["scheduled_task"],
      "permissions_summary": {
        "network": true,
        "operations": ["notify:send"],
        "paths": [],
        "callbacks": []
      },
      "artifacts": [
        {
          "platform": "any",
          "url": "https://github.com/alice/kino-bangumi-sync/releases/download/v1.0.0/alice-bangumi-sync-1.0.0-any.kplugin",
          "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
          "size": 68420
        }
      ]
    }
  ]
}
```

---

## 4. 发布版本更新与问题版本撤回

**严禁覆盖已发布的旧 Release 文件。**

### 发布新版本

1. 在插件源码与 `kino-plugin.toml` 中递增 SemVer 版本号，创建新的 Git Tag 与 GitHub Release。
2. 在原有 `plugins/<id>.json` 的 `versions[]` 数组中**新增**一条版本记录（保留历史版本记录，方便用户查看与回滚）。
3. 若本次为正式版（`prerelease: false`），同步更新 `latest` 字段；若为预发布版（例如 `1.1.0-beta.1`，`prerelease: true`），通常保持 `latest` 指向最新稳定版。
4. 重新运行 `node scripts/build-catalog.mjs` 与校验命令，提交 PR。

### 撤回存在严重缺陷的历史版本（`yanked`）

如果某个已上架版本存在严重 Bug 或安全风险，请在 `versions[]` 对应条目中将 `yanked` 从 `null` 改为简明原因字符串（例如 `"存在解析死循环，请升级至 1.0.2"`），并确保 `latest` 指向未撤回的修复版本。Kino 插件市场会自动避开 `yanked` 版本并在详情页展示撤回提示。

---

## 5. 审核重点与下架政策

维护者在审阅社区 PR 时会重点检查：

- 条目是否严格符合 [JSON Schema](schema/plugin-entry.schema.json) 与校验脚本规则；
- Release 下载地址是否公开可直连、SHA-256 与文件大小是否与 `.kplugin` 一致；
- 包内 `kino-plugin.toml`、`SHA256SUMS` 与索引声明的权限、能力是否完全吻合；
- 是否遵守最小权限原则，外部网络与数据收集行为是否充分披露；
- 源码仓库、Release 与提交作者之间是否可追溯。

审核无法替代操作系统级沙箱。对于存在恶意行为、供应链风险、长期失效链接或隐瞒数据收集的插件，维护者有权拒绝合并、标记 `yanked` 或将其从索引中移除。如发现安全漏洞，请遵循[安全政策](SECURITY.md)私下报告。

---

## 6. 3 步自建个人第三方 GitHub 插件源（免私钥、免提 PR）

如果你只是自己写了个插件给个人 NAS 或亲友圈使用，或者想维护一个独立的第三方插件源，**完全不需要向 `cilibang123/Kino-Plugins` 提交 PR，也不需要准备 Ed25519 签名私钥**（Kino 自定义源默认 `allow_unsigned = true`，会在界面清晰标明「自定义源 · 未签名索引」并依然完整走权限预览与管理员批准抽屉）：

1. **建公开 GitHub 仓库并发布 `.kplugin` Release**
   - 在你的 GitHub 账号下新建公开仓库（例如 `https://github.com/alice/my-kino-plugins`）。
   - 用本仓库自带脚本 `node scripts/pack-kplugin.mjs` 把你的插件打包成 `.kplugin`，创建一个版本化 Release（例如 `v1.0.0`）并上传 `.kplugin`。
2. **在仓库根目录放一份 `index.json`**
   - 直接复制本仓库的 `scripts/build-catalog.mjs` 与 `plugins/<你的插件ID>.json` 模板（`origin` 填 `"community"`，禁止使用官方保留 ID），运行：
     ```bash
     node scripts/build-catalog.mjs
     ```
   - 推送生成的 `index.json` 到仓库默认分支（`main` 或 `master`）根目录即可，**无需生成 `index.json.sig`**。
3. **在 Kino 插件市场一键贴入你的 GitHub 仓库**
   - 打开 Kino「设置 → 插件 → 插件市场 → 添加自定义源」；
   - 直接粘贴仓库地址（支持 `https://github.com/alice/my-kino-plugins`、`alice/my-kino-plugins` 简写，或具体分支 `/tree/<branch>`，也支持直接填 `https://raw.githubusercontent.com/.../index.json`）；
   - 名称可留空（系统自动取 `alice/my-kino-plugins`），保存后刷新即可一键安装、升级和卸载你的插件。

> **安全边界提示**：自定义源依然受 Kino 宿主强校验保护——禁止冒用官方保留 ID（`kino`、`kino-*`、`kino_*`、`bark`、`telegram`、`wecom`、`webhook`）、校验 `.kplugin` 的精确 `sha256` 与 `size`、校验包内 `kino-plugin.toml` 与索引一致，并且原生 `exec` 插件安装时必须由管理员显式知情确认。
