<p align="center">
  <img src="./context-handoff-guard/assets/icon.png" alt="Zcode模型上下文管理器" width="128" height="128" />
</p>

<h1 align="center">Zcode模型上下文管理器（Context Handoff Guard）</h1>

<p align="center">
  面向超长研发与深度分析任务的智能上下文水位治理插件（支持 ZCode & Antigravity 双端）
</p>

---

## 为什么需要它？

在 1M 上下文窗口中执行超长研发或文档分析任务时，模型本身**看不到自己的真实上下文占用**。随着对话超过 500K，不仅每轮工具调用的 Token 成本呈滚雪球式上升，还会伴随明显的上下文腐化（Context Rot）与指令遗忘。

**Zcode模型上下文管理器**通过本地生命周期 Hook 充当毫秒级“外部水位监测与质量守卫”：

- **精确水位读取（含缓存命中口径）**：按 `session_id` 渐进倒序分块解析 `~/.zcode/cli/rollout/model-io-<session_id>.jsonl` 的规范化 `inputTokens`（不重复叠加 `cacheReadTokens`），即使面对 1 GB 以上的超长会话日志也可在约 20 至 60 ms 内精确读出实时水位。
- **425K 干净边界预警**：首次跨过 425K 时仅注入 1 次预警（防重复刷屏），引导模型把当前最小原子子任务推进到可编译/测试结论明确的干净边界收口。
- **500K 路径级硬熔断**：达到 500K 红线后，硬拦截所有业务工具（`Bash`/`Read`/`Agent` 等）以及对业务文件的修改，仅放行向指定 `HANDOFF.md` 的写入（兼容 `Write` / `Edit` / `ApplyPatch`）。
- **防膨胀 + 保质量双门禁**：
  - **16 KB 体积上限门禁**：写入 `HANDOFF.md` 超过 16 KB（约 3K 至 4K tokens，不到 1M 窗口的 0.4%）将被直接拒绝，严禁粘贴大段源码或原文日志，强制使用 `文件路径#L起始-L结束` 按需索引；
  - **五段式完整度验收（Stop Hook）**：校验 `HANDOFF.md` 必须包含任务进度账本、已拍板决策与接口契约、精确断点与已排除错误假设、下一步可执行队列、按需冷启动文件索引；
  - **旧快照自动归档**：多轮换窗原地滚动覆盖 `HANDOFF.md` 前，自动将上一代快照静默备份至系统临时目录 `context_handoff_guard_state/history/`，前台恒定小体积、后台历史零丢失。
- **新会话自动无缝接棒**：`SessionStart` 自动检测工作区根目录（无工作区时为桌面）中 `Status: PENDING_RESUME` 的 `HANDOFF.md`，引导新窗口直接信任已验收成果、零返工续接，接棒后更新状态为 `RESUMED`。

---

## 快速安装（ZCode）

1. 打开 ZCode **插件市场（Plugin Marketplace） → 添加（Add） → 添加插件市场（Add Plugin Marketplace）**；
2. 粘贴本仓库地址：`https://github.com/Repeobate/zcode-context-manager`（或本地 clone 后的目录路径），点击 **添加**；
3. 在 **个人（Personal）** 中找到 **Zcode模型上下文管理器**，点击 **安装（Install）**；
4. 安装后**新建任务**即可自动生效（可在 **设置 → 插件管理** 随时启停）。

> 依赖要求：系统已安装 Node.js（零第三方库依赖；同时保留 Python 版本脚本兼容 Antigravity）。

---

## 配置参数（`context-handoff-guard/guard_config.json`）

| 参数 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `warn_limit` | `425000` | 首次预警阈值（引导干净边界收口） |
| `hard_limit` | `500000` | 硬熔断阈值（仅放行写入 `HANDOFF.md`） |
| `handoff_filename` | `"HANDOFF.md"` | 交接快照文件名 |
| `fallback_desktop_dir` | `""` | 无工作区时的默认落盘目录（留空自动解析为当前用户桌面） |
| `min_handoff_bytes` | `300` | 交接快照最小体积下限（防敷衍） |
| `max_handoff_bytes` | `16384` | 交接快照体积硬上限（16 KB，防撑爆新窗口） |
| `archive_previous_handoff` | `true` | 覆盖前是否自动归档上一代交接快照 |
| `debug_log` | `false` | 设为 `true` 时写入调试日志至临时目录 |

---

## 作者与许可

- **开发者**：严银海
- **许可证**：MIT License
