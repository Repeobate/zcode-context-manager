---
name: handoff
description: >-
  多轨道高密度无损会话交接技能：支持在同项目下并行维护多条独立任务轨道（.handoff/<任务名>.md），单线多轮 500K 换窗原地滚动更新且恒定 ≤ 16 KB，多线并行物理隔离互不覆盖，新会话精准认领零返工续接。
---

# Multi-Track High-Density Lossless Session Handoff Skill

Use this skill when checkpointing a long-running task (early manual handoff or 500K automatic cutoff) or resuming seamlessly in a fresh conversation — supporting both **single-task multi-window relays (N × 500K)** and **multiple concurrent tasks inside the same project directory**.

## Core Compression Principle: Keep State, Drop Trace, Link Artifacts
- **Hard size cap**: `<= 16 KB` per track file (roughly 3K to 4K tokens — under 0.4% of a 1M context window).
- **Never paste**: full source files, raw command logs, stack traces, or chronological narration of tool calls.
- **Always preserve**: verified completed task ledger (what is DONE and does not need re-reading), locked architectural decisions & interface contracts (and WHY), ruled-out dead ends, exact file+line breakpoint, and lazy-load pointers.
- **Rolling compaction across N windows**: when continuing the same track across Gen 1 → Gen 2 → Gen 3 → ..., overwrite the **same** `.handoff/<track>.md` file in place and collapse earlier fully verified generations into single-line milestones (`[Done · Gen 1] ... -> verified artifact path + key contract`). Previous versions are automatically backed up by the Hook to OS temp `history/`.

## Multi-Track File Routing (Zero Clobbering)
- **With active workspace**: `<workspaceRoot>\.handoff\<track-slug>.md`
  - Example: `.handoff/ptp-clock-refactor.md`, `.handoff/ge800-pinout-review.md`
- **Without active workspace**: `~/Desktop/.handoff/<track-slug>.md`
- **Naming rules**:
  - If this session **resumed from an existing track**, ALWAYS overwrite that **exact same track file** (the Hook locks your session to it).
  - If this session is a **brand-new direction**, pick a short, distinctive slug (`<topic-name>.md`) and NEVER overwrite another session's `PENDING_RESUME` track file (the Hook enforces an anti-clobber lock).

## Mode A: Writing a Rolling Track Snapshot

Write `.handoff/<track-slug>.md` using the schema below:

```markdown
# Session Handoff Snapshot
- **Status**: PENDING_RESUME
- **Track**: `<short human-readable track name, e.g. GE800-512M-Migration>`
- **Source Session**: `<first 12 chars of session ID, or manual>`
- **Handoff Generation**: `Gen 1` (increment when rolling an existing track)
- **Trigger Context**: `<used tokens / 500,000, or manual checkpoint>`
- **Timestamp**: `<YYYY-MM-DD HH:MM:SS>`
- **Workspace**: `<workspace root path or None>`

## 1. 任务进度账本（已完成 / 进行中 / 待办）
### 已完成并验收（新窗口直接信任，勿返工/勿无故重读）
- [Done · Gen 1] `<子任务名>` -> 产出品：`[file](file:///...)`；验收证据：`<具体单测/实测/编译结果>`；对外契约：`<关键函数/接口/格式一句话>`
### 当前进行中
- [In Progress] `<当前聚焦子任务>` -> 已完成到 `<精确位置>`，尚缺 `<剩余部分>`
### 后续待办
- [Todo] `<待办子任务>`

## 2. 已拍板决策、接口契约与硬约束
- **目标与验收标准（DoD）**：...
- **关键决策与因果**：选了 `<方案A>` 而非 `<方案B>`，因为 `<一句话实测/约束依据>`
- **硬约束与红线**：命名规范 / 语言版本 / 用户明确要求

## 3. 精确断点与已排除的错误假设
- **精确断点**：`[file](file:///path#L10-L30)` 处 `<具体逻辑/报错核心一句>`
- **已排除的错误假设（切勿重踩）**：已验证 `<假设X>` 不成立（实测原因：`<一句话>`）
- **未提交变更/环境状态**：...

## 4. 下一步可执行队列（按序执行）
1. `<最小可直接落手的原子动作>`
2. `<下一动作>`

## 5. 按需冷启动文件索引（最多 5 至 8 个，按需读取勿全量加载）
- `[file](file:///path#L10-L45)`：`<只在执行队列第 X 步时读取，用途一句话>`
```

## Mode B: Resuming the Right Track Without Context Bloat

1. If multiple `PENDING_RESUME` tracks exist under `.handoff/`, match the user's message to the intended track (or ask the user which track to resume if ambiguous — NEVER modify unrelated tracks).
2. Read ONLY the chosen track file completely.
3. Update its `Status: PENDING_RESUME` to `Status: RESUMED` immediately — this triggers automatic session-to-track binding in the Hook so your next 500K cutoff rolls cleanly into the same file.
4. Trust all `[Done]` ledger entries as verified ground truth; lazy-load only the specific line ranges listed in Section 5 needed for Step 1 of Section 4, then execute.
