# Kino Plugins

**Kino** 官方插件二进制分发门户、纯 Rust 双轨开发模板与公开插件市场索引仓库（`cilibang123/Kino-Plugins`）。

- **定位与分仓边界**：本仓库专用于 **Kino（通用影视 / 家庭亲友 / NAS 场景）** 的官方闭源插件分发与合规社区插件索引；未来 R18 独立姐妹产品 **Momo** 将另建独立仓库 **`Momo-Plugins`**，不在本仓库混放。
- **闭源二进制分发**：所有官方插件源码均保留在私有主仓内，本仓库仅公开发布经编译与 Ed25519 签名的 `.kplugin` 二进制成品及 `index.json` / `index.json.sig`，支持 Kino 实例免登录一键安装；第三方开发者也可直接在此查阅文档、独立打包并提交社区插件 PR。

## 开发者入口

| 我想做什么 | 从这里开始 |
| --- | --- |
| 第一次开发 Kino 插件（2.0 纯 Rust 双轨全指南） | [插件开发指南](docs/PLUGIN_DEVELOPMENT.md) |
| 用 AI 辅助写/调试/打包插件（Agent Skill） | [AI 插件开发技能（`kino-plugin-dev`）](skills/kino-plugin-dev/SKILL.md) |
| Rust WASM 沙箱写 50 KB 全平台插件 | [Rust WASM 示例（`example-rust-wasm`）](examples/rust-wasm-minimal/) |
| 提交第三方插件首次上架或发布新版本 | [商店上架指南](CONTRIBUTING.md) |
| 3 步自建个人第三方 GitHub 插件源（免私钥、免提 PR） | [自建第三方 GitHub 插件源](CONTRIBUTING.md#6-3-步自建个人第三方-github-插件源免私钥免提-pr) |
| 复制社区插件索引条目模板 | [索引条目模板](templates/plugin.json) |
| 查阅市场索引 JSON Schema（`schema = 1`） | [条目 JSON Schema](schema/plugin-entry.schema.json) |
| 了解官方插件首批与后续规划 | [官方插件路线图](ROADMAP.md) |
| 报告安全漏洞或申请紧急下架 | [安全政策](SECURITY.md) |

## 纯 Rust 双轨运行形态快速选型（合同 `^2.0`）

Kino 插件系统在合同 2.0 正式采用**纯 Rust 双轨架构**（**WASM 沙箱** + **常驻原生 `exec/kprc` 二进制**，已移除旧版 `oneshot` 与 `arch = "any"`），两条轨道均通过统一宿主 API 网关交互，并支持**免重启热安装**与**保留数据 / 彻底清除双卸载模式**：

| 运行形态 | 清单声明 | 推荐工具链 | 隔离与分发特点 | 典型适用场景 |
| --- | --- | --- | --- | --- |
| **主轨 1：WASM 沙箱**（默认推荐） | `runtime = "wasm"`（可省略）<br>`contract = "^2.0"`（可省略）<br>索引 `platform = "any"` | Rust（`kino-pdk`，目标 `wasm32-wasip2`，单世界 `kino:plugin@2.0.0`） | 50~100 KB 单包全平台通吃，运行在 Wasmtime WASI 沙箱内，受 `[limits] memory-mb` 硬限制 | 签到任务、字幕源、片头片尾、通知渠道、资源源、声明式视图、回调端点与领域事件订阅 |
| **原生轨 2：常驻原生二进制（`exec/kprc`）** | `runtime = "exec"`<br>`protocol = "kprc"`（可省略）<br>`arch = "linux-x86_64"` 或 `"linux-aarch64"` | Rust（`kino-exec-pdk`，编译为 64 位小端 ELF 可执行文件） | 独立进程组常驻子进程 + 单向 **KPRC v2** stdio 帧协议；凭据仅经首帧 `stdin` `Handshake` 注入（绝不落环境变量）；定时任务超时上限放宽至 24 小时；本机进程无 OS 沙箱 | Telegram MTProto 长连接采集、持续流式监听、调用系统能力或超 5 分钟长耗时任务 |

首次开发推荐路径：

1. 阅读[插件开发指南](docs/PLUGIN_DEVELOPMENT.md)，依据是否需要长连接或超长任务选定 `wasm` 沙箱或 `exec/kprc` 原生轨道。
2. 复制[Rust WASM 示例](examples/rust-wasm-minimal/)（或使用主仓 `kino-plugin new` 生成 `wasm` / `kprc` 脚手架），编写 `kino-plugin.toml`（`contract = "^2.0"`）与 Rust 实现代码。
3. 使用本仓库自带的独立打包脚本 `node scripts/pack-kplugin.mjs`（或 `kino-plugin pack`）生成 `.kplugin`（**无需克隆 Kino 主仓库**），在本地 Kino 插件中心上传实测。
4. 在你自己的公开 GitHub 仓库创建版本化 Release，上传 `.kplugin` 与校验值。
5. 按[商店上架指南](CONTRIBUTING.md)新增 `plugins/<id>.json` 并提交 Pull Request。

## 插件市场索引工作方式

Kino 插件市场采用 `schema = 1` 多版本索引格式，支持版本历史（`versions[]`）、预发布（`prerelease`）、问题版本撤回（`yanked`）、最低宿主合同要求（`min_contract`）、权限摘要预览（`permissions_summary`）与多市场源聚合：

```text
作者公开仓库与版本化 GitHub Release（.kplugin + SHA-256）
                        │
                        ▼
             plugins/<plugin-id>.json
                        │
                        ▼  node scripts/build-catalog.mjs
        index.json  +  index.json.sig（官方 Ed25519 签名）
                        │
                        ▼
        Kino 插件中心「插件市场」→ 管理员批准抽屉 → 热安装
```

官方市场索引地址：

```text
https://raw.githubusercontent.com/cilibang123/Kino-Plugins/main/index.json
```

官方索引配套签名地址（由 Kino 内置官方公钥验签并做 `generated_at` 防回放校验）：

```text
https://raw.githubusercontent.com/cilibang123/Kino-Plugins/main/index.json.sig
```

## 责任与安全边界

请开发者与管理员清晰区分双轨运行形态的安全模型：

- **WASM 沙箱插件（`runtime = "wasm"`）**：受 Kino WASI 沙箱隔离，仅能调用管理员明确批准的网络访问或白名单宿主操作，无法直接读取宿主机本地文件或环境变量。
- **常驻原生二进制插件（`runtime = "exec"`，`protocol = "kprc"`）**：仅支持 `linux-x86_64` / `linux-aarch64` 64 位 ELF 可执行文件，凭据经 KPRC v2 首帧 `stdin` 握手注入（绝不写入环境变量），但进程仍以与 Kino 相同的 OS 用户权限运行，**不受操作系统级沙箱隔离**。Kino 安装批准抽屉会以醒目提示要求管理员显式知情确认后才可启用。
- **官方保留命名空间**：`kino`、`kino-*`、`kino_*` 以及 `bark`、`telegram`、`wecom`、`webhook` 为官方保留插件 ID，Kino 宿主会强制校验官方 Ed25519 签名以防冒充；第三方社区插件请使用独立非保留 ID。
- **社区责任边界**：第三方插件的源码、二进制产物、Release 可用性与后续维护由各自作者负责。本仓库维护者负责索引格式校验、基本安全审查与必要时的版本 `yanked` / 下架处理，不对第三方插件源码行为或外部服务作担保。
- **零凭据承诺**：本仓库严禁提交任何密码、Token、Cookie、115 安全密钥或签名私钥。

## 许可证

- **本仓库工具与文档**：校验脚本、打包工具、JSON Schema、开发文档与极简示例模板采用 [MIT License](LICENSE)。
- **官方插件二进制成品（`origin = "official"`）**：闭源专有软件，源码保留于私有主仓，按 [官方插件专有许可（All Rights Reserved）](LICENSE-OFFICIAL-PLUGINS.md) 仅通过本仓库 Release 分发 `.kplugin` 二进制包，免费授权于合法 Kino 实例安装使用，禁止反编译与未授权二次分发。
- **第三方社区插件（`origin = "community"`）**：各自沿用其作者声明的许可证。
