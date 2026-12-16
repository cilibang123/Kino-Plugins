# Security Policy

## 报告安全漏洞

请通过 [GitHub Security Advisory](https://github.com/cilibang123/Kino-Plugins/security/advisories/new) 私下报告可能影响用户或插件供应链的安全问题，包括但不限于：

- 官方 Ed25519 签名校验绕过、包内容替换或 `index.json` 防回放绕过；
- 社区插件存在隐蔽恶意代码、未披露数据上传、凭据窃取或越权读写；
- `.kplugin` 解包、哈希校验或构建流水线中的供应链风险。

普通功能缺陷或兼容性问题请直接提交公开 Issue。

## 报告要求

报告中请尽量提供：

- 受影响的插件 ID、版本号与目标平台（`any` / `linux-x86_64` / `linux-aarch64`）；
- 下载地址、文件 SHA-256 及最小复现步骤；
- **切勿**在公开 Issue、PR 或附件中粘贴真实密码、Token、Cookie、115 安全密钥或任何私钥。

## 安全模型边界

- **WASM 沙箱插件（`runtime = "wasm"`）**：运行于 Kino 托管的 WASI 沙箱内，仅可访问经管理员批准的网络/宿主操作权限，不能直接读写宿主机文件系统。
- **常驻原生二进制插件（`runtime = "exec"`，`protocol = "kprc"`）**：仅支持 `linux-x86_64` / `linux-aarch64` 64 位 ELF 可执行文件；凭据经 KPRC v2 首帧 `stdin` 握手注入（绝不写入子进程环境变量），但进程仍以与 Kino 相同的 OS 权限运行，**不受操作系统级沙箱隔离**。管理员在安装批准抽屉中必须显式知情确认。
- **官方签名与社区索引**：官方保留 ID（`kino` / `kino-*` / `kino_*` 及 `bark` / `telegram` / `wecom` / `webhook`）强制校验官方 Ed25519 签名；官方索引（`index.json`）配套发布 `index.json.sig` 防篡改。第三方社区插件由各自作者维护，索引收录不代表对第三方源码或外部服务的担保。

## 紧急下架与版本撤回

若发现严重安全隐患或失效恶意包，维护者可将对应版本标记为 `yanked`（撤回推荐）或从索引中移除插件条目。撤回与下架仅影响市场索引分发，不会远程删除用户已安装在本地的插件，请受影响用户及时在 Kino 插件中心卸载。
