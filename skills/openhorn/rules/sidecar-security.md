# Sidecar Security Rules

Sidecar 的安全姿态是**分层防御**的。改动任何一层之前先理解全部：

1. **本地端口 + Origin 隔离**：`index.ts` 强制 loopback，WebSocket 只接受 `tauri://localhost` / `localhost:5173` / `127.0.0.1:5173`。此外允许 `Origin` 为 null 的请求（原生/非浏览器客户端不发送 Origin 头），访问仍由 handshake token 把关。并发连接上限 2（webview 一个 + 诊断工具一个），超限 429。5 分钟 idle reaper。
2. **Handshake token**：Tauri 宿主每次 spawn 注入 32 字节 OsRng 随机值，RPC 前必须 `auth.handshake`。
3. **Workspace 边界**：`workspace.ts` 拒绝 `/`、`/etc`、`/usr`、家目录、`~/.ssh` 等敏感根，并对系统/凭据敏感目录（`/etc`、`/System`、`~/.ssh`、`~/.aws`、`~/.gnupg`、`~/Library/Keychains` 等）实行**子树禁止**。`resolveWritePathInsideWorkspace`（写操作）用 realpath-of-ancestor + `O_NOFOLLOW` 防 symlink 跳出。`fs.ts` 的 `fsWriteText` **必须**用写操作专用函数。
4. **fs 工具走同一套 workspace 校验**：Read（含 Skill `readAllowRoots`）做 lexical + `assertReadPathInsideRoot` realpath 校验防 symlink 越界读；Write/Edit 走 realpath-of-ancestor + `O_NOFOLLOW`。
5. **Shell 风险白名单**：`packages/shared/src/shell-risk.ts` 默认 `confirm`，只放行确定性无网络只读命令（不含 `command` 内建执行器）。复合 shell、引号、变量展开、通配符和含路径参数一律 `confirm`。
6. **进程隔离现状（无 OS sandbox wrapper）**：`claude.ts` 已改为直连 `@anthropic-ai/sdk` Messages API 的自管循环，与 `direct.ts` 共用本地工具执行器；两者默认均为 `permissionMode = "default"`（fail-closed），通过第 5 层 `shell-risk.ts` 与用户审批把关，不在本层提供 `sandbox-exec`/`bwrap`。ACP 权限回调在 `default` 模式下亦遵循 fail-closed（仅明确只读 kind 自动放行）。Codex CLI 在 `default` 模式下使用其内置 `workspace-write` 沙箱。
7. **凭据隔离**：绝不写 `process.env.ANTHROPIC_API_KEY`。apiKey 按调用传递；子进程经 `sanitizeChildEnv` 剥离服务密钥与 handshake token。
8. **Checkpoint 归属校验**：`checkpoint.rollback` 必须命中 `ownedRunIds`。Rollback **只覆盖 Write/Edit（绝不覆盖 Read）**，不覆盖 bash。快照存储在 `~/.openhorn/snapshots/<workspaceSlug>/<runId>/`（可通过 `OPENHORN_HOME` 覆盖基础路径），不写入用户项目目录。

改 sidecar 代码后，必须执行 `pnpm --filter sidecar run compile:tauri:host` 重新编译二进制，且 `bun test` 全过不代表安全性没退化——仍需在 `tauri dev` 环境照攻击面清单实测。
