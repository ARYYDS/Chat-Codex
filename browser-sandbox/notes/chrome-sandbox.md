# Browser Sandbox 机制笔记（Chrome 159 实测机理、Win11 Job 模型与 CDP 边界）

> **硬性不变式**：仅使用官方原版 Google Chrome 内核（Bridge-Only 仅桥接）；零 JS 指纹伪造、零 `--remote-allow-origins=*`、零 `--no-sandbox`。

## 1. 三层子母拓扑（L0 / L1 / L2）

| 层级 | 默认端口 | Profile 定位 | 职责与隔离边界 |
|---|---:|---|---|
| **L0 Master Seed** | `9225` | `Chat-Codex` 主母实例 | 人工登录与内存态 Cookie 源，禁止高频自动化压测 |
| **L1 Worker 1 / 2** | `9222` / `9223` | `Chat-Codex` 子实例 | 隔离任务载体，支持 L0 -> L1 清洗后内存 Cookie 热同步 |
| **L1 通用实验沙箱** | `9333..9399` | 根目录 `chrome-profile/` 或 `profiles/*` | 由 `ProfileManager` + Rust `sandbox-guard.exe` 托管的多 Profile 隔离实例 |
| **L2 瞬态 Tab / Context** | 复用 L1 进程 | 独立 `Target.createTarget` / `createBrowserContext(disposeOnDetach:true)` | 独立渲染进程与 BrowsingInstance，单个假死 Tab 不阻塞兄弟 Tab |

## 2. Win11 嵌套 Job Object 与 `ProcessSingleton` 陷阱（Chrome 159 实证）

- **嵌套 Job Object 完全兼容原版沙箱**：实测在父级 Job（`selfInJob=true`）下，`CreateProcessW` + `STARTUPINFOEXW` + `PROC_THREAD_ATTRIBUTE_JOB_LIST`（`KILL_ON_JOB_CLOSE` + `ACTIVE_PROCESS=128` + IOCP 软内存告警，不设 `CREATE_BREAKAWAY_FROM_JOB`、`SILENT_BREAKAWAY_OK` 或 `JobObjectBasicUIRestrictions`）可稳定运行原版 Chrome 159 及硬件 Direct3D11 WebGL，`K32GetProcessMemoryInfo` 100% 覆盖含 Crashpad 在内的全部进程，`CloseHandle(job)` 零孤儿终止仅需 `~26 ms`。
- **禁止 `ACTIVE_PROCESS` 过小**：设为 `2` 会直接触发 `0x80000003` (`STATUS_BREAKPOINT`) 崩溃，生产强制 `>= 64`（默认 `128`）。
- **兄弟锁规避 `ProcessSingleton` 静默移交**：对同一 `--user-data-dir` 二次拉起 Chrome 会以退出码 `0` 在 `~44.5 ms` 退出并静默将 URL 移交至首个实例。`sandbox-guard.exe` 在 `CreateProcessW` 前先用 Rust `std::fs::File::try_lock()` 锁定 `<profile>.sandbox.lock`（不触碰 Chrome 内部 `lockfile`），冲突即立刻返回 `PROFILE_LOCKED`。
- **优雅退场优先**：先发 CDP `Browser.close`（实测 `~98 ms` 一次清理无 `EPERM`），超时再走 `sandbox-guard stop` 关闭 Job Object，并配合 Tier 1 指数退避（`50 -> 4000 ms`）与 Tier 2 Windows Restart Manager 诊断。

## 3. Mode 1 零 `Runtime.enable` 桥接与实测边界

- **主世界零泄漏执行**：`Page.createIsolatedWorld` -> `Runtime.evaluate('document', { contextId, objectGroup })` -> `DOM.describeNode` -> `DOM.resolveNode` -> 正则 `/^(-?\d+)\.(\d+)\.(\d+)$/`（兼容负数 64 位 V8 Isolate ID）-> `Runtime.callFunctionOn` -> `finally { Runtime.releaseObjectGroup }`。保持 `Error.prepareStackTrace === false` 且 `error.name` 读取次数 `=== 1`（Chrome 159 裸页基线即为 `1`，`Runtime.enable` 才会升至 `2`）。
- **7 个被动域零泄漏**：未启用 `Runtime.enable` 时，`Network`、`Audits`、`Security`、`Log`、`PerformanceTimeline`、`Tracing`、`Fetch.continueRequest` 均保持零泄漏；但 `Fetch.fulfillRequest` 拦截顶层 HTML 会使 `nextHopProtocol` 归空 `""`，Mode 1 严禁对顶层 Document 使用 `fulfillRequest`。
- **无条件恢复暂停目标**：递归 `Target.setAutoAttach(flatten:true)` 会附着内部 `browser_ui`/`other`/组件 `service_worker`；凡 `waitingForDebugger: true` 必须在 `finally` 无条件发送 `Runtime.runIfWaitingForDebugger`。
- **混沌防护**：按 `frameId`（绝非 `targetId`）索引会话以防 prerender 切换挂死（`#43842`）；`RemoteObject` 深度封顶 `<= 8` 阻断 `Error.cause` 循环（`#3337`）；截图前检查 `Browser.getWindowForTarget` 阻断最小化窗口 180s 假死（`#3598`）；不跨 `await` 持全局互斥锁。

## 4. 网络抓包与协议已知盲区

- **多跳线字节与 SW 防负数**：永远不要累加 `dataReceived.encodedDataLength`（小 gzip 常为 `0`）；总传输字节为 `sum(redirectResponse.encodedDataLength) + loadingFinished.encodedDataLength`。`headerWireEstimate = encodedDataLength - encodedBodyLength` 必须仅在 `!fromServiceWorker && !fromDiskCache && encodedDataLength >= encodedBodyLength && encodedBodyLength > 0` 时计算（消除 SW `CacheStorage` `0 - 556 = -556` bug）。
- **SSE 与快速响应竞态**：`Network.streamResourceContent` 对 `zstd`/SSE 返回已解压明文；快速本地响应可能抛出 `-32602`（已完成加载），必须捕获并降级到 `Network.getResponseBody`。
- **Durable Messages 陷阱**：`Network.configureDurableMessages` 必须显式传入非零 `maxTotalBufferSize`（空 `{}` 会静默关闭）。
- **结构性盲区**：页面卸载阶段的 `sendBeacon`/`fetch(keepalive)` 以及 WebSocket RFC 7692 `permessage-deflate` 压缩后线字节无法由页面 CDP 观测，需使用 `forensic` 模式 `--net-log-file-format=ndjson` 或 Rust 非 MITM `CONNECT` 代理。

## 5. L0 -> L1 内存 Cookie 同步与 Mode 2 AppSec 审计

- **§2.5 Cookie 清洗（实测 `~8.64 ms`）**：剔除只读字段 `size`/`session`/`partitionKeyOpaque`；`__Host-*` 改用 `url: "https://<host>/"`（省略 `domain`、强制 `path: "/"` 与 `secure: true`）；`__Secure-*` 强制 `secure: true`；会话 Cookie 省略 `expires`；CHIPS `partitionKey` 统一为对象 `{ topLevelSite, hasCrossSiteAncestor }`；显式检查 `msg.error` 并在批拒绝时降级为逐条隔离。
- **Mode 2 AppSec 强制配对**：Chrome 159 中仅开 `Audits.enable` 会静默吞掉 `CorsIssue`，必须同时开启 `Network.enable` + `Audits.enable` + `Security.enable` + `Log.enable`；Trusted Types 违例归属于 `ContentSecurityPolicyIssue`（`kTrustedTypesSinkViolation`）。
