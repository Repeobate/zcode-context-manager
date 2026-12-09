---
name: handoff
description: >-
  高密度无损会话交接技能：支持在 500K 自动熔断前手动生成 16 KB 上限的五段式进度快照（HANDOFF.md），或在新会话中快速恢复任务账本、接口契约与精确断点，实现低 Token 消耗、零返工的跨窗口无缝衔接。
---

# High-Density Lossless Session Handoff Skill

Use this skill when checkpointing a long-running task (early manual handoff or 500K cutoff) or resuming seamlessly in a fresh conversation without losing precision or bloating the new context window.

## Core Compression Principle: Keep State, Drop Trace, Link Artifacts
- **Hard size cap**: `<= 16 KB` (roughly 3K to 4K tokens — under 0.4% of a 1M context window).
- **Never paste**: full source files, raw command logs, stack traces, or chronological narration of tool calls.
- **Always preserve**: verified completed task ledger (what is DONE and does not need re-reading), locked architectural decisions & interface contracts (and WHY), ruled-out dead ends, exact file+line breakpoint, and lazy-load pointers.
- **Multi-window rolling compaction**: when handing off across 2, 3, or more windows, collapse earlier fully verified phases into single-line milestones (`[Done · Gen 1] ... -> verified artifact path + key contract`) so `HANDOFF.md` stays constant-size regardless of how many windows the task spans.

## Target File Location
- **With active workspace**: `<workspaceRoot>\HANDOFF.md`
- **Without active workspace**: `~/Desktop/HANDOFF.md` (user desktop `HANDOFF.md`)
*(Previous versions are automatically backed up by the Hook to `%TEMP%\context_handoff_guard_state\history\` before overwrite.)*

## Mode A: Writing a Rolling State Snapshot

Overwrite `HANDOFF.md` using the schema below:

```markdown
# Session Handoff Snapshot
- **Status**: PENDING_RESUME
- **Source Session**: `<first 8 chars of conversation ID, or manual>`
- **Handoff Generation**: `Gen 1` (increment when continuing a prior handoff)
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

## Mode B: Resuming Without Context Bloat

1. Read `HANDOFF.md` completely (it is guaranteed compact).
2. Trust all `[Done]` ledger entries as verified ground truth; do **not** bulk-read finished modules unless a new defect points back to them.
3. Update `Status: PENDING_RESUME` to `Status: RESUMED` via `edit_file`.
4. Lazy-load only the specific line ranges listed in Section 5 needed for Step 1 of Section 4, then execute.
