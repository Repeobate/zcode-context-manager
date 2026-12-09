<p align="center">
  <img src="./context-handoff-guard/assets/icon.png" alt="Zcode模型上下文管理器" width="128" height="128" />
</p>

<h1 align="center">Zcode模型上下文管理器（Context Handoff Guard）</h1>

<p align="center">
  面向超长研发与深度分析任务的智能上下文水位治理与多轨道无损交接插件（v1.3.0）
</p>

---

## 核心能力

- **毫秒级真实 Token 监测（零第三方依赖 Node.js 引擎）**：按 `session_id` 渐进倒序分块读取 `~/.zcode/cli/rollout/model-io-<session_id>.jsonl` 的规范化 `inputTokens`（不重复叠加 `cacheReadTokens`），即使面对 1 GB 以上超长会话日志也可在约 50 至 110 ms 内精确获取水位。
- **425K 干净边界预警**：首次跨过 425K 注入 1 次温和提醒，引导在可编译/测试结论明确的干净验收边界收口。
- **500K 路径级硬熔断 + 16 KB 防膨胀门禁**：达到 500K 后硬拦截业务工具与源码修改，仅放行向 `.handoff/<任务轨道>.md` 的紧凑写入（≤ 16 KB，约 3K 至 4K tokens，不到 1M 窗口的 0.4%），并由 `Stop` Hook 验收五段式交接完整度。
- **多轨道并行隔离 + 单任务无限接力（v1.3.0 新增）**：
  - **单任务连续 N 个 500K 对话**：新会话认领轨道并将状态改为 `RESUMED` 后，Hook 自动把该会话绑定到该轨道文件；下次到 500K 时原地滚动更新同一文件（旧棒次自动备份至 `%TEMP%\context_handoff_guard_state\history\`），永不膨胀、零碎片。
  - **同项目多方向长任务并行**：不同方向分别写入 `.handoff/<track-a>.md`、`.handoff/<track-b>.md`；内置跨会话防误覆盖硬锁（拒绝覆盖其他会话的 `PENDING_RESUME` 轨道）与已绑定轨道锁，彻底杜绝串台。
  - **多轨道精准接棒**：`SessionStart` 自动扫描 `.handoff/*.md`（并向后兼容旧根目录 `HANDOFF.md`），存在多条待续接轨道时输出轨道清单精准匹配。

---

## 快速安装（ZCode）

1. 打开 ZCode **插件市场（Plugin Marketplace） → 添加（Add） → 添加插件市场（Add Plugin Marketplace）**；
2. 粘贴本仓库地址：`https://github.com/Repeobate/zcode-context-manager`（或本地目录路径），点击 **添加**；
3. 在 **个人（Personal）** 中找到 **Zcode模型上下文管理器**，点击 **安装（Install）**；
4. 安装后**新建任务**即可在后台自动生效（平时正常聊天无需手动 `@` 技能；仅在未满 500K 想主动提前换窗时才需手动调用 `handoff` 技能）。

> 依赖要求：系统已安装 Node.js（零第三方库依赖；同时保留 Python 脚本兼容 Antigravity）。

---

## 配置参数（`context-handoff-guard/guard_config.json`）

| 参数 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `warn_limit` | `425000` | 首次预警阈值（引导干净边界收口） |
| `hard_limit` | `500000` | 硬熔断阈值（仅放行写入专属轨道文件） |
| `handoff_dir` | `".handoff"` | 多轨道交接目录（相对项目根目录） |
| `legacy_handoff_filename` | `"HANDOFF.md"` | 向后兼容的旧根目录交接文件名 |
| `fallback_desktop_dir` | `""` | 无工作区时的默认根目录（留空自动解析为用户桌面） |
| `min_handoff_bytes` | `300` | 交接快照最小体积下限（防敷衍） |
| `max_handoff_bytes` | `16384` | 单条轨道快照体积硬上限（16 KB，防撑爆新窗口） |
| `archive_previous_handoff` | `true` | 滚动覆盖前自动归档上一代快照至系统临时目录 |
| `debug_log` | `false` | 设为 `true` 时写入调试日志至临时目录 |

---

## 作者与许可

- **开发者**：严银海
- **许可证**：MIT License
