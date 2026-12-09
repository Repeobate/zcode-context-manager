#!/usr/bin/env python3
"""
Context Handoff Guard (V2.1 · Dual-Host: ZCode + Antigravity).

Automatically detects the host hook protocol from stdin payload:
  1. ZCode / Claude Code (snake_case: hook_event_name, session_id, tool_name, tool_input, cwd)
     - Reads exact context tokens from ZCode rollout logs (`~/.zcode/cli/rollout/model-io-<session_id>.jsonl`)
       using progressive tail-seek chunks (handles 1 GB+ rollout files in milliseconds without double-counting
       cacheReadTokens), falling back to transcript_path if present.
     - Emits strict ZCode-compliant JSON (empty stdout + exit 0 when passing, hookSpecificOutput for
       SessionStart / UserPromptSubmit / PreToolUse, and {"decision":"block","reason":...} for Stop).
     - Enforces path-whitelisted Write / Edit / ApplyPatch + 16 KB size gate + 5-section Stop quality gate.
     - Automatically archives previous HANDOFF.md before overwrite.

  2. Antigravity (camelCase: hookEventName, conversationId, toolCall, transcriptPath, workspacePaths)
     - Preserves full native compatibility for SessionStart / PreInvocation / PreToolUse / Stop.

Design principle: Fail-Open. Unexpected I/O or JSON errors never break normal sessions.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import sys
import tempfile
import time
from typing import Any, Dict, List, Optional, Tuple

PLUGIN_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CONFIG_PATH = os.path.join(PLUGIN_DIR, "guard_config.json")
STATE_DIR = os.path.join(tempfile.gettempdir(), "context_handoff_guard_state")
ARCHIVE_DIR = os.path.join(STATE_DIR, "history")
DEBUG_LOG_PATH = os.path.join(STATE_DIR, "debug.log")

WRITE_TOOLS = {
    "write_file",
    "edit_file",
    "write_to_file",
    "replace_file_content",
    "multi_replace_file_content",
    "Write",
    "Edit",
    "ApplyPatch",
}

TERMINAL_SKIP_REASONS = {
    "USER_CANCELED",
    "ERROR",
    "MAX_INVOCATIONS",
    "MAX_FORCED_INVOCATIONS",
    "MAX_TOKEN_BUDGET_EXCEEDED",
    "TERMINAL_CUSTOM_HOOK",
}

PENDING_STATUS_RE = re.compile(
    r"Status\*{0,2}\s*[:：]\s*\*{0,2}\s*PENDING_RESUME\b", re.IGNORECASE
)
ZCODE_INPUT_TOKENS_RE = re.compile(r'"inputTokens"\s*:\s*(\d+)')
USAGE_OBJ_RE = re.compile(r'"usage"\s*:\s*(\{[^{}]{1,600}\})')
APPLY_PATCH_FILE_RE = re.compile(
    r"^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+?)\s*$", re.MULTILINE
)

REQUIRED_SECTION_GROUPS: List[Tuple[str, List[str]]] = [
    ("已完成任务账本", ["已完成", "任务账本", "completed", "done"]),
    ("决策与契约/硬约束", ["决策", "契约", "硬约束", "约束", "decision", "constraint", "invariant"]),
    ("精确断点/已排除误区", ["断点", "已排除", "误区", "breakpoint", "ruled-out", "ruled out"]),
    ("下一步可执行队列", ["下一步", "待办", "队列", "next"]),
    ("按需文件索引", ["索引", "必读", "指针", "index", "pointer"]),
]


def load_config() -> Dict[str, Any]:
    cfg: Dict[str, Any] = {
        "warn_limit": 425_000,
        "hard_limit": 500_000,
        "handoff_filename": "HANDOFF.md",
        "fallback_desktop_dir": os.path.join(os.path.expanduser("~"), "Desktop"),
        "min_handoff_bytes": 300,
        "max_handoff_bytes": 16_384,
        "archive_previous_handoff": True,
        "debug_log": False,
    }
    try:
        if os.path.exists(CONFIG_PATH):
            with open(CONFIG_PATH, "r", encoding="utf-8") as f:
                user_cfg = json.load(f)
            if isinstance(user_cfg, dict):
                cfg.update(user_cfg)
    except Exception:
        pass

    for env_key, cfg_key in (
        ("CTX_WARN_LIMIT", "warn_limit"),
        ("CTX_HARD_LIMIT", "hard_limit"),
        ("CTX_MAX_HANDOFF_BYTES", "max_handoff_bytes"),
    ):
        if os.environ.get(env_key):
            try:
                cfg[cfg_key] = int(os.environ[env_key])
            except ValueError:
                pass
    if os.environ.get("CTX_GUARD_DEBUG", "").lower() in ("1", "true", "yes"):
        cfg["debug_log"] = True

    return cfg


def debug_log(cfg: Dict[str, Any], message: str) -> None:
    if not cfg.get("debug_log"):
        return
    try:
        os.makedirs(STATE_DIR, exist_ok=True)
        ts = time.strftime("%Y-%m-%d %H:%M:%S")
        with open(DEBUG_LOG_PATH, "a", encoding="utf-8") as f:
            f.write(f"[{ts}] {message}\n")
    except Exception:
        pass


def detect_protocol(payload: Dict[str, Any]) -> str:
    # 1. Explicit ZCode / Claude Code runtime environment markers win immediately
    if any(
        os.environ.get(k)
        for k in ("ZCODE_PLUGIN_ROOT", "ZCODE_PROJECT_DIR", "CLAUDE_PLUGIN_ROOT", "CLAUDE_SESSION_ID")
    ):
        return "zcode"
    # 2. ZCode / Claude Code snake_case payload markers
    if any(k in payload for k in ("hook_event_name", "session_id", "tool_name", "tool_input", "transcript_path")):
        return "zcode"
    # 3. Antigravity-exclusive camelCase payload markers (never rely on hookEventName alone)
    if any(k in payload for k in ("conversationId", "workspacePaths", "artifactDirectoryPath", "toolCall", "transcriptPath")):
        return "antigravity"
    return "zcode"


def get_state_path(conv_id: str) -> str:
    safe_id = re.sub(r"[^A-Za-z0-9_.-]", "_", conv_id or "default")
    return os.path.join(STATE_DIR, f"{safe_id}.json")


def load_state(conv_id: str) -> Dict[str, Any]:
    path = get_state_path(conv_id)
    default_state: Dict[str, Any] = {
        "warned": False,
        "hard_triggered": False,
        "hard_triggered_at": 0.0,
        "handoff_allowed_write": False,
        "handoff_archived": False,
        "stop_nudged": False,
    }
    try:
        if os.path.exists(path):
            with open(path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict):
                default_state.update(data)
    except Exception:
        pass
    return default_state


def save_state(conv_id: str, state: Dict[str, Any]) -> None:
    try:
        os.makedirs(STATE_DIR, exist_ok=True)
        path = get_state_path(conv_id)
        tmp_path = f"{path}.{os.getpid()}.tmp"
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(state, f, ensure_ascii=False, indent=2)
        os.replace(tmp_path, path)
    except Exception:
        pass


def _extract_tokens_from_usage_dict(usage: Dict[str, Any]) -> int:
    # ZCode normalized response.usage: inputTokens ALREADY includes cacheReadTokens
    if usage.get("inputTokens") is not None:
        val = int(usage.get("inputTokens") or 0)
        if val > 0:
            return val

    # Anthropic / Claude / OpenAI raw usage
    inp = int(usage.get("input_tokens") or usage.get("prompt_tokens") or 0)
    cache_read = int(
        usage.get("cache_read_input_tokens")
        if usage.get("cache_read_input_tokens") is not None
        else (usage.get("cache_read_tokens") or 0)
    )
    cache_create = int(
        usage.get("cache_creation_input_tokens")
        if usage.get("cache_creation_input_tokens") is not None
        else (usage.get("cache_creation_tokens") or 0)
    )
    total = inp + cache_read + cache_create
    return total if total > 0 else 0


def _extract_tokens_from_record(obj: Dict[str, Any]) -> int:
    # 1. Antigravity top-level fields on PLANNER_RESPONSE
    if any(
        k in obj
        for k in (
            "input_tokens",
            "cache_read_tokens",
            "cache_creation_tokens",
            "cache_read_input_tokens",
            "cache_creation_input_tokens",
        )
    ):
        total = _extract_tokens_from_usage_dict(obj)
        if total > 0:
            return total

    # 2. ZCode model_io rollout record: response.usage
    resp = obj.get("response")
    if isinstance(resp, dict) and isinstance(resp.get("usage"), dict):
        total = _extract_tokens_from_usage_dict(resp["usage"])
        if total > 0:
            return total

    # 3. Claude Code / generic usage object (top-level usage or message.usage)
    usage = obj.get("usage") or (obj.get("message") or {}).get("usage")
    if isinstance(usage, dict):
        total = _extract_tokens_from_usage_dict(usage)
        if total > 0:
            return total

    return 0


def _scan_lines_for_latest_tokens(lines: List[str]) -> int:
    for line in reversed(lines):
        s = line.strip()
        if not s or ("token" not in s.lower() and "usage" not in s.lower()):
            continue
        try:
            obj = json.loads(s)
        except Exception:
            continue
        if isinstance(obj, dict):
            total = _extract_tokens_from_record(obj)
            if total > 0:
                return total
    return 0


def _scan_chunk_for_zcode_tokens(chunk: str) -> int:
    # Fast path 1: ZCode normalized inputTokens (already includes cacheReadTokens)
    matches = ZCODE_INPUT_TOKENS_RE.findall(chunk)
    for raw_num in reversed(matches):
        val = int(raw_num)
        if val > 0:
            return val

    # Fast path 2: raw usage JSON object inside chunk
    for raw_obj in reversed(USAGE_OBJ_RE.findall(chunk)):
        try:
            usage = json.loads(raw_obj)
        except Exception:
            continue
        if isinstance(usage, dict):
            val = _extract_tokens_from_usage_dict(usage)
            if val > 0:
                return val
    return 0


def get_tokens_from_large_rollout(rollout_path: str) -> int:
    """Progressive tail-seek extraction safe for 1 GB+ ZCode model-io rollout logs."""
    if not rollout_path or not os.path.exists(rollout_path):
        return 0
    try:
        file_size = os.path.getsize(rollout_path)
        if file_size == 0:
            return 0
        # Progressive windows: 256 KB -> 2 MB -> 8 MB -> 24 MB
        for window in (262_144, 2_097_152, 8_388_608, 25_165_824):
            read_size = min(file_size, window)
            with open(rollout_path, "rb") as f:
                f.seek(file_size - read_size)
                chunk = f.read(read_size).decode("utf-8", errors="ignore")
            val = _scan_chunk_for_zcode_tokens(chunk)
            if val > 0:
                return val
            if read_size >= file_size:
                break
        return 0
    except OSError:
        return 0


def get_latest_context_tokens(transcript_path: str) -> int:
    if not transcript_path or not os.path.exists(transcript_path):
        return 0
    try:
        file_size = os.path.getsize(transcript_path)
        if file_size > 4 * 1024 * 1024:
            # Large file (e.g. ZCode rollout passed directly): use progressive tail-seek
            val = get_tokens_from_large_rollout(transcript_path)
            if val > 0:
                return val
            return 0

        with open(transcript_path, "r", encoding="utf-8", errors="ignore") as f:
            lines = f.read().splitlines()
        return _scan_lines_for_latest_tokens(lines)
    except OSError:
        return 0


def find_zcode_rollout_path(session_id: str) -> str:
    if not session_id:
        return ""
    rollout_dir = os.path.join(os.path.expanduser("~"), ".zcode", "cli", "rollout")
    if not os.path.isdir(rollout_dir):
        return ""
    candidates = [
        os.path.join(rollout_dir, f"model-io-{session_id}.jsonl"),
    ]
    if not session_id.startswith("sess_"):
        candidates.append(os.path.join(rollout_dir, f"model-io-sess_{session_id}.jsonl"))
    for path in candidates:
        if os.path.isfile(path):
            return path
    return ""


def get_zcode_context_tokens(payload: Dict[str, Any], cfg: Dict[str, Any]) -> int:
    # 1. Explicit transcript_path (if present and readable)
    transcript_path = str(payload.get("transcript_path") or "")
    used_transcript = get_latest_context_tokens(transcript_path) if transcript_path else 0

    # 2. ZCode rollout file keyed by session_id (survives even if transcript_path is absent)
    session_id = str(
        payload.get("session_id")
        or os.environ.get("CLAUDE_SESSION_ID")
        or os.environ.get("ZCODE_SESSION_ID")
        or ""
    )
    rollout_path = find_zcode_rollout_path(session_id)
    used_rollout = get_tokens_from_large_rollout(rollout_path) if rollout_path else 0

    debug_log(
        cfg,
        f"ZCode tokens: rollout={used_rollout} ({os.path.basename(rollout_path) if rollout_path else 'none'}), transcript={used_transcript}",
    )
    return max(used_rollout, used_transcript)


def normalize_path(path: str, base_dir: str = "") -> str:
    if not path:
        return ""
    expanded = os.path.expanduser(path)
    if not os.path.isabs(expanded) and base_dir:
        expanded = os.path.join(base_dir, expanded)
    return os.path.normcase(os.path.normpath(os.path.abspath(expanded)))


def _is_generic_non_project_dir(path: str) -> bool:
    norm = normalize_path(path)
    home = normalize_path(os.path.expanduser("~"))
    temp = normalize_path(tempfile.gettempdir())
    plugin = normalize_path(PLUGIN_DIR)
    return norm in (home, temp, plugin)


def resolve_handoff_targets(
    payload: Dict[str, Any], cfg: Dict[str, Any], protocol: str
) -> List[str]:
    filename = str(cfg.get("handoff_filename") or "HANDOFF.md")

    if protocol == "antigravity":
        workspace_paths = payload.get("workspacePaths") or []
        valid_workspaces = [
            p for p in workspace_paths if isinstance(p, str) and p.strip() and os.path.isdir(p)
        ]
        if valid_workspaces:
            return [os.path.join(ws, filename) for ws in valid_workspaces]
    else:
        for candidate in (
            payload.get("cwd"),
            os.environ.get("ZCODE_PROJECT_DIR"),
            os.environ.get("CLAUDE_PROJECT_DIR"),
        ):
            if (
                isinstance(candidate, str)
                and candidate.strip()
                and os.path.isdir(candidate)
                and not _is_generic_non_project_dir(candidate)
            ):
                return [os.path.join(candidate, filename)]

    fallback_dir = str(
        cfg.get("fallback_desktop_dir")
        or os.path.join(os.path.expanduser("~"), "Desktop")
    )
    return [os.path.join(fallback_dir, filename)]


def extract_tool_target_paths(tool_name: str, tool_args: Any) -> List[str]:
    if not isinstance(tool_args, dict):
        return []
    if tool_name == "ApplyPatch":
        patch_text = ""
        for key in ("input", "patch", "diff", "content"):
            val = tool_args.get(key)
            if isinstance(val, str) and val.strip():
                patch_text = val
                break
        if patch_text:
            return [m.strip() for m in APPLY_PATCH_FILE_RE.findall(patch_text) if m.strip()]
        return []

    for key in ("Path", "TargetFile", "file_path", "path", "target_file"):
        val = tool_args.get(key)
        if isinstance(val, str) and val.strip():
            return [val.strip()]
    return []


def extract_tool_content_bytes(tool_name: str, tool_args: Any) -> Optional[int]:
    if not isinstance(tool_args, dict):
        return None
    if tool_name == "ApplyPatch":
        for key in ("input", "patch", "diff", "content"):
            val = tool_args.get(key)
            if isinstance(val, str):
                return len(val.encode("utf-8"))
        return None

    for key in ("Content", "CodeContent", "content", "new_string", "Replacement"):
        val = tool_args.get(key)
        if isinstance(val, str):
            return len(val.encode("utf-8"))
    return None


def is_allowed_handoff_write(
    tool_name: str,
    tool_args: Any,
    allowed_targets: List[str],
    base_dir: str,
) -> Optional[str]:
    if tool_name not in WRITE_TOOLS:
        return None
    raw_targets = extract_tool_target_paths(tool_name, tool_args)
    if not raw_targets:
        return None
    norm_allowed = {normalize_path(t): t for t in allowed_targets}
    matched: Optional[str] = None
    for raw_t in raw_targets:
        norm_t = normalize_path(raw_t, base_dir)
        if norm_t not in norm_allowed:
            return None
        matched = norm_allowed[norm_t]
    return matched


def archive_existing_handoff(target_path: str, conv_id: str, cfg: Dict[str, Any]) -> Optional[str]:
    if not cfg.get("archive_previous_handoff", True):
        return None
    if not os.path.exists(target_path):
        return None
    try:
        os.makedirs(ARCHIVE_DIR, exist_ok=True)
        ts = time.strftime("%Y%m%d_%H%M%S")
        short_id = re.sub(r"[^A-Za-z0-9_-]", "", (conv_id or "prev")[:12]) or "prev"
        dst = os.path.join(ARCHIVE_DIR, f"HANDOFF_{ts}_{short_id}.md")
        shutil.copy2(target_path, dst)
        debug_log(cfg, f"Archived previous handoff to {dst}")
        return dst
    except Exception as exc:
        debug_log(cfg, f"Archive failed (ignored): {exc!r}")
        return None


def read_text(path: str, max_bytes: int = 32768) -> str:
    try:
        with open(path, "r", encoding="utf-8", errors="ignore") as f:
            return f.read(max_bytes)
    except OSError:
        return ""


def has_pending_handoff(path: str) -> Optional[str]:
    if not os.path.exists(path):
        return None
    head = read_text(path, 4096)
    if PENDING_STATUS_RE.search(head):
        meta_lines = [ln.strip() for ln in head.splitlines() if ln.strip()][:8]
        return "\n".join(meta_lines)
    return None


def validate_handoff_quality(
    allowed_targets: List[str],
    conv_id: str,
    state: Dict[str, Any],
    cfg: Dict[str, Any],
) -> Tuple[bool, str]:
    conv_short = (conv_id or "")[:12]
    conv_short8 = (conv_id or "")[:8]
    hard_ts = float(state.get("hard_triggered_at") or 0.0)
    allowed_write = bool(state.get("handoff_allowed_write"))
    min_bytes = int(cfg.get("min_handoff_bytes") or 300)
    max_bytes = int(cfg.get("max_handoff_bytes") or 16_384)

    matched_target: Optional[str] = None
    for target in allowed_targets:
        if not os.path.exists(target):
            continue
        head = read_text(target, 8192)
        if PENDING_STATUS_RE.search(head) and (
            (conv_short and conv_short in head) or (conv_short8 and conv_short8 in head)
        ):
            matched_target = target
            break
        try:
            mtime = os.path.getmtime(target)
            if allowed_write and hard_ts > 0 and mtime >= hard_ts - 2.0:
                matched_target = target
                break
        except OSError:
            pass

    if not matched_target:
        return False, "尚未检测到本轮写入的 HANDOFF.md（或缺少 Status: PENDING_RESUME 与 Source Session 标记）。"

    try:
        size_bytes = os.path.getsize(matched_target)
    except OSError:
        return False, "无法读取已写入的 HANDOFF.md 大小。"

    if size_bytes > max_bytes:
        return (
            False,
            f"HANDOFF.md 体积超标（当前 {size_bytes:,} 字节，上限 {max_bytes:,} 字节 / 约 {max_bytes // 1024} KB）。"
            "严禁粘贴完整代码或原文日志，请改用高密度状态压缩 + 文件行号索引重写，避免撑爆下一个窗口的上下文。",
        )

    if size_bytes < min_bytes:
        return (
            False,
            f"HANDOFF.md 内容过短（仅 {size_bytes} 字节），不足以支持新窗口无损衔接。"
            "请按规范补全已完成任务账本、已拍板决策与硬约束、精确断点与已排除误区、下一步队列及按需文件索引。",
        )

    content = read_text(matched_target, max_bytes + 1024)
    lower = content.lower()
    missing: List[str] = []
    for label, keywords in REQUIRED_SECTION_GROUPS:
        if not any(kw in lower for kw in keywords):
            missing.append(label)

    if missing:
        return (
            False,
            f"HANDOFF.md 缺少关键章节（{', '.join(missing)}），请补全后再结束，确保新窗口不会丢精度或重复返工。",
        )

    return True, "ok"


def emit(obj: Optional[Dict[str, Any]]) -> None:
    if obj is None:
        return
    sys.stdout.write(json.dumps(obj, ensure_ascii=False))
    sys.stdout.flush()


def build_warn_message(used: int, hard_limit: int, primary_handoff: str) -> str:
    remaining = max(hard_limit - used, 0)
    return (
        f"[CONTEXT GUARD - WARNING] 当前会话上下文已使用 {used:,} / {hard_limit:,} tokens（距离硬熔断线还剩约 {remaining:,} tokens）。\n"
        "为保证换窗后质量不降级，请优先把当前正在做的最小原子子任务推进到“干净验收边界”（代码可编译/测试结果明确/文件已落盘），"
        f"不要开启新的大模块或批量读取；到达干净边界即可主动落盘高密度交接快照到 {primary_handoff} 并建议用户换新窗口。"
    )


def build_hard_message(
    used: int, hard_limit: int, max_kb: int, primary_handoff: str, conv_short: str, write_hint: str
) -> str:
    return (
        f"[CONTEXT GUARD - HARD LIMIT] 当前上下文已达 {used:,} / {hard_limit:,} tokens（已触达硬熔断红线）。\n"
        "所有业务工具与非交接文件写入已被熔断。请立即执行：\n"
        "1. 停止推进业务步骤，严禁修改任何业务代码或普通文档；\n"
        f"2. 立即调用 {write_hint} 将【高密度无损交接快照】覆盖写入：{primary_handoff}\n"
        f"   • 体积硬上限：不超过 {max_kb} KB（约 3K 至 4K tokens），严禁粘贴完整代码段或原文日志，一律用 `文件路径#L起始-L结束` 替代；\n"
        f"   • 顶部元信息必须含 `Status: PENDING_RESUME` 与 `Source Session: {conv_short}`；\n"
        "   • 必须包含 5 个核心块：① 已完成任务账本（产出品路径 + 验收证据，多轮换窗时将更早的闭合阶段折叠成单行里程碑） ② 已拍板决策、接口契约与硬约束 ③ 精确断点与已排除的错误假设 ④ 下一步可执行队列 ⑤ 按需冷启动文件索引（最多 5 至 8 个文件）；\n"
        "3. 写入完成后立刻停止调用工具，向用户汇报交接文件位置并提示新建会话无缝继续。"
    )


def build_handoff_detected_message(target: str, meta: str) -> str:
    return (
        f"[CONTEXT HANDOFF DETECTED] 检测到一份待续接的高密度交接快照：{target}\n"
        f"快照摘要：\n{meta}\n\n"
        "接棒原则：\n"
        "1. 若用户本轮意在继续上一会话的长任务，请先读取该文件恢复任务账本、决策契约与精确断点；\n"
        "2. 已在账本中标注“已完成并验收”的模块直接信任结果，禁止无故重读或推翻已拍板决策；仅按“按需文件索引”读取当前断点必需的片段；\n"
        "3. 确认接棒后将顶部 `Status: PENDING_RESUME` 更新为 `Status: RESUMED`，再从“下一步可执行队列”第 1 项无缝推进；\n"
        "4. 若用户明确开启了全新的无关任务，请正常响应，不要强行覆盖。"
    )


# =============================================================================
# ZCode / Claude Code Protocol Handlers (Strict JSON Schema)
# =============================================================================

def zcode_session_start(payload: Dict[str, Any], cfg: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    targets = resolve_handoff_targets(payload, cfg, "zcode")
    primary_handoff = targets[0]
    warn_k = int(cfg["warn_limit"]) // 1000
    hard_k = int(cfg["hard_limit"]) // 1000
    max_kb = max(1, int(cfg.get("max_handoff_bytes") or 16_384) // 1024)

    parts: List[str] = [
        f"[CONTEXT HANDOFF GUARD ACTIVE] 本会话已启用 {hard_k}K 上下文无损交接守卫（{warn_k}K 预警引导干净边界收口，{hard_k}K 硬熔断并强制写入高密度快照到 `{primary_handoff}`，体积上限 {max_kb} KB，严禁贴源码全文或日志原文）。如需提前换窗，可加载 `handoff` 技能。"
    ]
    for target in targets:
        meta = has_pending_handoff(target)
        if meta:
            debug_log(cfg, f"ZCode SessionStart detected pending handoff: {target}")
            parts.append(build_handoff_detected_message(target, meta))
            break

    return {
        "hookSpecificOutput": {
            "hookEventName": "SessionStart",
            "additionalContext": "\n\n".join(parts),
        }
    }


def zcode_user_prompt_submit(
    payload: Dict[str, Any], cfg: Dict[str, Any], used: int
) -> Optional[Dict[str, Any]]:
    warn_limit = int(cfg["warn_limit"])
    hard_limit = int(cfg["hard_limit"])
    max_kb = max(1, int(cfg.get("max_handoff_bytes") or 16_384) // 1024)
    conv_id = str(payload.get("session_id") or os.environ.get("CLAUDE_SESSION_ID") or "")
    conv_short = conv_id[:12] if conv_id else "unknown"
    primary_handoff = resolve_handoff_targets(payload, cfg, "zcode")[0]
    state = load_state(conv_id)

    if used >= hard_limit:
        if not state.get("hard_triggered"):
            state["hard_triggered"] = True
            state["hard_triggered_at"] = time.time()
            state["warned"] = True
            save_state(conv_id, state)
        return {
            "hookSpecificOutput": {
                "hookEventName": "UserPromptSubmit",
                "additionalContext": build_hard_message(
                    used, hard_limit, max_kb, primary_handoff, conv_short, "Write"
                ),
            }
        }

    if used >= warn_limit and not state.get("warned"):
        state["warned"] = True
        save_state(conv_id, state)
        return {
            "hookSpecificOutput": {
                "hookEventName": "UserPromptSubmit",
                "additionalContext": build_warn_message(used, hard_limit, primary_handoff),
            }
        }

    return None


def zcode_pre_tool_use(
    payload: Dict[str, Any], cfg: Dict[str, Any], used: int
) -> Optional[Dict[str, Any]]:
    warn_limit = int(cfg["warn_limit"])
    hard_limit = int(cfg["hard_limit"])
    max_bytes = int(cfg.get("max_handoff_bytes") or 16_384)
    conv_id = str(payload.get("session_id") or os.environ.get("CLAUDE_SESSION_ID") or "")
    conv_short = conv_id[:12] if conv_id else "unknown"
    state = load_state(conv_id)
    allowed_targets = resolve_handoff_targets(payload, cfg, "zcode")
    primary_handoff = allowed_targets[0]

    # 1. Hard limit reached
    if used >= hard_limit:
        if not state.get("hard_triggered"):
            state["hard_triggered"] = True
            state["hard_triggered_at"] = time.time()
            state["warned"] = True

        tool_name = str(payload.get("tool_name") or "")
        tool_args = payload.get("tool_input") or {}
        base_dir = str(
            payload.get("cwd")
            or os.environ.get("ZCODE_PROJECT_DIR")
            or os.environ.get("CLAUDE_PROJECT_DIR")
            or ""
        )

        matched_target = is_allowed_handoff_write(tool_name, tool_args, allowed_targets, base_dir)
        if matched_target:
            content_bytes = extract_tool_content_bytes(tool_name, tool_args)
            limit_for_tool = max_bytes + (4096 if tool_name == "ApplyPatch" else 0)
            if content_bytes is not None and content_bytes > limit_for_tool:
                save_state(conv_id, state)
                debug_log(cfg, f"ZCode PreToolUse DENIED bloated handoff: {content_bytes} > {limit_for_tool}")
                return {
                    "hookSpecificOutput": {
                        "hookEventName": "PreToolUse",
                        "permissionDecision": "deny",
                        "permissionDecisionReason": (
                            f"HANDOFF SIZE LIMIT EXCEEDED: 待写入内容为 {content_bytes:,} 字节，超出上限 {max_bytes:,} 字节（约 {max_bytes // 1024} KB）。"
                            "为防止新会话刚打开就被旧记忆占满上下文，严禁在 HANDOFF.md 中粘贴完整代码或原文日志。"
                            "请改用高密度状态压缩 + `文件路径#L起始-L结束` 索引后重新写入。"
                        ),
                    }
                }

            if not state.get("handoff_archived") and os.path.exists(matched_target):
                archive_existing_handoff(matched_target, conv_id, cfg)
                state["handoff_archived"] = True

            state["handoff_allowed_write"] = True
            save_state(conv_id, state)
            debug_log(cfg, f"ZCode PreToolUse ALLOWED handoff write: {tool_name} -> {matched_target}")
            return {
                "hookSpecificOutput": {
                    "hookEventName": "PreToolUse",
                    "permissionDecision": "allow",
                    "additionalContext": (
                        f"[CONTEXT GUARD] 放行写入交接文件 `{matched_target}`（当前水位 {used:,} / {hard_limit:,} tokens）。"
                        "写完后请立刻停止调用任何工具，直接提示用户新开会话继续。"
                    ),
                }
            }

        save_state(conv_id, state)
        debug_log(cfg, f"ZCode PreToolUse DENIED over limit ({used}/{hard_limit}): {tool_name}")
        return {
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "deny",
                "permissionDecisionReason": (
                    f"CONTEXT LIMIT REACHED: {used:,} / {hard_limit:,} tokens. "
                    f"工具 `{tool_name}` 已被熔断（超限后仅允许写入紧凑版交接文件 `{primary_handoff}`，上限 {max_bytes // 1024} KB）。"
                    f"严禁重试业务工具或修改其他文件，请立刻调用 Write 将高密度无损进度快照写入 `{primary_handoff}`"
                    f"（顶部含 `Status: PENDING_RESUME` 与 `Source Session: {conv_short}`，并包含 5 个核心章节），"
                    "随后直接回复用户新建会话继续并结束本轮回复。"
                ),
            }
        }

    # 2. Warn limit reached (one-time injection on first crossing)
    if used >= warn_limit and not state.get("warned"):
        state["warned"] = True
        save_state(conv_id, state)
        debug_log(cfg, f"ZCode PreToolUse WARN triggered: {used}/{hard_limit}")
        return {
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "allow",
                "additionalContext": build_warn_message(used, hard_limit, primary_handoff),
            }
        }

    # 3. Safe zone -> empty stdout + exit 0 (strict schema safe)
    return None


def zcode_stop(
    payload: Dict[str, Any], cfg: Dict[str, Any], used: int
) -> Optional[Dict[str, Any]]:
    hard_limit = int(cfg["hard_limit"])
    if used < hard_limit:
        return None

    conv_id = str(payload.get("session_id") or os.environ.get("CLAUDE_SESSION_ID") or "")
    conv_short = conv_id[:12] if conv_id else "unknown"
    state = load_state(conv_id)

    if payload.get("stop_hook_active") or state.get("stop_nudged"):
        debug_log(cfg, "ZCode Stop: already nudged once, allowing stop")
        return None

    allowed_targets = resolve_handoff_targets(payload, cfg, "zcode")
    ok, reason_detail = validate_handoff_quality(allowed_targets, conv_id, state, cfg)
    if ok:
        debug_log(cfg, "ZCode Stop: handoff quality & size passed, allowing stop")
        return None

    state["stop_nudged"] = True
    save_state(conv_id, state)
    primary_handoff = allowed_targets[0]
    debug_log(cfg, f"ZCode Stop: blocking once for handoff fix: {reason_detail}")
    return {
        "decision": "block",
        "reason": (
            f"[CONTEXT GUARD STOP CHECK] 当前上下文已达 {used:,} / {hard_limit:,} tokens，交接验收未通过：{reason_detail}\n"
            f"请立即调用 Write 将符合标准的高密度交接快照写入 `{primary_handoff}`"
            f"（含 `Status: PENDING_RESUME`、`Source Session: {conv_short}` 与全部 5 个核心章节，体积不超过 {int(cfg.get('max_handoff_bytes') or 16384) // 1024} KB），"
            "写完后再直接回复用户结束本轮会话。"
        ),
    }


# =============================================================================
# Antigravity Native Protocol Handlers
# =============================================================================

def agy_session_start(payload: Dict[str, Any], cfg: Dict[str, Any]) -> Dict[str, Any]:
    targets = resolve_handoff_targets(payload, cfg, "antigravity")
    for target in targets:
        meta = has_pending_handoff(target)
        if meta:
            debug_log(cfg, f"Agy SessionStart detected pending handoff: {target}")
            return {
                "injectSteps": [
                    {
                        "systemMessage": {
                            "systemMessage": build_handoff_detected_message(target, meta),
                        }
                    }
                ]
            }
    return {}


def agy_pre_invocation(
    payload: Dict[str, Any], cfg: Dict[str, Any], used: int
) -> Dict[str, Any]:
    warn_limit = int(cfg["warn_limit"])
    hard_limit = int(cfg["hard_limit"])
    max_kb = max(1, int(cfg.get("max_handoff_bytes") or 16_384) // 1024)
    conv_id = str(payload.get("conversationId") or "")
    conv_short = conv_id[:8] if conv_id else "unknown"
    primary_handoff = resolve_handoff_targets(payload, cfg, "antigravity")[0]
    state = load_state(conv_id)

    if used >= hard_limit:
        if not state.get("hard_triggered"):
            state["hard_triggered"] = True
            state["hard_triggered_at"] = time.time()
            state["warned"] = True
            save_state(conv_id, state)
            return {
                "injectSteps": [
                    {
                        "systemMessage": {
                            "systemMessage": build_hard_message(
                                used, hard_limit, max_kb, primary_handoff, conv_short, "write_file"
                            ),
                        }
                    }
                ]
            }
        return {}

    if used >= warn_limit and not state.get("warned"):
        state["warned"] = True
        save_state(conv_id, state)
        return {
            "injectSteps": [
                {
                    "systemMessage": {
                        "systemMessage": build_warn_message(used, hard_limit, primary_handoff),
                    }
                }
            ]
        }

    return {}


def agy_pre_tool_use(
    payload: Dict[str, Any], cfg: Dict[str, Any], used: int
) -> Dict[str, Any]:
    hard_limit = int(cfg["hard_limit"])
    if used < hard_limit:
        return {"decision": "allow"}

    max_bytes = int(cfg.get("max_handoff_bytes") or 16_384)
    conv_id = str(payload.get("conversationId") or "")
    conv_short = conv_id[:8] if conv_id else "unknown"
    state = load_state(conv_id)
    if not state.get("hard_triggered"):
        state["hard_triggered"] = True
        state["hard_triggered_at"] = time.time()
        state["warned"] = True

    allowed_targets = resolve_handoff_targets(payload, cfg, "antigravity")
    primary_handoff = allowed_targets[0]
    tool_call = payload.get("toolCall") or {}
    tool_name = str(tool_call.get("name") or "")
    tool_args = tool_call.get("args") or {}
    base_dir = str(payload.get("cwd") or (payload.get("workspacePaths") or [""])[0] or "")

    matched_target = is_allowed_handoff_write(tool_name, tool_args, allowed_targets, base_dir)
    if matched_target:
        content_bytes = extract_tool_content_bytes(tool_name, tool_args)
        if content_bytes is not None and content_bytes > max_bytes:
            save_state(conv_id, state)
            return {
                "decision": "deny",
                "reason": (
                    f"HANDOFF SIZE LIMIT EXCEEDED: 待写入内容为 {content_bytes:,} 字节，超出上限 {max_bytes:,} 字节（约 {max_bytes // 1024} KB）。"
                    "严禁粘贴完整代码或原文日志，请改用高密度状态压缩 + `文件路径#L起始-L结束` 索引后重写。"
                ),
            }

        if not state.get("handoff_archived") and os.path.exists(matched_target):
            archive_existing_handoff(matched_target, conv_id, cfg)
            state["handoff_archived"] = True

        state["handoff_allowed_write"] = True
        save_state(conv_id, state)
        return {"decision": "allow"}

    save_state(conv_id, state)
    return {
        "decision": "deny",
        "reason": (
            f"CONTEXT LIMIT REACHED: {used:,} / {hard_limit:,} tokens. "
            f"工具 `{tool_name}` 已被熔断（超限后仅允许写入紧凑版交接文件 `{primary_handoff}`，上限 {max_bytes // 1024} KB）。"
            f"请立刻调用 write_file 将高密度无损进度快照写入 `{primary_handoff}`"
            f"（顶部包含 `Status: PENDING_RESUME` 和 `Source Session: {conv_short}`），随后结束本轮回复。"
        ),
    }


def agy_stop(payload: Dict[str, Any], cfg: Dict[str, Any], used: int) -> Dict[str, Any]:
    hard_limit = int(cfg["hard_limit"])
    if used < hard_limit:
        return {"decision": "allow"}

    term_reason = str(payload.get("terminationReason") or "")
    if term_reason in TERMINAL_SKIP_REASONS:
        return {"decision": "allow"}

    conv_id = str(payload.get("conversationId") or "")
    conv_short = conv_id[:8] if conv_id else "unknown"
    state = load_state(conv_id)

    if payload.get("continuationActive") or state.get("stop_nudged"):
        return {"decision": "allow"}

    allowed_targets = resolve_handoff_targets(payload, cfg, "antigravity")
    ok, reason_detail = validate_handoff_quality(allowed_targets, conv_id, state, cfg)
    if ok:
        return {"decision": "allow"}

    state["stop_nudged"] = True
    save_state(conv_id, state)
    primary_handoff = allowed_targets[0]
    return {
        "decision": "continue",
        "reason": (
            f"[CONTEXT GUARD STOP CHECK] 当前上下文已达 {used:,} / {hard_limit:,} tokens，交接验收未通过：{reason_detail}\n"
            f"请立即调用 write_file 将符合标准的高密度交接快照写入 `{primary_handoff}`"
            f"（含 `Status: PENDING_RESUME`、`Source Session: {conv_short}` 与全部 5 个核心章节，体积不超过 {int(cfg.get('max_handoff_bytes') or 16384) // 1024} KB），"
            "写完后再直接回复用户结束本轮会话。"
        ),
    }


def main() -> None:
    # Force UTF-8 stdio on Windows so Chinese paths/prompts never fail under GBK cp936
    try:
        if hasattr(sys.stdin, "reconfigure"):
            sys.stdin.reconfigure(encoding="utf-8", errors="replace")
        if hasattr(sys.stdout, "reconfigure"):
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

    cfg = load_config()
    raw = ""
    protocol = "zcode"
    try:
        raw = sys.stdin.read().strip()
        if not raw:
            return
        payload = json.loads(raw)
        if not isinstance(payload, dict):
            return

        protocol = detect_protocol(payload)
        if protocol == "antigravity":
            event = str(payload.get("hookEventName") or "")
            transcript_path = str(payload.get("transcriptPath") or "")
            used = get_latest_context_tokens(transcript_path) if event != "SessionStart" else 0
            debug_log(cfg, f"[AGY] Event={event} used={used}")
            if event == "SessionStart":
                emit(agy_session_start(payload, cfg))
            elif event == "PreInvocation":
                emit(agy_pre_invocation(payload, cfg, used))
            elif event == "PreToolUse":
                emit(agy_pre_tool_use(payload, cfg, used))
            elif event == "Stop":
                emit(agy_stop(payload, cfg, used))
            else:
                emit({})
        else:
            event = str(payload.get("hook_event_name") or payload.get("hookEventName") or "")
            used = get_zcode_context_tokens(payload, cfg) if event != "SessionStart" else 0
            debug_log(cfg, f"[ZCODE] Event={event} used={used}")
            if event == "SessionStart":
                emit(zcode_session_start(payload, cfg))
            elif event == "UserPromptSubmit":
                emit(zcode_user_prompt_submit(payload, cfg, used))
            elif event == "PreToolUse":
                emit(zcode_pre_tool_use(payload, cfg, used))
            elif event == "Stop":
                emit(zcode_stop(payload, cfg, used))
            # Unhandled ZCode events: emit nothing + exit 0
    except Exception as exc:
        debug_log(cfg, f"Fail-open exception ({protocol}): {exc!r}")
        if protocol == "antigravity" and "PreToolUse" in raw:
            emit({"decision": "allow"})


if __name__ == "__main__":
    main()
