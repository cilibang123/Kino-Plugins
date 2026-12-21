# Kino 官方插件路线图

本文件记录 Kino 官方插件的规划与发布节奏。所有官方插件源码统一在私有主仓库 `sdk/` 下闭源维护（仅使用 Rust WASM 或编译型原生 `exec` 二进制，确保契约零漂移且不泄露源码），通过本仓库 `cilibang123/Kino-Plugins` 的发布流水线完成 Ed25519 签名、GitHub Release 二进制分发以及 `index.json` / `index.json.sig` 自动发布（适用[官方插件专有许可](LICENSE-OFFICIAL-PLUGINS.md)）。未来 R18 独立姐妹产品 **Momo** 将另建独立仓库 `Momo-Plugins`，不在本仓混放。

## 第一批（随插件中心二期与插件市场首批上架 · 11 款）

| 插件 ID | 名称 | 运行形态 | 核心能力 | 说明 |
| --- | --- | --- | --- | --- |
| `kino-p115-checkin` | 115 账号签到 | WASM 沙箱（`any`） | `scheduled_task` | 通过主程序受控代理执行 115 账号每日幂等签到、积分回查与异常通知 |
| `kino-p115-recyclebin` | 115 回收站清空 | WASM 沙箱（`any`） | `scheduled_task` | 按保留天数定时或手动清理 115 回收站，出厂默认预演模式防误删 |
| `kino-pt-checkin` | PT 站点签到 | WASM 沙箱（`any`） | `scheduled_task` | 通过主程序受控站点代理执行 PT 站点每日签到与保活（支持 NexusPHP / M-Team） |
| `kino-theintrodb` | TheIntroDB 片头片尾 | WASM 沙箱（`any`） | `segment_provider` | 联网查询剧集片头、回顾、片尾与预告时间戳，助力播放器自动跳过 |
| `kino-subtitle-assrt` | 射手网字幕源 | WASM 沙箱（`any`） | `subtitle_provider` | 对接射手网（assrt.net）在线搜索、配额探测与字幕下载 |
| `kino-subtitle-xunlei` | 迅雷字幕源 | WASM 沙箱（`any`） | `subtitle_provider` | 对接迅雷字幕接口在线搜索与外挂字幕下载，免令牌开箱即用 |
| `kino-subtitle-n` | Fn 字幕源 | WASM 沙箱（`any`） | `subtitle_provider` | 通过在线字幕接口搜索与下载外挂字幕 |
| `bark` | Bark 通知 | WASM 沙箱（`any`） | `notify_channel` | 通过 Bark 推送通知至 iOS / macOS 设备，支持图片与跳转链接 |
| `webhook` | 通用 Webhook 通知 | WASM 沙箱（`any`） | `notify_channel` | 支持自定义模板与可选 HMAC-SHA256 签名的通用 HTTP Webhook 通知渠道 |
| `kino-re0` | RE0 资源 | WASM 沙箱（`any`） | `resource_source` / `scheduled_task` / `view` | 接入 RE0 多模式网盘资源搜索，支持积分上限保护、防重复解锁记录与每日定时自动签到 |
| `kino-tg-collector` | Telegram 资源采集器 | 原生常驻（`exec` / `kprc`） | `resource_source` / `view` | 基于 MTProto 长连接实时采集频道分享与磁力资源，内置 HTTP CONNECT 代理桥接 |

## 第二批（核心拆出、媒体补全与追更搜源 · 已上架 6 款）

| 插件 ID | 名称 | 运行形态 | 核心能力 | 说明 |
| --- | --- | --- | --- | --- |
| `kino-ai-translator` | AI 简介翻译 | WASM 沙箱（`any`） | `scheduled_task` / `view` | OpenAI 兼容接口批量将外文标题与简介译为简体中文，支持本地繁转简、质量把关与留底恢复，仅修改刮削字段、不动手改与锁定值 |
| `kino-douban-cn` | 豆瓣中文信息 | WASM 沙箱（`any`） | `scheduled_task` / `view` | 依据条目已有豆瓣号 / IMDb 号补全电影与剧集的中文简介、演职员中文名与角色，可选用豆瓣评分并支持面板手动搜绑与解绑 |
| `kino-pansou` | 盘搜网盘搜索 | WASM 沙箱（`any`） | `resource_source` / `view` | 对接自建 PanSou 盘搜 API，支持全站资源检索与交互式视图一键转存 115 或提交 115 离线下载 |
| `kino-douban-wish` | 豆瓣想看自动订阅 | WASM 沙箱（`any`） | `scheduled_task` / `view` | 定时或手动同步豆瓣公开「想看」收藏并自动创建 Kino 订阅，歧义或未收录条目支持在视图一键触发原生订阅 |
| `kino-subscribe-digest` | 订阅追更与入库日报 | WASM 沙箱（`any`） | `scheduled_task` / `view` | 监听媒体入库、订阅满足与下载完成领域事件，按滚动时间窗定时或手动推送中文追更入库日报，并在视图支持预览、立即发送与一键跳转影片详情 |
| `kino-remote-media-probe` | 云盘与 STRM 自动探测 | WASM 沙箱（`any`） | `scheduled_task` / `view` | 按所选物理媒体库定时或入库触发宿主探测 115 云盘与 STRM 媒体信息及缺省截图，不接触 115 凭据、零额外进程，全程服从主程序 115 风控与播片让路保护 |

## 后续规划中（欢迎社区共建）

以下方向仍在规划推进中，优先以轻量 WASM 沙箱（确需长连接时采用常驻原生 `exec/kprc`）落地，并欢迎社区共同参与：

| 规划方向 | 预期运行形态 | 核心能力 | 场景说明 |
| --- | --- | --- | --- |
| **猫眼 / TMDB 热门榜单订阅** | WASM 沙箱（`any`） | `scheduled_task` | 按评分、地区与类型过滤猫眼票房榜及 TMDB 趋势榜，定时生成追新建议或入库订阅 |
| **PT 站内信提醒** | WASM 沙箱（`any`） | `scheduled_task` | 定时巡检已启用 PT 站点未读站内信（考核、警告、官方通知），异常直达 Kino 通知渠道 |
| **什么值得买签到** | WASM 沙箱（`any`） | `scheduled_task` | 每日自动完成值得买日常签到与任务保活，异常时主动发送提醒 |
| **Seerr（Overseerr / Jellyseerr）接入** | WASM 沙箱（`any`） | `scheduled_task` / `callbacks` | 双向同步 Seerr 用户的求片请求与媒体库入库状态，便于家庭/亲友协同点片 |

## 社区共建

如果你已经实现了上述某个方向或其他实用插件，无需等待官方版本，欢迎直接按照[插件开发指南](docs/PLUGIN_DEVELOPMENT.md)开发并通过[商店上架指南](CONTRIBUTING.md)提交 Pull Request 上架到公开市场！
