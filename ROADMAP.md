# Kino 官方插件路线图

本文件记录 Kino 官方插件的规划与发布节奏。所有官方插件源码统一在私有主仓库 `sdk/` 下闭源维护（仅使用 Rust WASM 或编译型原生 `exec` 二进制，确保契约零漂移且不泄露源码），通过本仓库 `cilibang123/Kino-Plugins` 的发布流水线完成 Ed25519 签名、GitHub Release 二进制分发以及 `index.json` / `index.json.sig` 自动发布（适用[官方插件专有许可](LICENSE-OFFICIAL-PLUGINS.md)）。未来 R18 独立姐妹产品 **Momo** 将另建独立仓库 `Momo-Plugins`，不在本仓混放。

## 第一批（随插件中心二期与插件市场首批上架 · 11 款）

| 插件 ID | 名称 | 运行形态 | 核心能力 | 说明 |
| --- | --- | --- | --- | --- |
| `kino-p115-checkin` | 115 账号签到 | WASM 沙箱（`any`） | `scheduled_task` | 通过主程序受控代理执行 115 账号每日幂等签到、积分回查与异常通知 |
| `kino-p115-recyclebin` | 115 回收站清空 | WASM 沙箱（`any`） | `scheduled_task` | 按保留天数定时或手动清理 115 回收站，出厂默认预演模式防误删 |
| `kino-pt-checkin` | PT 站点签到 | WASM 沙箱（`any`） | `scheduled_task` | 通过主程序受控站点代理执行 PT 站点每日签到与保活（支持 NexusPHP / M-Team） |
| `kino-segments` | 片头片尾 | WASM 沙箱（`any`） | `segment_provider` / `view` | 整合 TheIntroDB、IntroDB 与 TODB 三个片头片尾来源（已取代原 `kino-theintrodb`），默认全开、可按需开关并按序自动兜底，支持统一连接测试 |
| `kino-subtitle-assrt` | 射手网字幕源 | WASM 沙箱（`any`） | `subtitle_provider` | 对接射手网（assrt.net）在线搜索、配额探测与字幕下载 |
| `kino-subtitle-xunlei` | 迅雷字幕源 | WASM 沙箱（`any`） | `subtitle_provider` | 对接迅雷字幕接口在线搜索与外挂字幕下载，免令牌开箱即用 |
| `kino-subtitle-feiniu` | 飞牛字幕源 | WASM 沙箱（`any`） | `subtitle_provider` | 通过在线字幕接口搜索与下载外挂字幕 |
| `bark` | Bark 通知 | WASM 沙箱（`any`） | `notify_channel` | 通过 Bark 推送通知至 iOS / macOS 设备，支持图片与跳转链接 |
| `webhook` | 通用 Webhook 通知 | WASM 沙箱（`any`） | `notify_channel` | 支持自定义模板、可选 HMAC-SHA256 签名与 Emby `library.new` 兼容推送（MoviePilot 表单 `data` / 纯 JSON）的通用 HTTP Webhook 通知渠道 |
| `kino-re0` | RE0 资源 | WASM 沙箱（`any`） | `resource_source` / `scheduled_task` / `view` | 接入 RE0 多模式网盘资源搜索，支持积分上限保护、防重复解锁记录与每日定时自动签到 |
| `kino-tg-collector` | Telegram 资源采集器 | 原生常驻（`exec` / `kprc`） | `resource_source` / `view` | 基于 MTProto 长连接实时采集频道分享与磁力资源，内置 HTTP CONNECT 代理桥接 |

## 第二批（核心拆出、媒体补全与追更搜源 · 已上架 5 款）

| 插件 ID | 名称 | 运行形态 | 核心能力 | 说明 |
| --- | --- | --- | --- | --- |
| `kino-ai-translator` | AI 资料翻译 | WASM 沙箱（`any`） | `scheduled_task` / `view` | 接入全站统一 AI 模型池或自定义 OpenAI 兼容接口，将外文标题、剧情简介及演职员/角色名译为简体中文，支持本地繁转简、长简介分段、质量把关与留底恢复，适配本地大模型长超时与 Momo 视频库 |
| `kino-douban-cn` | 豆瓣中文信息 | WASM 沙箱（`any`） | `scheduled_task` / `view` | 依据条目已有豆瓣号 / IMDb 号补全电影与剧集的中文简介、演职员中文名与角色，可选用豆瓣评分并支持面板手动搜绑与解绑 |
| `kino-pansou` | 盘搜网盘搜索 | WASM 沙箱（`any`） | `resource_source` / `view` | 对接自建 PanSou 盘搜 API，支持全站资源检索与交互式视图一键转存 115 或提交 115 离线下载 |
| `kino-douban-wish` | 豆瓣想看自动订阅 | WASM 沙箱（`any`） | `scheduled_task` / `view` | 定时或手动同步豆瓣公开「想看」收藏并自动创建 Kino 订阅，歧义或未收录条目支持在视图一键触发原生订阅 |
| `kino-subscribe-digest` | 订阅追更与入库日报 | WASM 沙箱（`any`） | `scheduled_task` / `view` | 监听媒体入库、订阅满足与下载完成领域事件，按滚动时间窗定时或手动推送中文追更入库日报，并在视图支持预览、立即发送与一键跳转影片详情 |

## 第三批（平台榜单 · 12 款）

只读平台公开榜单，不需要登录。装上后，发现页左上角多一个来源，设置 › 订阅 › 订阅源里可以按榜单勾选。

| 插件 ID | 名称 | 运行形态 | 核心能力 | 说明 |
| --- | --- | --- | --- | --- |
| `kino-chart-tencent` | 腾讯视频榜单 | WASM 沙箱（`any`） | `chart_source` | 电影、电视剧、综艺与动漫热搜榜 |
| `kino-chart-iqiyi` | 爱奇艺榜单 | WASM 沙箱（`any`） | `chart_source` | 电影、电视剧、综艺与动漫风云榜 |
| `kino-chart-youku` | 优酷榜单 | WASM 沙箱（`any`） | `chart_source` | 电影、电视剧与综艺频道页的精选排行榜 |
| `kino-chart-bilibili` | B 站榜单 | WASM 沙箱（`any`） | `chart_source` | 番剧、国创、电影、电视剧、纪录片与综艺榜单 |
| `kino-chart-mango` | 芒果 TV 榜单 | WASM 沙箱（`any`） | `chart_source` | 热播剧集、王牌节目与全网热播电影 |
| `kino-chart-maoyan` | 猫眼榜单 | WASM 沙箱（`any`） | `chart_source` | 电影票房榜与全网剧集热度榜 |
| `kino-chart-douban` | 豆瓣榜单 | WASM 沙箱（`any`） | `chart_source` | 电影、剧集、动画、纪录片与综艺共 29 个榜单及片库筛选，附带豆瓣编号与评分 |
| `kino-chart-netflix` | Netflix 榜单 | WASM 沙箱（`any`） | `chart_source` | 全球每周 Top 10，分英语与非英语 |
| `kino-chart-imdb` | IMDb 榜单 | WASM 沙箱（`any`） | `chart_source` | 热门电影、热门剧集与电影 Top 250 |
| `kino-chart-bangumi` | Bangumi 番剧榜单 | WASM 沙箱（`any`） | `chart_source` | 本季在播番剧清单与评分 |
| `kino-chart-calendar` | 观影日历榜单 | WASM 沙箱（`any`） | `chart_source` | 已上线的电影数字版与国内平台上线榜单 |
| `kino-chart-tmdb` | TMDb 榜单 | WASM 沙箱（`any`） | `chart_source` | 复用主程序的 TMDb 数据，提供热门、高分与即将上映 |

## 第四批（在线频道 · 2 款）

两个插件共用在线频道页，管理员可以按用户设置访问权限。升级到脚本频道 0.3.0 前请先留存原脚本，升级后需要重新导入。

| 插件 ID | 名称 | 运行形态 | 核心能力 | 说明 |
| --- | --- | --- | --- | --- |
| `kino-online-m3u` | M3U 直播频道 | WASM 沙箱（`any`） | `online_channel` | 解析标准 M3U / M3U8 直播订阅列表或本地文本，支持分组浏览、搜索、同名多线路聚合与纯公网安全代理播放 |
| `kino-online-js-runner` | 脚本频道 | WASM 沙箱（`any`） | `online_channel` | 需要 Kino 插件接口 3.3。可用网址、文件或粘贴添加最多 16 个脚本，支持 Kino 脚本和未加密的 Forward 模块。每个脚本单独显示为一个来源。 |

## 第五批（弹幕 · 1 款）

“公共弹幕”和“弹弹play 兼容弹幕”已合并。请安装新的“弹幕”插件，需要使用弹弹play 时重新填写接口地址。旧插件的设置不会自动转入。

| 插件 ID | 名称 | 运行形态 | 核心能力 | 说明 |
| --- | --- | --- | --- | --- |
| `kino-danmaku` | 弹幕 | WASM 沙箱（`any`） | `danmaku_provider` | 支持腾讯视频、爱奇艺、芒果 TV、哔哩哔哩和 Animeko。配置弹弹play 后优先匹配，未命中或出错时再查公共来源。多条候选由管理员选择。 |

## 第六批（AI 字幕 · 1 款）

使用 Kino 插件接口 3.2，为缺少中文字幕的影片翻译已有的外文文本字幕。

| 插件 ID | 名称 | 运行形态 | 核心能力 | 说明 |
| --- | --- | --- | --- | --- |
| `kino-ai-subtitle` | AI 字幕翻译 | WASM 沙箱（`any`） | `scheduled_task` / `view` | 译文可选简体或繁体中文，另存为 SRT 文件。可用全站 AI 模型或自定义接口，自动翻译默认关闭 |

## 第七批（STRM 单向导出 · 1 款）

使用 Kino 插件接口 3.5（`network = false` 零出站纯 WASM 沙箱），仅通过宿主授权的专用导出目录与只读播放密钥将媒体库影片单向导出为标准 STRM、NFO、外挂字幕与图像资产，供 Infuse、VidHub、Emby、Kodi 等外部播放器或媒体服务器使用。

| 插件 ID | 名称 | 运行形态 | 核心能力 | 说明 |
| --- | --- | --- | --- | --- |
| `kino-strm-export` | STRM 单向导出 | WASM 沙箱（`any`） | `scheduled_task` / `view` | 支持受限播放密钥直连与自定义 URL 模板双导出模式、仅基于实测流规格生成 NFO、入库/删除事件增量维护、SHA-256 幂等跳过与骤降防误删人工确认保护 |

## 后续规划中（欢迎社区共建）

以下方向仍在规划推进中，优先以轻量 WASM 沙箱（确需长连接时采用常驻原生 `exec/kprc`）落地，并欢迎社区共同参与：

| 规划方向 | 预期运行形态 | 核心能力 | 场景说明 |
| --- | --- | --- | --- |
| **PT 站内信提醒** | WASM 沙箱（`any`） | `scheduled_task` | 定时巡检已启用 PT 站点未读站内信（考核、警告、官方通知），异常直达 Kino 通知渠道 |
| **什么值得买签到** | WASM 沙箱（`any`） | `scheduled_task` | 每日自动完成值得买日常签到与任务保活，异常时主动发送提醒 |
| **Seerr（Overseerr / Jellyseerr）接入** | WASM 沙箱（`any`） | `scheduled_task` / `callbacks` | 双向同步 Seerr 用户的求片请求与媒体库入库状态，便于家庭/亲友协同点片 |

## 社区共建

如果你已经实现了上述某个方向或其他实用插件，无需等待官方版本，欢迎直接按照[插件开发指南](docs/PLUGIN_DEVELOPMENT.md)开发并通过[商店上架指南](CONTRIBUTING.md)提交 Pull Request 上架到公开市场！
