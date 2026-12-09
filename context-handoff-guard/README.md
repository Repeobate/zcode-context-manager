# Context Handoff Guard (500K · ZCode & Antigravity 通用版)

实时监控会话精确上下文水位，在 425K 引导干净边界收口、500K 硬熔断业务工具并强制落盘高密度无损交接快照 `HANDOFF.md`（硬上限 16 KB，约 3K 至 4K tokens），在新会话启动时自动识别待续接快照实现无缝衔接。

## 支持平台

- **ZCode**：通过 `.zcode-plugin/plugin.json` + `hooks/hooks.json`（`type: "process"`）原生接入；自动按 `session_id` 从 `~/.zcode/cli/rollout/model-io-<session_id>.jsonl` 倒序分块读取精确 `inputTokens`（抗 1 GB 以上超大日志，毫秒级返回），并自动兼容 `Write` / `Edit` / `ApplyPatch` 路径与 16 KB 体积门禁。
- **Antigravity**：保留根目录 `plugin.json`、`hooks.json` 与 `rules/AGENTS.md` 兼容，脚本按 stdin 自动识别协议。

## 配置参数（`guard_config.json`）

- `warn_limit`：默认 `425000`
- `hard_limit`：默认 `500000`
- `min_handoff_bytes`：默认 `300`
- `max_handoff_bytes`：默认 `16384`（16 KB）
- `archive_previous_handoff`：默认 `true`（覆盖前自动备份旧版至 `%TEMP%\context_handoff_guard_state\history\`）
- `debug_log`：默认 `false`（设为 `true` 时写入 `%TEMP%\context_handoff_guard_state\debug.log`）
