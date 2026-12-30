---
name: kino-plugin-dev
description: 用户想为 Kino 编写、调试、打包、升级或排查插件时使用，不管用户是否明说「插件」。覆盖通知通道、定时任务、外部字幕源、片头片尾源、资源搜索源、声明式管理视图与回调端点；涵盖纯 Rust 双轨运行时选型（wasm 单世界 kino:plugin@2.0.0 / exec kprc 常驻二进制）、KPRC v2 Stdin 握手注密、统一宿主 API 网关与粗粒度 Scope、kino-plugin CLI（new/check/dev/pack/schema）、[plugins] dev_dir 本地热重载与安全底线。
---

# Kino 插件开发技能指南（纯 Rust 双轨 · 合同 3.0）

你正在协助开发者或用户构建一个 **Kino 插件（`.kplugin`）**。
插件是一个普通目录，至少包含清单 `kino-plugin.toml`（新版配置页使用 `^3.2`，省略时默认 `^3.0`）与运行产物（`plugin.wasm` 或 `bin/plugin`）。开发期可通过宿主 `[plugins] dev_dir` 免打包自动热重载。发布期用 `kino-plugin pack` 生成确定性 PKZIP 2.0 `.kplugin` 包，经管理员批准权限后热加载，全程无需重启 `kinod`。

> **单一真源 Schema**：仓库内 `contracts/plugin/v1/kino-plugin.schema.json` 由 `kino-plugin schema` 直接生成，与宿主校验器共享同一份契约定义。编写或审查 `kino-plugin.toml` 时以此为准。

---

## 0. 先判断：要不要写插件、用哪条运行时路线

### 0.1 先分流
- **只是执行一次性操作**（手动扫库、建一条订阅、查状态）→ 直接用 Kino 网页或 AI 助手工具，不要写插件。
- **已有内置功能即可完成** → 优先复用内置能力；只有需要对接新外部服务、新通知渠道、新字幕/片头/资源源、或按自定义逻辑定时运行自动化任务时才写插件。
- **当前明确不支持的扩展形态**：修改主程序已有网页（播放器/详情页/首页卡片）、`permissions.act-as`、`permissions.ai`、`permissions.media-tools`、`provides.page`（整页前端应用）；遇到这类需求直接说明当前版本不支持并给出基于声明式 `[provides.view]` 的替代方案。

### 0.2 纯 Rust 双轨运行时选型（`定-076`）

| 轨道 | 清单写法 | 适用场景 | 安全与体验特性 |
|---|---|---|---|
| **主轨 1：WebAssembly（默认推荐）** | `runtime = "wasm"`（可省略），`contract = "^3.0"`（可省略） | 通知渠道、定时任务、字幕源、片头片尾源、资源源、声明式视图、Webhook/OAuth 回调、领域事件订阅 | Wasmtime 强沙箱、跨平台单一 `plugin.wasm`、唯一单世界 `kino:plugin@2.0.0`（`extension-plugin-v1`）、受 `[limits] memory-mb` 硬限制、内置定时任务超时上限 `300s` |
| **原生轨 2：常驻 Rust 二进制（`exec/kprc`）** | `runtime = "exec"` + `arch = "linux-x86_64"` 或 `"linux-aarch64"`（`protocol` 省略即 `"kprc"`） | 必须维持长连接（如 MTProto / WebSocket / 长轮询）、调用系统能力、或单次定时任务超 5 分钟（最长 **86400 秒 / 24 小时**）的原生编译二进制 | 独立进程组常驻子进程 + 单向 **KPRC v2** stdio 帧协议；凭据仅通过 stdin `Handshake` 帧注入，绝不落环境变量；强制 ELF64 架构校验（不支持 `arch = "any"`）；批准时需管理员勾选信任非沙箱原生程序（官方市场官方签名包除外） |

> **关键提醒**：
> 1. `[limits] memory-mb` **仅对 `runtime = "wasm"` 生效**；原生 `exec` 插件不会施加此内存硬上限。
> 2. 定时任务（`scheduled-task`）与资源搜索源（`resource-source`）的 `limits.timeout-ms` 默认/上限为 `300000` ms（5 分钟），其中 `exec` 定时任务放宽至 **`86400000` ms（86400 秒 / 24 小时）**；其他扩展类型上限为 `60000` ms（60 秒）。
> 3. 调整 `[limits]`（`memory-mb` / `timeout-ms` / `data-dir-mb`）升级版本时**不再触发权限重审**；仅修改 `network` / `paths` / `operations` / `callbacks` / `[subscribes].sensitive` 会改变权限摘要。
> 4. `oneshot` 协议与 `arch = "any"` 已在合同 2.0 彻底移除，所有插件统一走纯 Rust `wasm` 或 `exec/kprc`。

---

## 1. 能力地图（`[provides.*]`）与统一扩展分发

所有 WASM 插件唯一导出 `kino:plugin@2.0.0` 的 `extension-plugin-v1` 世界（`lifecycle` + `extension-dispatch`）；通过 `kino-pdk` 可直接使用 `export_notify_plugin!` / `export_task_plugin!` 门面宏，或直接实现 `extension_dispatch::Guest`。

| 扩展点 | 清单段 | `capability` / `method` | 典型用途 |
|---|---|---|---|
| 定时任务 | `[provides.scheduled-task]` | `scheduled_task` / `run` | 定时巡检、自动签到、外部数据同步、批量维护 |
| 通知通道 | `[provides.notify-channel]` | `notify_channel` / `send` | 推送通知到第三方 IM / Webhook / 推送服务 |
| 字幕提供方 | `[provides.subtitle-provider]` | `subtitle_provider` / `search`, `download`, `probe_quota` | 接入第三方在线字幕检索与下载 |
| 片头片尾提供方 | `[provides.segment-provider]` | `segment_provider` / `lookup` | 返回剧集片头/片尾/回顾时间段 |
| 资源搜索源 | `[provides.resource-source]` | `resource_source` / `search`, `unlock` | 接入外部资源检索与解锁 |
| 声明式视图 | `[provides.view]` | `view` / `render`, `action` | 在插件详情抽屉展示卡片、键值、表格与按钮动作 |
| 外部回调端点 | `[[permissions.callbacks]]` | `callbacks` / `handle` | 接收外部 OAuth / Webhook 回调（支持 `/*subpath`、外部 `Authorization` 透传、安全原始字节回包如 `.ics`/XML） |
| 领域事件订阅 | `[subscribes]` | `events` / `handle` | 可靠消费媒体入库、删除、下载完成、订阅与完播事件（可单独声明，无需 `[provides.*]`） |

### 1.1 反繁琐清单精简规则（写出最干净的 `kino-plugin.toml`）
- 配置页只写「有哪些页、每页哪些字段、名片展示哪几条、单位与显隐条件」，样子由 Kino 统一绘制，不能手写 HTML / CSS；写法见 `docs/PLUGIN_DEVELOPMENT.md` 2.6 节，用到时 `contract = "^3.2"`
- `[plugin].contract` 可省略，默认 `"^3.0"`；显式填写不兼容版本（如 `"^1.0"` 或 `"^2.0"`）会被宿主以 `unsupported_contract` 拒绝。
- `runtime = "exec"` 省略 `protocol` 默认即 `"kprc"`；必须显式声明 `arch = "linux-x86_64"` 或 `"linux-aarch64"`。
- `[provides.notify-channel]` 与 `[provides.subtitle-provider]` 的 `key` 和 `requires-secret` **可省略**（宿主自动按 `plugin.id` 与必填密文字段推导；手写冗余值会给出温和警告，手写冲突值会报错）。
- `[[config.fields]]` / `[[provides.*.fields]]` 当 `kind = "secret"` 时自动推导 `secret = true`，无需重复写 `secret = true`（显式写 `secret = false` 会被拒绝以防密文降级）。
- 未知键在宿主与 `kino-plugin check` 中按向前兼容输出 warning，但明确禁止的保留段（`permissions.act-as`、`permissions.ai`、`permissions.media-tools`、`provides.page`）仍严格报错。

### 1.2 领域事件订阅（`[subscribes]`）
- **清单写法**（纯事件监听插件可省略 `[provides.*]`）：
  ```toml
  [subscribes]
  events = ["library.item.arrived", "download.completed"]
  sensitive = ["playback.completed"] # 敏感事件须单独声明并经管理员显式批准
  ```
- **首批 6 类公开事件**：
  - 普通事件（`events`）：`library.item.arrived`、`library.item.deleted`（仅覆盖 Kino 主动媒体删除链路，不含磁盘外删扫描下线）、`download.completed`（不含宿主机绝对路径）、`subscription.changed`、`subscription.fulfilled`。
  - 敏感事件（`sensitive`）：`playback.completed`（未声明或未经管理员批准时宿主强制拒收）。
- **投递规则**：按插件严格保序投递，失败按 `5 / 30 / 120 / 600 / 1800` 秒退避重试（共 6 次），用尽或永久错误进死信并推进下一条；死信错误信息经宿主全路径脱敏后落库。

---

## 2. 统一宿主 API 网关、KPRC v2 Stdin 握手注密与粗粒度 Scope

所有插件（WASM 与 `exec/kprc`）均通过统一的宿主 API 网关与 Kino 交互，严禁直连数据库或读取宿主私密文件。

### 2.1 KPRC v2 进程环境与 Stdin 握手注密（`定-076`）
启动 `exec/kprc` 子进程时，宿主用白名单清理环境变量（仅保留 `PATH`/`LANG`/`LC_ALL`/`TZ`，并将 `HOME`/`TMPDIR` 锁定到插件专属数据目录）：
- **严禁将任何凭据写入子进程环境变量**：`KINO_PLUGIN_API_URL`、`KINO_PLUGIN_TOKEN`、`KINO_PLUGIN_PROXY_URL` **不再出现在子进程环境中**（彻底避免 `/proc/<pid>/environ` 泄露）。
- 宿主在拉起子进程后，立即经 `stdin` 发送 **KPRC v2** `Handshake` 首帧（`protocol_version = 2`，旧版 `1` 立即 fail-closed 拒绝），帧内包含：
  - `gateway_url`：本机回环宿主 API 网关基地址（例如 `http://127.0.0.1:<port>`）
  - `gateway_token`：短生命周期进程级 Bearer 令牌（停机时立即可撤）
  - `proxy_url`（可选）：仅当 `permissions.network = true` 且系统配置了全局出站代理时下发
  - `path_grants`：管理员已批准并解析完毕的宿主机目录授权列表（`{ path, mode: "read" | "rw" }`）
- `sdk/native/kino-exec-pdk` 的 `run_plugin_io` 在读循环内**同步处理 `Handshake` 帧**，在回发 `HandshakeReply` 及派生任何业务请求前完成 `HostClient` 初始化（零竞态、零锁竞争、零 `unsafe`）。插件直接通过 `host.path_grants()`、`host.call(...)`、`host.kv_*`、`host.secret_kv_*`、`host.system_proxy()` 调用宿主能力，并在宿主关闭 `stdin`（EOF）或发送 `Shutdown` RPC 时干净退出。

### 2.2 粗粒度 Scope 白名单（`[permissions].operations`）
优先申请**最小必需**的粗粒度 Scope（由宿主依据 `tools.toml` 与 `openapi.generated.json` 单一真源编译授权，未匹配、命中 `danger = true`、`*Settings*`/`*Configuration*` 或黑名单的接口一律默认拒绝 `403`）：

| Scope | 说明 | 风险级别 |
|---|---|---|
| `library:read` | 读取媒体库、影视条目、合集、元数据与字幕状态 | 只读 |
| `library:write` | 触发扫库、修改条目元数据/字幕/片头标记或移出条目 | 高敏写操作 |
| `subscriptions:read` | 读取订阅列表、追剧进度、待审候选与 RSS 状态 | 只读 |
| `subscriptions:write` | 创建/修改/暂停/删除订阅或审批订阅任务 | 高敏写操作 |
| `organize:read` | 读取整理入库队列、识别候选与上传队列状态 | 只读 |
| `organize:write` | 触发整理入库、审批识别结果或控制上传任务 | 高敏写操作 |
| `diagnostics:read` | 读取健康检查、后台任务、定时计划与媒体诊断 | 只读 |
| `diagnostics:write` | 触发计划任务、刷新诊断、STRM 探测或恢复回收站条目 | 高敏写操作 |
| `p115:read` | 读取 115 账号摘要、网盘目录、离线任务与回收站列表（不含 Cookie） | 只读 |
| `p115:proxy` | 通过宿主代发 115 积分与签到接口请求（宿主注入 Cookie，插件不可见） | 高敏代请求 |
| `p115:recyclebin` | 永久清空指定 115 账号回收站（不可恢复） | 高敏写操作 |
| `p115:offline` | 提交 115 离线任务、重试离线、索引同步或 STRM 任务 | 高敏写操作 |
| `sources:read` | 读取站点摘要、下载器状态与基础统计（不含 Cookie/密钥） | 只读 |
| `sources:pt` | 通过宿主代发已登记站点请求（宿主注入登录凭据） | 高敏代请求 |
| `notify:send` | 通过 Kino 通知系统发送通知 | 常规写操作 |

> 4 项更窄的最小权限操作名（`sources.pt.list`、`p115.accounts.list`、`p115.recyclebin.list`、`p115.offline.submit`）继续受支持，严格遵循最小权限仅匹配其精确路由（原 4 项与粗粒度 Scope 完全等价的旧别名 `sources.pt.proxy`、`p115.account.proxy`、`p115.recyclebin.clear`、`notify.send` 已随 Plan 111 P1-2 移除，请统一改用对应 Scope）。

### 2.3 插件专用脱敏接口（`/api/v1/plugin-api/*`）
通过 `kino_pdk::host_api_call`（WASM）或 `HostClient`（KPRC）调用，网关在并发满载时按调用 deadline 排队等待：
- 插件持久化 KV / 加密密文 KV（免申请额外 Scope；`kino-pdk` 提供统一 `data::get/set(secret)` 封装）：`/api/v1/plugin-api/kv/*`、`/api/v1/plugin-api/secret-kv/*`
- 插件结构化日志：`POST /api/v1/plugin-api/log`
- 系统代理信息（仅 `exec` 且 `permissions.network = true` 可用）：`GET /api/v1/plugin-api/system-proxy`
- 发送通知（需 `notify:send`）：`POST /api/v1/plugin-api/notify/send`
- 115 / 站点脱敏代请求（需对应 Scope）：`/api/v1/plugin-api/p115/*`、`/api/v1/plugin-api/pt/*`
- 标准 Kino API（需对应粗粒度 Scope）：`/api/v1/<路径>`（例如 `library:read` 调用 `GET /api/v1/libraries`）。

---

## 3. 标准开发工作流（`kino-plugin` CLI）

所有校验与打包命令均直接调用与 `kinod` 相同的契约与验包代码，确保本地通过即代表宿主可识别。

1. **生成纯 Rust 脚手架**：
   ```bash
   kino-plugin new ./my-plugin --id my-plugin --name "我的插件" --publisher "Me"
   # 可选模板：wasm（默认） | kprc
   kino-plugin new ./my-native --id my-native --name "原生插件" --publisher "Me" --template kprc
   ```
   - 第三方插件 ID **禁止**使用官方保留命名空间：`kino`、`kino-*`、`kino_*`、`bark`、`telegram`、`wecom`、`webhook`。

2. **编译产物并本地校验**：
   ```bash
   # WASM 轨道：
   cargo build --target wasm32-wasip2 --release
   cp target/wasm32-wasip2/release/<crate>.wasm ./my-plugin/plugin.wasm

   # KPRC 原生轨道：
   cargo build --release
   cp target/release/<crate> ./my-native/bin/plugin && chmod +x ./my-native/bin/plugin

   # 与宿主共享同一份 parse_manifest_with_warnings + verify_package：
   kino-plugin check ./my-plugin
   ```

3. **本地热重载联调（`[plugins] dev_dir`）**：
   - 在开发环境的 `kino.toml` 中配置 `[plugins]` `allow_exec_runtime = true` 与 `dev_dir = "./dev-plugins"`；
   - 运行热同步（**AI 自动化单次同步请加 `--once`，避免阻塞等待**）：
     ```bash
     kino-plugin dev ./my-plugin --dev-dir /path/to/dev-plugins --once
     ```
   - 宿主通过 `notify` 文件监听 + 300ms 防抖自动重载修改后的插件；若数据库已安装同名正式插件，`dev_dir` 会主动跳过绝不覆盖正式包。

4. **打包发布（`.kplugin`）**：
   ```bash
   kino-plugin pack ./my-plugin -o ./my-plugin-0.1.0.kplugin
   ```
   - 自动按安全黑名单过滤禁止条目（`.git/**`、顶层 `data/**`、任意位置的 `config.json`、`.env`、`.env.*`、`.DS_Store`、`__MACOSX`），生成确定性 PKZIP 2.0 归档与规范 `SHA256SUMS`，并在落盘前通过 `verify_package` 强校验。

5. **导出 JSON Schema**：
   ```bash
   kino-plugin schema -o contracts/plugin/v1/kino-plugin.schema.json
   ```

---

## 4. 硬性规范与安全底线

### 必须遵守
- **最小权限原则**：不联网就不开 `network = true`；不读写宿主目录就保持 `paths = []`；只申请实际会调用的 `operations`。
- **凭据走密文配置或 `secret-kv`**：严禁把用户的 Token、API Key、Cookie、密码硬编码在代码、清单、明文配置或日志中；表单密文字段用 `kind = "secret"`。
- **视图动作里的口令、验证码、密钥字段用 `secret` 类型**：面板只把这类字段列进 `secret_params`，宿主只对它们脱敏；条目 ID、搜索词、开关等其他参数原样送达。
- **KPRC 协议与安全校验**：`bin/plugin` 必须是与 `plugin.arch` 及宿主机架构一致的 64 位小端 ELF 可执行文件（`chmod +x`），启动与每次崩溃重启前宿主都会以 `openat2` 流式核验 SHA-256 并检查挂载点非 `noexec`；插件业务日志一律输出到 `stderr` 或调用 `host.log(...)`，绝不向 `stdout` 写入非 KPRC 帧数据。
- **零 `unsafe` 与确定性退出**：遵循工作区 `unsafe_code = "forbid"`；收到 `Shutdown` RPC 或 `stdin` EOF 时立即退出。
- **修改前确认影响**：调用高敏写操作或向生产实例安装非沙箱 `exec` 插件前，向用户清楚列出申请的权限与影响并获明确同意。

### 绝对禁止
- 试图在 `dev_dir` 或社区包中使用官方保留 ID（`kino` / `kino-*` / `kino_*` / `bark` / `telegram` / `wecom` / `webhook`）——宿主会硬拒绝。
- 把 `.git/`、运行期 `data/`、`config.json`、`.env` 等敏感或脏文件打进 `.kplugin` 包——`verify_package` 会直接拒绝。
- 试图通过环境变量、符号链接或路径遍历读取宿主配置文件、数据库、其他插件目录或 `dev_dir` 中其他插件。
- 在生产环境长期开启 `dev_dir` 或让社区/未签名 `exec` 插件跳过管理员明示同意（一键批准并启用仅限官方市场源中的官方 Ed25519 签名包）。
- 在 AI 会话里不带 `--once` 直接运行持续阻塞的 `kino-plugin dev` 监听命令。
