# Kino 插件开发指南（2.0 纯 Rust 双轨）

本文面向插件开发者，完整说明 Kino 2.0 **纯 Rust 双轨**运行形态选型、`kino-plugin.toml` 清单规范、WASM 沙箱单世界开发模型、KPRC v2 原生常驻协议（Stdin 首帧握手注密）、`.kplugin` 独立打包方法以及发布前验收清单。

- **适用宿主合同**为 3.x。使用新版配置页时填写 `contract = "^3.2"`，省略时宿主按 `"^3.0"` 解析。旧版 `^1.0`、`^2.0` 与 `oneshot` 协议已退役。
- **包格式**：标准 PKZIP 2.0 归档（`.kplugin`，≤ 50 MiB），内置 `kino-plugin.toml` 与 `SHA256SUMS`
- **目标平台**：WASM 沙箱单包全平台通用（市场索引 `platform = "any"` 或 `"wasm32-wasip2"`）；常驻原生 `exec/kprc` 仅支持 Linux 64 位 ELF（`linux-x86_64` 与 `linux-aarch64`）
- **热插拔体验**：双轨均支持**免重启热安装 / 热升级**、开发期 `[plugins] dev_dir` 免打包热重载，以及**保留数据 / 彻底清除双卸载模式**

---

## 1. 快速选型：纯 Rust 双轨架构

| 轨道 | 清单声明 | 工具链与产物 | 核心优势 | 适用场景与边界 |
| --- | --- | --- | --- | --- |
| **主轨 1：WASM 沙箱**（默认推荐） | `runtime = "wasm"`（可省略）<br>`contract = "^3.0"`（可省略） | Rust + `kino-pdk`（目标 `wasm32-wasip2`，唯一单世界 `kino:plugin@2.0.0`），产物 `plugin.wasm` | 真正 Wasmtime WASI 沙箱隔离、50~100 KB 极小体积、单包 `platform = "any"` 通吃 x86_64 / ARM64，受 `[limits] memory-mb` 硬限制 | 绝大多数场景：通知渠道、定时任务（上限 300 秒）、字幕源、片头片尾源、资源搜索源、声明式管理视图、外部回调端点与领域事件订阅；见 [Rust WASM 示例](../examples/rust-wasm-minimal/) |
| **原生轨 2：常驻原生二进制（`exec/kprc`）** | `runtime = "exec"`<br>`protocol = "kprc"`（可省略）<br>`arch = "linux-x86_64"` 或 `"linux-aarch64"` | Rust + `kino-exec-pdk`，产物 64 位小端 ELF `bin/plugin` | 独立进程组常驻子进程 + 单向 **KPRC v2** stdio 帧协议；凭据仅通过首帧 `stdin` `Handshake` 注入（绝不写入环境变量）；定时任务超时上限放宽至 **86400 秒（24 小时）** | 仅当必须维持长连接（如 Telegram MTProto / WebSocket / 长轮询）、调用系统能力或运行超 5 分钟长耗时任务时选用；属于本机进程，**无 OS 沙箱**，安装时需管理员显式知情确认 |

> **退役说明**：原 `protocol = "oneshot"` 与 `arch = "any"`（Shell / Python 脚本插件）已在合同 2.0 中彻底移除。所有插件统一使用纯 Rust `wasm` 或 `exec/kprc`，并通过统一的宿主 API 网关交互。

---

## 2. `kino-plugin.toml` 完整清单规范

每个 `.kplugin` 归档根目录必须包含 `kino-plugin.toml`（UTF-8 编码，≤ 256 KiB），所有复合键名均使用 `kebab-case`。

### 2.1 `[plugin]` 基础元数据

| 字段 | 必填 | 类型 / 约束 | 说明 |
| --- | --- | --- | --- |
| `id` | 是 | `^[a-z][a-z0-9_-]{2,56}$` | 唯一插件 ID（3~57 位小写字母开头，仅含小写字母、数字、下划线、短横线，**禁止点号**）。禁用保留路由（`status`、`upload`、`safe-mode`、`incoming`、`system`、`retained-data`、`market`）。社区插件严禁使用官方保留 ID（`kino`、`kino-*`、`kino_*`、`bark`、`telegram`、`wecom`、`webhook`） |
| `name` | 是 | 非空字符串 | 插件中心展示名称 |
| `version` | 是 | SemVer（≤ 64 字节，禁 `+build`） | 例如 `1.0.0`、`0.2.0-beta.1` |
| `description` | 是 | 非空字符串 | 插件功能说明 |
| `publisher` | 是 | 非空字符串 | 作者或组织名称 |
| `contract` | 否 | SemVer 范围要求 | 按所用功能填写最低版本，新版配置页用 `"^3.2"`。默认值为 `"^3.0"`，不兼容版本如 `"^2.0"` 会被宿主以 `unsupported_contract` 拒绝 |
| `runtime` | 否 | `"wasm"`（默认）或 `"exec"` | 执行运行时类型 |
| `protocol` | 条件 | `"kprc"`（`exec` 默认） | 仅 `runtime = "exec"` 可声明且**仅允许 `"kprc"`**；`wasm` 禁止声明 |
| `arch` | 条件 | `"linux-x86_64"` 或 `"linux-aarch64"` | `wasm` 禁止声明；`exec` 必填且必须与 `bin/plugin` ELF64 `e_machine` 严格一致（禁止 `"any"`） |

### 2.2 `[permissions]` 权限声明

未声明的权限在运行时会被宿主拦截，管理员在安装批准抽屉中会逐条审阅权限及其升级变更差异：

```toml
[permissions]
network = true
paths = [
  "library",
  { path = "/media/downloads", mode = "read" }
]
operations = ["library:read", "notify:send"]

[[permissions.callbacks]]
endpoint = "oauth-callback"
methods = ["GET"]
mode = "oauth"
description = "接收第三方授权回调"
```

- `network`（布尔，默认 `false`）：是否允许联网访问外部 HTTP/HTTPS 服务。
- `paths`（数组，最多 64 项）：可填 `"library"`（全部媒体库只读）、`"library:<id>"`（单个媒体库，不得与 `"library"` 同用）或以 `/` 开头的规范绝对路径（禁 `.`、`..`、`/data`、`/library`），对象写法支持 `mode = "read"`（默认）或 `mode = "rw"`。
- `operations`（字符串数组）：优先申请**最小必需**的粗粒度 Scope 白名单（未匹配、命中危险操作或系统设置接口一律默认拒绝 `403`）：

| 粗粒度 Scope | 风险等级 | 说明 |
| --- | --- | --- |
| `library:read` | 只读 | 读取媒体库、影视条目、合集、元数据与字幕状态 |
| `library:write` | **高敏写操作** | 触发扫库、修改条目元数据/字幕/片头标记或移出条目 |
| `subscriptions:read` | 只读 | 读取订阅列表、追剧进度、待审候选与 RSS 状态 |
| `subscriptions:write` | **高敏写操作** | 创建/修改/暂停/删除订阅或审批订阅任务 |
| `organize:read` | 只读 | 读取整理入库队列、识别候选与上传队列状态 |
| `organize:write` | **高敏写操作** | 触发整理入库、审批识别结果或控制上传任务 |
| `diagnostics:read` | 只读 | 读取健康检查、后台任务、定时计划与媒体诊断 |
| `diagnostics:write` | **高敏写操作** | 触发计划任务、刷新诊断、STRM 探测或恢复回收站条目 |
| `p115:read` | 只读 | 读取 115 账号摘要、网盘目录、离线任务与回收站列表（不含 Cookie） |
| `p115:proxy` | **高敏代请求** | 通过宿主代发 115 积分与签到接口请求（宿主注入 Cookie，插件不可见） |
| `p115:recyclebin` | **高敏写操作** | 永久清空指定 115 账号回收站（不可恢复） |
| `p115:offline` | **高敏写操作** | 提交 115 离线任务、重试离线、索引同步或 STRM 任务 |
| `sources:read` | 只读 | 读取站点摘要、下载器状态与基础统计（不含 Cookie/密钥） |
| `sources:pt` | **高敏代请求** | 通过宿主代发已登记站点请求（宿主注入登录凭据） |
| `notify:send` | 常规写操作 | 通过 Kino 通知系统发送通知 |

> 4 项更窄的最小权限操作名（`sources.pt.list`、`p115.accounts.list`、`p115.recyclebin.list`、`p115.offline.submit`）继续受支持，严格遵循最小权限仅匹配其精确路由（原 4 项与粗粒度 Scope 完全等价的旧别名 `sources.pt.proxy`、`p115.account.proxy`、`p115.recyclebin.clear`、`notify.send` 已随 Kino Plan 111 P1-2 移除，请统一改用对应 Scope）。

- `callbacks`（最多 16 项）：声明由宿主托管的外部回调端点 `/api/v1/hooks/{plugin_id}/{endpoint}/{key}`（支持 `/*subpath`、外部 `Authorization` 透传、安全原始字节回包；请求体上限 1 MiB，每分钟限流 120 次）。`methods` 支持 `GET`/`POST`/`PUT`/`PATCH`/`DELETE`，`mode` 可选 `"webhook"` 或 `"oauth"`。

### 2.3 `[limits]` 资源限额

| 字段 | 默认值 | 允许范围 | 说明 |
| --- | --- | --- | --- |
| `memory-mb` | `256` | `16` ~ `512` | **仅对 `runtime = "wasm"` 生效**的单插件内存硬上限（MiB） |
| `timeout-ms` | 普通 `60000`；定时/资源源 `300000` | 普通 `1000` ~ `60000`；WASM 定时/资源源 `1000` ~ `300000`；`exec` 定时任务最高 `86400000`（24 小时） | 单次调用超时（毫秒），超时后强制终止 |
| `data-dir-mb` | `2048` | `1` ~ `65536` | 插件持久化数据目录配额（MiB） |

> 升级插件版本时仅调整 `[limits]` 字段**不再触发权限重审**；只有变更 `network` / `paths` / `operations` / `callbacks` / `[subscribes].sensitive` 时才会改变权限摘要。

### 2.4 `[provides.*]` 扩展能力与 `[subscribes]` 领域事件订阅

一个插件可以声明单一能力，也可以组合多项能力（纯事件监听插件可仅声明 `[subscribes]`）：

1. **定时任务 `[provides.scheduled-task]`**
   ```toml
   [provides.scheduled-task]
   key = "daily_sync"
   display-name = "每日榜单同步"
   default-schedule = "0 9 * * *"   # 标准 5 段 Cron，可选
   default-enabled = false          # 建议出厂默认关闭，待管理员配置后开启
   ```
2. **通知渠道 `[provides.notify-channel]`**
   ```toml
   [provides.notify-channel]
   display-name = "我的通知渠道"
   supports-image = false
   supports-link = true

   [[provides.notify-channel.fields]]
   key = "api_token"
   label = "推送令牌"
   kind = "secret"
   required = true
   ```
   > 合同 2.0 反繁琐规则：`notify-channel` 与 `subtitle-provider` 的 `key` 和 `requires-secret` 可省略（宿主自动按 `plugin_<plugin.id>` 与必填密文字段推导）；`kind = "secret"` 自动推导 `secret = true`（显式写 `secret = false` 会被拒绝）。通知渠道最多声明 1 个密文字段，字段总数 1~32 个。
3. **资源源 `[provides.resource-source]`**
   ```toml
   [provides.resource-source]
   key = "my_search"
   display-name = "自定义网盘搜索"
   supports-unlock = false
   ```
4. **片头片尾提供方 `[provides.segment-provider]`**
   ```toml
   [provides.segment-provider]
   key = "my_segments"
   display-name = "自定义片头片尾源"
   ```
5. **在线字幕源 `[provides.subtitle-provider]`**
   ```toml
   [provides.subtitle-provider]
   display-name = "自定义字幕源"
   default-enabled = false
   default-priority = 50
   supports-quota-probe = false

   [provides.subtitle-provider.rate-limit]
   max-concurrency = 2
   min-interval-ms = 500
   default-quota-per-minute = 30
   ```
6. **声明式管理视图 `[provides.view]`**
   ```toml
   [provides.view]
   display-name = "插件控制台"
   ```
   支持宿主安全渲染的 4 原语声明式界面（`banner`、`kv_list`、`table`、`action_button`），插件不能注入任意 HTML/JS/CSS。视图动作中涉及口令、验证码、密钥的参数请使用 `secret` 类型，宿主仅对这类字段脱敏。
7. **领域事件订阅 `[subscribes]`**
   ```toml
   [subscribes]
   events = ["library.item.arrived", "download.completed"]
   sensitive = ["playback.completed"]   # 敏感事件须单独声明并经管理员批准
   ```
   首批公开普通事件：`library.item.arrived`、`library.item.deleted`、`download.completed`、`subscription.changed`、`subscription.fulfilled`；敏感事件：`playback.completed`。

### 2.5 `[[config.fields]]` 顶层配置表单

适用于定时任务、资源源、片头片尾、视图等能力的插件级配置（最多 32 个字段，字段 `key` 匹配 `^[a-z][a-z0-9_]{0,63}$`）：

| `kind` 值 | 默认值类型 | 说明 |
| --- | --- | --- |
| `text` | 字符串 | 普通单行文本 |
| `url` | 字符串 | 外部 HTTP/HTTPS 地址 |
| `local_service_url` | 字符串 | 局域网/本机服务地址 |
| `secret` | 字符串 | 密文字段（自动推导 `secret = true`，落库加密并在日志脱敏） |
| `integer` | 整数 | 数值参数 |
| `boolean` | 布尔值 | 开关项 |
| `select` | 字符串 | 单选，提供非空 `options = [{ value = "...", label = "..." }]` 或通过 `options-source` 从宿主获取选项 |
| `multi_select` | 字符串数组 | 多选（仅顶层 `[[config.fields]]` 支持，不可标记 `secret = true`） |
| `textarea` | 字符串 | 多行文本，可写 `format` 与 `import`（合同 `^3.2`） |
| `rows` | 对象数组 | 一行一条的小表格，1～3 列（合同 `^3.2`） |
| `folder` | 字符串 | 选择目录（合同 `^3.2`） |

### 2.6 配置页怎么写（合同 `^3.2`）

插件只需在 `kino-plugin.toml` 里声明「有哪些页、每页放哪些字段、左名片展示哪几条、输入范围与显隐条件」，**最终长什么样一律由 Kino 统一绘制**，不需要也不能手写 HTML / CSS。用到下方任意 3.2 写法时，清单里请把 `contract` 写为 `"^3.2"`。

#### 可直接抄的清单样板

```toml
[plugin]
id = "my-checkin"
name = "示例签到"
version = "0.1.0"
description = "按计划定时签到并记录结果。"
publisher = "YourName"
contract = "^3.2"
runtime = "wasm"

[provides.scheduled-task]
key = "daily_checkin"
display-name = "每日签到"
run-label = "立即签到"          # 主动作按钮（≤ 4 个汉字），不写则显示“立即运行”
default-schedule = "0 9 * * *"
default-enabled = false

[[config.pages]]                # 右侧页签；有字段时全部归页
key = "sites"
name = "站点"                   # 2～4 个字
items = ["enabled_sites", "site_paths", "request_timeout_secs"]

[[config.pages]]
key = "auth"
name = "鉴权"
items = ["auth_mode", "access_token"]

[[config.pages]]
key = "schedule"
name = "定时"
items = ["@schedule"]           # @schedule 放定时行；@callbacks 放回调地址行

[[config.facts]]                # 左侧名片短句，点击跳到对应行
label = "站点"
field = "enabled_sites"         # 或 @schedule、@next_run（不能指密文字段）

[[config.fields]]
key = "enabled_sites"
label = "参与签到"              # 2～6 个字，不带括号、单位或“可选”
kind = "multi_select"
options-source = "pt_sites"     # libraries / movie_libraries / series_libraries / ai_models / pt_sites / p115_accounts
default = []
any = "不处理"                  # 空着时的含义
max-items = 64

[[config.fields]]
key = "site_paths"
label = "签到路径"
kind = "rows"                   # 一行一条（1～3 列），保存为对象数组 [{ site = "...", path = "..." }]
columns = [
  { key = "site", label = "站点", required = true, options-source = "pt_sites" },
  { key = "path", label = "路径", required = true, placeholder = "/attendance.php" },
]
help-text = "不是 /attendance.php 时才填"   # 40 字以内，控件自明时直接删掉

[[config.fields]]
key = "request_timeout_secs"
label = "请求超时"
kind = "integer"
default = 30
unit = "秒"                     # 单位画在框内，不要写进名字
min = 1
max = 120                       # 另有 step、zero（0 的意思，如“不限”）

[[config.fields]]
key = "auth_mode"
label = "鉴权方式"
kind = "select"
default = "none"
options = [
  { value = "none", label = "无" },
  { value = "token", label = "令牌" },
]

[[config.fields]]
key = "access_token"
label = "访问令牌"
kind = "secret"
required = true                 # 被 when 藏起来时不算漏填
when = { field = "auth_mode", is = ["token"] }  # 只能指排在它前面的字段；或 filled = true/false
```

其余可用写法：`kind = "folder"`（选目录）；`multi_select` 不带 `options`/`options-source` 时是「填一个加一个」，加 `ordered = true` 支持拖动排序；`textarea` 支持 `format = "json" | "script"` 与 `import = [".js"]` 导入按钮；单选选项带 `hint` 会画成小卡片。带 `[provides.view]` 的插件可在运行时返回 `facts`（≤ 4 条短句）、`main`（唯一主动作）、`menu`（右上角菜单）、`test`（底栏测试按钮）和 `pages`（填进 `items = []` 的运行期页签）。

#### 样子由 Kino 定

| 事情 | 样子 |
|---|---|
| 单选 | 有 `hint` 的画小卡片；五个以内、每个不超过 4 个字的画切换条；其余下拉 |
| 多选 | 有选项画标签；没选项是填一个加一个 |
| 开关、数字、文件夹、密钥 | 和正式网站编辑弹窗同一套 |
| 表格 | 每行操作收进三个点；紧跟在表格后面的按钮就是它的“添加…”；出错的格子才有颜色 |
| 频率 | 一个下拉，“自定义”才多出一行 |
| 主动作 | `main` → 没有就看定时任务的 `run-label` → 都没有就不放 |
| 只有一页 | 用小窗，“启用”是第一行 |
| 没写 `pages` | 概况（`blocks`）、设置、定时、回调，按这个次序，空的不出现 |
| 手机 | 名片上的短句收起，页签在上，主动作进三个点 |

提交前请对照样板检查字段名称、单位和说明，并在 Kino 中确认每个字段都出现在预期的页签。

---

## 3. WASM 沙箱单世界开发模型（`kino:plugin@2.0.0`）

合同 2.0 将所有 WASM 能力统一收敛到单一 WIT 世界 **`extension-plugin-v1`**（`lifecycle` + `extension-dispatch`）：

- **单能力便捷门面**：定时任务与通知渠道可直接实现 `kino_pdk::TaskPlugin` / `kino_pdk::NotifyPlugin` 并调用 `export_task_plugin!` / `export_notify_plugin!`（完整最小示例见 [examples/rust-wasm-minimal](../examples/rust-wasm-minimal/)）。
- **多能力统一分发**：需要同时提供 `resource_source`、`view`、`callbacks`、`events` 等多项能力时，直接实现 `kino_pdk::bindings::extension_dispatch::Guest` 并按 `(req.capability, req.method)` 分发。
- **统一宿主 API 网关**：通过 `kino_pdk::host_api_call` 或强类型客户端（`kino_pdk::pt`、`kino_pdk::p115`、`kino_pdk::notify`、`kino_pdk::data`、`kino_pdk::secret_kv`）调用宿主能力：
  - 插件持久化 KV / 加密密文 KV（免额外 Scope）：`/api/v1/plugin-api/kv/*`、`/api/v1/plugin-api/secret-kv/*`
  - 结构化日志：`POST /api/v1/plugin-api/log`（或 `kino_pdk::log`）
  - 通知与脱敏代请求：`/api/v1/plugin-api/notify/send`、`/api/v1/plugin-api/p115/*`、`/api/v1/plugin-api/pt/*`
  - 标准 Kino API：`/api/v1/<路径>`（按 `[permissions].operations` 粗粒度 Scope 授权）

---

## 4. `kprc` v2 常驻原生协议概览

适合必须维持长连接（如 Telegram MTProto 客户端）或执行超 5 分钟长任务的原生 Rust 插件（`runtime = "exec"`，`protocol = "kprc"`，`arch = "linux-x86_64"` 或 `"linux-aarch64"`）：

- **帧格式**：`4 字节 ASCII 魔数 "KPRC"` + `4 字节大端无符号长度（1..=16 MiB）` + `UTF-8 JSON`（`KprcEnvelope`），采用单向 Host → Plugin stdio 控制通道。
- **零环境变量凭据与 Stdin 握手注密（KPRC v2）**：
  - 宿主以白名单清理子进程环境变量（仅保留 `PATH`/`LANG`/`LC_ALL`/`TZ`，并将 `HOME`/`TMPDIR` 锁定至插件专属数据目录），**严禁将任何网关地址、Bearer 令牌或代理凭据写入环境变量**（避免 `/proc/<pid>/environ` 泄露）。
  - 拉起子进程后，宿主立即经 `stdin` 发送 **KPRC v2** `Handshake` 首帧（`protocol_version = 2`，旧版 `1` 立即 fail-closed 拒绝），内含 `plugin_id`、`plugin_version`、`data_dir`、`gateway_url`、`gateway_token`、可选 `proxy_url` 以及已批准的 `path_grants`。
  - 插件收到 `Handshake` 后初始化本机回环 HTTP `HostClient` 并回发 `HandshakeReply`；后续所有日志、KV、密文 KV、通知、系统代理查询与宿主 API 请求统一通过 `gateway_url` + `Bearer gateway_token` 发起。
- **安全与生命周期**：
  - `bin/plugin` 必须是与 `plugin.arch` 及宿主机架构一致的 64 位小端 ELF 可执行文件；启动与崩溃重启前宿主会以 `openat2` 流式核验 SHA-256 并检查挂载点非 `noexec`。
  - 业务日志一律输出到 `stderr` 或调用 `host.log(...)`，**严禁向 `stdout` 写入非 KPRC 帧数据**。
  - 收到 `Shutdown` RPC 或 `stdin` EOF 时应立即干净退出。
  - Rust 开发者可直接复用 Kino 主仓 `sdk/native/kino-exec-pdk`（零 `unsafe`、同步握手初始化 `HostClient`）。

---

## 5. 打包成 `.kplugin`（无需克隆 Kino 主仓库）

### 5.1 `.kplugin` 归档白名单结构

`.kplugin` 是一个严格的 PKZIP 2.0 归档（禁止 Zip64、禁止加密、禁止符号链接、禁止多余尾字节、压缩比 ≤ 100:1、包大小 ≤ 50 MiB、解压总大小 ≤ 200 MiB、单产物 ≤ 64 MiB）：

```text
my-plugin-1.0.0-any.kplugin (PKZIP 2.0)
├── kino-plugin.toml           # 必填，使用新版配置页时声明 contract = "^3.2"
├── plugin.wasm                # runtime = "wasm" 必填（与 bin/plugin 二选一）
├── bin/plugin                 # runtime = "exec" 必填（64 位小端 ELF，与 plugin.wasm 二选一）
├── SHA256SUMS                 # 必填：按 UTF-8 路径升序排列的 "<64-hex>  <path>\n"
├── SIGNATURE                  # 可选：对 SHA256SUMS 原始字节的 Ed25519 签名 JSON
├── README.md                  # 可选
├── CHANGELOG.md               # 可选
├── icon.png                   # 可选（≤ 256 KiB）
├── schema/plugin-config.json  # 可选
└── assets/...                 # 可选静态资源（仅允许 png/jpg/jpeg/webp/svg/json/css/txt/woff2）
```

> 严禁在 `.kplugin` 中打包 `data/`、运行期 `config.json`、`.env`、`.git/`、任何密码/Token/Cookie/私钥或白名单以外的文件。

### 5.2 使用本仓库独立打包脚本一键出包

外部第三方作者无需克隆 Kino 主仓库，只需安装 Node.js 20+ 即可运行本仓自带的零依赖打包脚本（开发期也可使用主仓 `kino-plugin new/check/dev/pack`）：

```bash
# 1. 打包 Rust WASM 沙箱插件（单包全平台通用）
cargo build --target wasm32-wasip2 --release
node scripts/pack-kplugin.mjs \
  --plugin-dir examples/rust-wasm-minimal \
  --wasm-path target/wasm32-wasip2/release/example_rust_wasm.wasm \
  --out ./example-rust-wasm-0.1.0-any.kplugin

# 2. 打包常驻原生 exec/kprc 插件（按目标架构分别编译并校验 ELF64 e_machine）
node scripts/pack-kplugin.mjs \
  --plugin-dir /path/to/my-kprc-plugin \
  --bin-path /path/to/my-kprc-plugin-x86_64 \
  --out ./my-kprc-plugin-0.1.0-linux-x86_64.kplugin

node scripts/pack-kplugin.mjs \
  --plugin-dir /path/to/my-kprc-plugin \
  --manifest-path /path/to/kino-plugin-aarch64.toml \
  --bin-path /path/to/my-kprc-plugin-aarch64 \
  --out ./my-kprc-plugin-0.1.0-linux-aarch64.kplugin
```

命令成功执行后会直接打印 `size`（字节数）与 `sha256`（64 位小写 hex），添加 `--json` 可输出机器可读结果以便接入 CI 流水线。

---

## 6. 本地测试、热重载与双卸载核验

在提交商店上架前，请在本地 Kino 实例中完整核验以下闭环（开发期可在 `kino.toml` 配置 `[plugins] dev_dir = "./dev-plugins"` 配合 `kino-plugin dev --once` 免打包热重载）：

1. **免重启热安装**：打开 Kino「设置 → 插件中心」，上传打包好的 `.kplugin`，确认批准抽屉中显示的插件名称、运行时提示（WASM 沙箱 / 本机原生进程无沙箱）、能力列表与权限摘要与清单完全一致，批准启用后**无需重启 Kino** 即可触发运行。
2. **配置与密文脱敏**：保存包含 `kind = "secret"` 的配置项后刷新页面，确认前端仅回显占位态而不回吐明文；故意触发一次错误，确认执行日志与报错信息中不包含任何密钥或完整配置 JSON。
3. **正常与异常路径**：验证正常返回、空结果、网络超时、上游返回 `4xx/5xx` 时均能优雅降级并返回清晰的结构化错误。
4. **双模式卸载验证**：
   - **保留数据卸载**：卸载后重新安装同插件，确认持久化配置/状态按预期保留；
   - **彻底清除卸载**：彻底卸载后确认插件配置、密钥与数据目录被完全清理，无残留后台进程。

---

## 7. 发布前检查清单

- [ ] `[plugin].id` 匹配 `^[a-z][a-z0-9_-]{2,56}$`，未使用点号、保留路由或官方保留 ID
- [ ] `[plugin].version` 为合法 SemVer（无 `+build` 元数据），`contract` 与使用的功能匹配
- [ ] `wasm` 未声明 `arch`/`protocol`；`exec` 仅使用 `protocol = "kprc"`（可省略），且 `arch`（`linux-x86_64` / `linux-aarch64`）与 64 位小端 ELF `bin/plugin` 严格一致
- [ ] 配置页按 [2.6 节](#26-配置页怎么写合同-32) 写好分页、单位与显隐条件；用到 3.2 写法时 `contract = "^3.2"`
- [ ] 最小权限：仅申请实际使用的 `network`、`paths`、`operations`（优先粗粒度 Scope）与 `callbacks`
- [ ] 所有外部网络请求均设置合理超时，写操作具备幂等与去重保护，遵循零 `unsafe` 规范
- [ ] 运行期持久化状态仅通过宿主 KV / 密文 KV 或 `Handshake` 下发的专属 `data_dir` 读写，绝不修改插件包目录
- [ ] `exec/kprc` 插件业务日志一律输出到 `stderr` 或 `host.log(...)`，绝不向 `stdout` 打印非帧数据或任何凭据，并在收到 `Shutdown` / `stdin` EOF 时干净退出
- [ ] 若分发 Linux ELF 二进制，已在 Debian 12（`GLIBC_2.36`）或 musl 静态链接环境下验证兼容
- [ ] 使用 `node scripts/pack-kplugin.mjs` 或 `kino-plugin pack` 打包并通过完整性自检，无私货、无凭据、无符号链接
- [ ] 准备按照[商店上架指南](../CONTRIBUTING.md)提交公开 Release 与 Pull Request
