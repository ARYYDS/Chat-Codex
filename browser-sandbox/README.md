# Browser Sandbox（Local Browser Sandbox & MCP Hub）

本模块定位为本机 **原版官方 Google Chrome 仅桥接（Bridge-Only）多实例隔离沙箱** 与 **本地安全增强浏览器 MCP 基座**。

> **硬性架构红线**：仅桥接 **官方原版 Google Chrome 内核**；**零 JS 指纹伪造**、**零 `--remote-allow-origins=*`**、**零 `--no-sandbox`**、**零 TLS-MITM 破坏原生 JA4/H3**。

---

## 1. 工作区结构

```text
browser-sandbox/
├── README.md                     # 架构总览、双轨模式、快速上手与安全红线
├── package.json                  # 模块脚本入口（chrome/debug/mcp/guard/test:*）
├── .gitignore                    # 忽略 profile、captures、日志、.env 及 Rust target
├── scripts/
│   ├── start-chrome.ps1          # 无 cmd.exe 插值启动器（clean|debug|forensic + 强校验 + ACL）
│   └── start-chrome.bat          # 纯 ASCII 启动脚本（clean|debug|forensic）
├── src/
│   ├── cdp.mjs                   # 环回 SSRF 校验（validateCdpUrl）+ Playwright-over-CDP 基础库
│   ├── clean-cdp.mjs             # 零依赖零 Runtime.enable 扁平 CDP 客户端（Node v24 WebSocket）
│   ├── network-capture.mjs       # 多跳线字节、SSE 被动流、fail-closed 脱敏与 Zstd NDJSON/HAR
│   ├── cookie-sync.mjs           # 浏览器目标 Storage.setCookies §2.5 清洗同步与隔离降级
│   ├── profile-manager.mjs       # profiles.json 端口池、Rust sandbox-guard JSONL 监管与 RSS 看门狗
│   ├── mcp-clean-capture.mjs     # Stdio MCP 2024-11-05 服务（Spotlighting/防下载/Scheme 白名单）
│   └── status.mjs                # CDP 端点健康探针
├── rust/
│   └── sandbox-guard/            # 独立 Rust Win32 监管器（嵌套 Job Object/锁/ACL/清理/SSRF 代理）
├── tests/                        # G1-G10 工程混沌门禁 + RT-01..RT-14 本地白帽红蓝自测套件
└── notes/
    └── chrome-sandbox.md         # Chrome 159 实测机理、Win11 进程模型与协议盲区笔记
```

---

## 2. 双模式运行与统一端口规划

| 模式 | 用途 | 核心启动策略 |
|---|---|---|
| **`clean`（Mode 1 默认）** | 原版桌面零失真观测与桥接 | 仅保留 `--remote-debugging-port/address`、`--user-data-dir`、`--no-first-run`、`--no-default-browser-check`、`--hide-crash-restore-bubble`；零 `Runtime.enable` |
| **`debug`（Mode 2 调试/审计）** | 前端性能追踪、AppSec 审计与自动化压测 | 低噪开关 + 单一合并 `--disable-features=...AvoidCorsURLLoaderRestartOnRedirect,TcpPortRandomizationWin`；AppSec 审计必配 `Network.enable` + `Audits.enable` |
| **`forensic`（按需取证）** | 底层 TCP/TLS/H2/QUIC/WS/Beacon 线级取证 | 追加 `--log-net-log=<path> --net-log-capture-mode=Default --net-log-max-size-mb=50 --net-log-duration=60 --net-log-file-format=ndjson` |

| 端口 | 角色 | 归属模块 |
|---:|---|---|
| **`9333`..`9399`** | 根级通用隔离沙箱与动态 Profile 端口池（默认 `9333`） | 根目录 `scripts/`、`src/`、`ProfileManager` |
| **`9225` / `9222` / `9223`** | L0 Master Seed / L1 Worker 1 & 2 | `Chat-Codex` |
| **`8765`** | Studio 控制面（仅 `127.0.0.1` + Bearer Token） | `Chat-Codex` |

---

## 3. 快速上手

```powershell
# 1. 编译独立 Rust Win32 监管器（嵌套 Job Object + 文件锁 + ACL + 无 MITM SSRF 代理）
npm run guard:build

# 2. 启动原版隔离 Chrome（clean 默认模式 / debug 调试模式 / forensic 取证模式）
npm run chrome
npm run chrome:debug
npm run chrome:forensic

# 自定义参数（禁止 &|<>^% 注入字符，StartUrl 仅允许 about:blank / http:// / https://）
pwsh -NoProfile -File .\scripts\start-chrome.ps1 `
  -Mode clean -Port 9333 `
  -ProfileDir ".\profiles\dev-frontend" `
  -StartUrl "http://127.0.0.1:5173"

# 3. 探针检查 & 运行实测验证套件
npm run status
npm run test:self
npm run test:redblue
npm run test:chaos
```

---

## 4. 接入本地浏览器 MCP

### 4.1 通用调试 MCP（`chrome-devtools-mcp@1.17.0` 安全加固配置）

已升级至 **`chrome-devtools-mcp@1.17.0`**（修复 `GHSA-xfxg-8r4q-wj4v`、`GHSA-5hw5-4q87-m6x9`、`GHSA-f843-mx7w-9v6r` 等公告，并移除已废弃的旧实验性页面路由参数）：

```json
{
  "mcpServers": {
    "local-browser-sandbox-debug": {
      "command": "npx",
      "args": [
        "-y",
        "chrome-devtools-mcp@1.17.0",
        "--browserUrl=http://127.0.0.1:9333",
        "--no-performance-crux",
        "--no-usage-statistics",
        "--workspace=<path-to-repo>/browser-sandbox",
        "--redactNetworkHeaders",
        "--idleTimeout=30m"
      ]
    },
    "local-browser-sandbox-clean": {
      "command": "node",
      "args": [
        "<path-to-repo>/browser-sandbox/src/mcp-clean-capture.mjs"
      ]
    }
  }
}
```

也可直接通过 `npm run mcp:debug` 或 `npm run mcp:clean` 启动。

---

## 5. 核心能力与安全红线

- **严格环回与 SSRF 防护**：`src/cdp.mjs` 强制校验 `http:` + `127.0.0.1`/`localhost`；开启 `ssrfLock` 时由 Rust `sandbox-guard proxy` 进行一次性 DNS 解析固定与内网 CIDR 拦截，并配对 `--disable-quic --webrtc-ip-handling-policy=disable_non_proxied_udp --force-webrtc-ip-handling-policy=disable_non_proxied_udp`。
- **零 `Runtime.enable` Mode 1 桥接**：`src/clean-cdp.mjs` 通过 `Page.createIsolatedWorld -> DOM.describeNode -> DOM.resolveNode`（支持负数 64 位 V8 Isolate ID）与 `frameId` 索引规避 prerender 挂死（`#43842`）、`Error.cause` 循环（`#3337`）与最小化截图假死（`#3598`）。
- **准确网络抓包与 fail-closed 脱敏**：`src/network-capture.mjs` 汇总多跳 `encodedDataLength`、规避 SW `CacheStorage` 负数头开销 bug（`-556`）、被动 `streamResourceContent` 含 `-32602` 自动降级 `getResponseBody`，并在写入 3000-hop 环形缓冲、CAS 文件与 Node v24 原生 Zstd NDJSON 前同步脱敏凭证。
- **零泄漏仓库卫生**：`chrome-profile/`、`profiles/`、`captures/`、`profiles.json`、`*.ndjson*`、`*.har`、`rust/sandbox-guard/target/` 严禁提交入库。
