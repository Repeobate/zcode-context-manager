#!/usr/bin/env node
/**
 * Context Handoff Guard (V2.3 · Pure Node.js Zero-Dependency Engine for ZCode)
 *
 * Uses native Node.js (matching ZCode's own runtime and official plugin-creator scaffold)
 * so Windows Microsoft Store `WindowsApps\python.exe` stubs can never hijack hook execution.
 *
 * Events handled (strict ZCode JSON schema):
 *   - SessionStart     : Inject compact guard notice + detect PENDING_RESUME HANDOFF.md
 *   - UserPromptSubmit : Warn once at 425K (clean-boundary wrap-up); direct handoff at 500K
 *   - PreToolUse       : Safe (<425K) -> empty stdout (exit 0)
 *                        Warn (425K-499K) -> one-time allow + additionalContext
 *                        Hard (>=500K) -> allow ONLY path-whitelisted HANDOFF.md Write/Edit/ApplyPatch
 *                        within 16 KB cap (auto-archiving previous HANDOFF.md); deny everything else
 *   - Stop             : Hard (>=500K) -> verify HANDOFF.md exists, fits [300B, 16KB], and contains
 *                        all 5 required lossless sections; block at most once if incomplete
 *
 * Design principle: Fail-Open. Never crash or block normal workflows on unexpected I/O errors.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_DIR = path.dirname(__dirname);
const CONFIG_PATH = path.join(PLUGIN_DIR, "guard_config.json");
const STATE_DIR = path.join(os.tmpdir(), "context_handoff_guard_state");
const ARCHIVE_DIR = path.join(STATE_DIR, "history");
const DEBUG_LOG_PATH = path.join(STATE_DIR, "debug.log");
const HEARTBEAT_PATH = path.join(STATE_DIR, "last_run.json");

const WRITE_TOOLS = new Set([
  "Write",
  "Edit",
  "ApplyPatch",
  "write_file",
  "edit_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
]);

const PENDING_STATUS_RE = /Status\*{0,2}\s*[:：]\s*\*{0,2}\s*PENDING_RESUME\b/i;
const ZCODE_INPUT_TOKENS_RE = /"inputTokens"\s*:\s*(\d+)/g;
const USAGE_OBJ_RE = /"usage"\s*:\s*(\{[^{}]{1,600}\})/g;
const APPLY_PATCH_FILE_RE = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+?)\s*$/gm;

const REQUIRED_SECTION_GROUPS = [
  ["已完成任务账本", ["已完成", "任务账本", "completed", "done"]],
  ["决策与契约/硬约束", ["决策", "契约", "硬约束", "约束", "decision", "constraint", "invariant"]],
  ["精确断点/已排除误区", ["断点", "已排除", "误区", "breakpoint", "ruled-out", "ruled out"]],
  ["下一步可执行队列", ["下一步", "待办", "队列", "next"]],
  ["按需文件索引", ["索引", "必读", "指针", "index", "pointer"]],
];

function loadConfig() {
  const cfg = {
    warn_limit: 425000,
    hard_limit: 500000,
    handoff_filename: "HANDOFF.md",
    fallback_desktop_dir: "",
    min_handoff_bytes: 300,
    max_handoff_bytes: 16384,
    archive_previous_handoff: true,
    debug_log: false,
  };
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const userCfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
      if (userCfg && typeof userCfg === "object") {
        Object.assign(cfg, userCfg);
      }
    }
  } catch {
    // ignore malformed config
  }

  const envMap = [
    ["CTX_WARN_LIMIT", "warn_limit"],
    ["CTX_HARD_LIMIT", "hard_limit"],
    ["CTX_MAX_HANDOFF_BYTES", "max_handoff_bytes"],
  ];
  for (const [envKey, cfgKey] of envMap) {
    if (process.env[envKey]) {
      const n = Number.parseInt(process.env[envKey], 10);
      if (Number.isFinite(n) && n > 0) cfg[cfgKey] = n;
    }
  }
  if (/^(1|true|yes)$/i.test(process.env.CTX_GUARD_DEBUG || "")) {
    cfg.debug_log = true;
  }
  return cfg;
}

function ensureDir(dirPath) {
  try {
    fs.mkdirSync(dirPath, { recursive: true });
  } catch {
    // ignore
  }
}

function debugLog(cfg, msg) {
  if (!cfg.debug_log) return;
  try {
    ensureDir(STATE_DIR);
    const ts = new Date().toISOString();
    fs.appendFileSync(DEBUG_LOG_PATH, `[${ts}] ${msg}\n`, "utf8");
  } catch {
    // ignore
  }
}

function writeHeartbeat(info) {
  try {
    ensureDir(STATE_DIR);
    const tmp = `${HEARTBEAT_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ts: new Date().toISOString(), runtime: "node", ...info }, null, 2), "utf8");
    fs.renameSync(tmp, HEARTBEAT_PATH);
  } catch {
    // ignore
  }
}

function getStatePath(sessionId) {
  const safe = String(sessionId || "default").replace(/[^A-Za-z0-9_.-]/g, "_");
  return path.join(STATE_DIR, `${safe}.json`);
}

function loadState(sessionId) {
  const state = {
    warned: false,
    hard_triggered: false,
    hard_triggered_at: 0,
    handoff_allowed_write: false,
    handoff_archived: false,
    stop_nudged: false,
  };
  try {
    const p = getStatePath(sessionId);
    if (fs.existsSync(p)) {
      const data = JSON.parse(fs.readFileSync(p, "utf8"));
      if (data && typeof data === "object") Object.assign(state, data);
    }
  } catch {
    // ignore
  }
  return state;
}

function saveState(sessionId, state) {
  try {
    ensureDir(STATE_DIR);
    const p = getStatePath(sessionId);
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
    fs.renameSync(tmp, p);
  } catch {
    // ignore
  }
}

function extractTokensFromUsageObj(usage) {
  if (!usage || typeof usage !== "object") return 0;
  // ZCode normalized response.usage: inputTokens ALREADY includes cacheReadTokens
  if (usage.inputTokens != null) {
    const v = Number(usage.inputTokens) || 0;
    if (v > 0) return v;
  }
  const inp = Number(usage.input_tokens ?? usage.prompt_tokens ?? 0) || 0;
  const cacheRead = Number(usage.cache_read_input_tokens ?? usage.cache_read_tokens ?? 0) || 0;
  const cacheCreate = Number(usage.cache_creation_input_tokens ?? usage.cache_creation_tokens ?? 0) || 0;
  const total = inp + cacheRead + cacheCreate;
  return total > 0 ? total : 0;
}

function scanChunkForTokens(chunk) {
  // Fast path 1: ZCode normalized inputTokens (already includes cacheReadTokens)
  let lastInputTokens = 0;
  ZCODE_INPUT_TOKENS_RE.lastIndex = 0;
  let m;
  while ((m = ZCODE_INPUT_TOKENS_RE.exec(chunk)) !== null) {
    const v = Number.parseInt(m[1], 10);
    if (v > 0) lastInputTokens = v;
  }
  if (lastInputTokens > 0) return lastInputTokens;

  // Fast path 2: raw usage object
  let lastUsageTotal = 0;
  USAGE_OBJ_RE.lastIndex = 0;
  while ((m = USAGE_OBJ_RE.exec(chunk)) !== null) {
    try {
      const obj = JSON.parse(m[1]);
      const v = extractTokensFromUsageObj(obj);
      if (v > 0) lastUsageTotal = v;
    } catch {
      // ignore
    }
  }
  return lastUsageTotal;
}

function getTokensFromFile(filePath) {
  if (!filePath) return 0;
  let fd = null;
  try {
    const stat = fs.statSync(filePath);
    const fileSize = stat.size;
    if (!stat.isFile() || fileSize === 0) return 0;

    fd = fs.openSync(filePath, "r");
    // Progressive tail-seek windows: 256 KB -> 2 MB -> 8 MB -> 24 MB (safe for 1 GB+ rollout files)
    const windows = [262144, 2097152, 8388608, 25165824];
    for (const win of windows) {
      const readSize = Math.min(fileSize, win);
      const buf = Buffer.allocUnsafe(readSize);
      fs.readSync(fd, buf, 0, readSize, fileSize - readSize);
      const val = scanChunkForTokens(buf.toString("utf8"));
      if (val > 0) return val;
      if (readSize >= fileSize) break;
    }
    return 0;
  } catch {
    return 0;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function findZcodeRolloutPath(sessionId) {
  if (!sessionId) return "";
  const rolloutDir = path.join(os.homedir(), ".zcode", "cli", "rollout");
  if (!fs.existsSync(rolloutDir)) return "";
  const candidates = [path.join(rolloutDir, `model-io-${sessionId}.jsonl`)];
  if (!sessionId.startsWith("sess_")) {
    candidates.push(path.join(rolloutDir, `model-io-sess_${sessionId}.jsonl`));
  }
  for (const p of candidates) {
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch {
      // ignore
    }
  }
  return "";
}

function getZcodeContextTokens(payload, cfg) {
  const transcriptPath = String(payload.transcript_path || "");
  const usedTranscript = transcriptPath ? getTokensFromFile(transcriptPath) : 0;

  const sessionId = String(
    payload.session_id || process.env.CLAUDE_SESSION_ID || process.env.ZCODE_SESSION_ID || ""
  );
  const rolloutPath = findZcodeRolloutPath(sessionId);
  const usedRollout = rolloutPath ? getTokensFromFile(rolloutPath) : 0;

  debugLog(
    cfg,
    `Tokens: rollout=${usedRollout} (${rolloutPath ? path.basename(rolloutPath) : "none"}), transcript=${usedTranscript}`
  );
  return Math.max(usedRollout, usedTranscript);
}

function normalizePath(p, baseDir = "") {
  if (!p) return "";
  let expanded = p;
  if (expanded.startsWith("~/") || expanded.startsWith("~\\")) {
    expanded = path.join(os.homedir(), expanded.slice(2));
  }
  if (!path.isAbsolute(expanded) && baseDir) {
    expanded = path.join(baseDir, expanded);
  }
  const resolved = path.resolve(expanded);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isGenericNonProjectDir(dirPath) {
  const norm = normalizePath(dirPath);
  const generics = [
    normalizePath(os.homedir()),
    normalizePath(os.tmpdir()),
    normalizePath(PLUGIN_DIR),
  ];
  return generics.includes(norm);
}

function resolveHandoffTarget(payload, cfg) {
  const filename = String(cfg.handoff_filename || "HANDOFF.md");
  const candidates = [
    payload.cwd,
    process.env.ZCODE_PROJECT_DIR,
    process.env.CLAUDE_PROJECT_DIR,
  ];
  for (const cand of candidates) {
    if (typeof cand === "string" && cand.trim()) {
      try {
        if (fs.statSync(cand).isDirectory() && !isGenericNonProjectDir(cand)) {
          return path.join(cand, filename);
        }
      } catch {
        // ignore
      }
    }
  }
  const fallbackDir =
    (typeof cfg.fallback_desktop_dir === "string" && cfg.fallback_desktop_dir.trim()) ||
    path.join(os.homedir(), "Desktop");
  return path.join(fallbackDir, filename);
}

function extractToolTargetPaths(toolName, toolArgs) {
  if (!toolArgs || typeof toolArgs !== "object") return [];
  if (toolName === "ApplyPatch") {
    const patchText = toolArgs.input || toolArgs.patch || toolArgs.diff || toolArgs.content || "";
    if (typeof patchText !== "string" || !patchText.trim()) return [];
    const results = [];
    APPLY_PATCH_FILE_RE.lastIndex = 0;
    let m;
    while ((m = APPLY_PATCH_FILE_RE.exec(patchText)) !== null) {
      if (m[1] && m[1].trim()) results.push(m[1].trim());
    }
    return results;
  }
  for (const key of ["file_path", "path", "Path", "TargetFile", "target_file"]) {
    const val = toolArgs[key];
    if (typeof val === "string" && val.trim()) return [val.trim()];
  }
  return [];
}

function extractToolContentBytes(toolName, toolArgs) {
  if (!toolArgs || typeof toolArgs !== "object") return null;
  const keys =
    toolName === "ApplyPatch"
      ? ["input", "patch", "diff", "content"]
      : ["content", "Content", "CodeContent", "new_string", "Replacement"];
  for (const key of keys) {
    const val = toolArgs[key];
    if (typeof val === "string") return Buffer.byteLength(val, "utf8");
  }
  return null;
}

function isAllowedHandoffWrite(toolName, toolArgs, targetPath, baseDir) {
  if (!WRITE_TOOLS.has(toolName)) return false;
  const rawTargets = extractToolTargetPaths(toolName, toolArgs);
  if (rawTargets.length === 0) return false;
  const normExpected = normalizePath(targetPath);
  return rawTargets.every((t) => normalizePath(t, baseDir) === normExpected);
}

function archiveExistingHandoff(targetPath, sessionId, cfg) {
  if (!cfg.archive_previous_handoff) return;
  try {
    if (!fs.existsSync(targetPath)) return;
    ensureDir(ARCHIVE_DIR);
    const now = new Date();
    const stamp = now
      .toISOString()
      .replace(/[-:T]/g, "")
      .slice(0, 15);
    const shortId = String(sessionId || "prev").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 12) || "prev";
    const dst = path.join(ARCHIVE_DIR, `HANDOFF_${stamp}_${shortId}.md`);
    fs.copyFileSync(targetPath, dst);
    debugLog(cfg, `Archived previous handoff to ${dst}`);
  } catch {
    // ignore
  }
}

function readHeadText(filePath, maxBytes = 32768) {
  let fd = null;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return "";
    const len = Math.min(stat.size, maxBytes);
    const buf = Buffer.allocUnsafe(len);
    fd = fs.openSync(filePath, "r");
    fs.readSync(fd, buf, 0, len, 0);
    return buf.toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function hasPendingHandoff(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const head = readHeadText(filePath, 4096);
  if (PENDING_STATUS_RE.test(head)) {
    return head
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 8)
      .join("\n");
  }
  return null;
}

function validateHandoffQuality(targetPath, sessionId, state, cfg) {
  const short12 = String(sessionId || "").slice(0, 12);
  const short8 = String(sessionId || "").slice(0, 8);
  const minBytes = Number(cfg.min_handoff_bytes || 300);
  const maxBytes = Number(cfg.max_handoff_bytes || 16384);

  if (!fs.existsSync(targetPath)) {
    return [false, "尚未检测到本轮写入的 HANDOFF.md（或缺少 Status: PENDING_RESUME 与 Source Session 标记）。"];
  }

  let stat;
  try {
    stat = fs.statSync(targetPath);
  } catch {
    return [false, "无法读取已写入的 HANDOFF.md 大小。"];
  }

  const head = readHeadText(targetPath, 8192);
  const matchedById =
    PENDING_STATUS_RE.test(head) &&
    ((short12 && head.includes(short12)) || (short8 && head.includes(short8)));
  const matchedByTime =
    Boolean(state.handoff_allowed_write) &&
    Number(state.hard_triggered_at || 0) > 0 &&
    stat.mtimeMs >= Number(state.hard_triggered_at) - 2000;

  if (!matchedById && !matchedByTime) {
    return [false, "尚未检测到本轮写入的 HANDOFF.md（或缺少 Status: PENDING_RESUME 与 Source Session 标记）。"];
  }

  if (stat.size > maxBytes) {
    return [
      false,
      `HANDOFF.md 体积超标（当前 ${stat.size.toLocaleString()} 字节，上限 ${maxBytes.toLocaleString()} 字节 / 约 ${Math.floor(maxBytes / 1024)} KB）。严禁粘贴完整代码或原文日志，请改用高密度状态压缩 + 文件行号索引重写。`,
    ];
  }

  if (stat.size < minBytes) {
    return [
      false,
      `HANDOFF.md 内容过短（仅 ${stat.size} 字节），不足以支持新窗口无损衔接。请按规范补全 5 个核心章节。`,
    ];
  }

  const contentLower = readHeadText(targetPath, maxBytes + 1024).toLowerCase();
  const missing = [];
  for (const [label, keywords] of REQUIRED_SECTION_GROUPS) {
    if (!keywords.some((kw) => contentLower.includes(kw))) {
      missing.push(label);
    }
  }
  if (missing.length > 0) {
    return [false, `HANDOFF.md 缺少关键章节（${missing.join("、")}），请补全后再结束。`];
  }

  return [true, "ok"];
}

function buildWarnMessage(used, hardLimit, targetPath) {
  const remaining = Math.max(hardLimit - used, 0);
  return (
    `[CONTEXT GUARD - WARNING] 当前会话上下文已使用 ${used.toLocaleString()} / ${hardLimit.toLocaleString()} tokens（距离硬熔断线还剩约 ${remaining.toLocaleString()} tokens）。\n` +
    `为保证换窗后质量不降级，请优先把当前正在做的最小原子子任务推进到“干净验收边界”（代码可编译/测试结果明确/文件已落盘），不要开启新的大模块或批量读取；到达干净边界即可主动落盘高密度交接快照到 ${targetPath} 并建议用户换新窗口。`
  );
}

function buildHardMessage(used, hardLimit, maxKb, targetPath, shortId) {
  return (
    `[CONTEXT GUARD - HARD LIMIT] 当前上下文已达 ${used.toLocaleString()} / ${hardLimit.toLocaleString()} tokens（已触达硬熔断红线）。\n` +
    `所有业务工具与非交接文件写入已被熔断。请立即执行：\n` +
    `1. 停止推进业务步骤，严禁修改任何业务代码或普通文档；\n` +
    `2. 立即调用 Write 将【高密度无损交接快照】覆盖写入：${targetPath}\n` +
    `   • 体积硬上限：不超过 ${maxKb} KB（约 3K 至 4K tokens），严禁粘贴完整代码段或原文日志，一律用 \`文件路径#L起始-L结束\` 替代；\n` +
    `   • 顶部元信息必须含 \`Status: PENDING_RESUME\` 与 \`Source Session: ${shortId}\`；\n` +
    `   • 必须包含 5 个核心块：① 已完成任务账本（产出品路径 + 验收证据，多轮换窗时将更早的闭合阶段折叠成单行里程碑） ② 已拍板决策、接口契约与硬约束 ③ 精确断点与已排除的错误假设 ④ 下一步可执行队列 ⑤ 按需冷启动文件索引（最多 5 至 8 个文件）；\n` +
    `3. 写入完成后立刻停止调用工具，向用户汇报交接文件位置并提示新建会话无缝继续。`
  );
}

function emit(obj) {
  if (obj == null) return;
  process.stdout.write(JSON.stringify(obj));
}

function handleSessionStart(payload, cfg) {
  const target = resolveHandoffTarget(payload, cfg);
  const warnK = Math.floor(Number(cfg.warn_limit) / 1000);
  const hardK = Math.floor(Number(cfg.hard_limit) / 1000);
  const maxKb = Math.max(1, Math.floor(Number(cfg.max_handoff_bytes || 16384) / 1024));

  const parts = [
    `[CONTEXT HANDOFF GUARD ACTIVE] 本会话已启用 ${hardK}K 上下文无损交接守卫（${warnK}K 预警引导干净边界收口，${hardK}K 硬熔断并强制写入高密度快照到 \`${target}\`，体积上限 ${maxKb} KB，严禁贴源码全文或日志原文）。如需提前换窗，可加载 \`handoff\` 技能。`,
  ];

  const meta = hasPendingHandoff(target);
  if (meta) {
    parts.push(
      `[CONTEXT HANDOFF DETECTED] 检测到一份待续接的高密度交接快照：${target}\n快照摘要：\n${meta}\n\n` +
        `接棒原则：\n` +
        `1. 若用户本轮意在继续上一会话的长任务，请先读取该文件恢复任务账本、决策契约与精确断点；\n` +
        `2. 已在账本中标注“已完成并验收”的模块直接信任结果，禁止无故重读或推翻已拍板决策；仅按“按需文件索引”读取当前断点必需的片段；\n` +
        `3. 确认接棒后将顶部 \`Status: PENDING_RESUME\` 更新为 \`Status: RESUMED\`，再从“下一步可执行队列”第 1 项无缝推进；\n` +
        `4. 若用户明确开启了全新的无关任务，请正常响应，不要强行覆盖。`
    );
  }

  writeHeartbeat({
    event: "SessionStart",
    sessionId: payload.session_id || "",
    used: 0,
    action: meta ? "inject_handoff_detected" : "inject_guard_active",
  });

  return {
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: parts.join("\n\n"),
    },
  };
}

function handleUserPromptSubmit(payload, cfg, used) {
  const warnLimit = Number(cfg.warn_limit);
  const hardLimit = Number(cfg.hard_limit);
  const maxKb = Math.max(1, Math.floor(Number(cfg.max_handoff_bytes || 16384) / 1024));
  const sessionId = String(payload.session_id || process.env.CLAUDE_SESSION_ID || "");
  const shortId = sessionId.slice(0, 12) || "unknown";
  const target = resolveHandoffTarget(payload, cfg);
  const state = loadState(sessionId);

  if (used >= hardLimit) {
    if (!state.hard_triggered) {
      state.hard_triggered = true;
      state.hard_triggered_at = Date.now();
      state.warned = true;
      saveState(sessionId, state);
    }
    writeHeartbeat({ event: "UserPromptSubmit", sessionId, used, action: "hard_limit_notice" });
    return {
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: buildHardMessage(used, hardLimit, maxKb, target, shortId),
      },
    };
  }

  if (used >= warnLimit && !state.warned) {
    state.warned = true;
    saveState(sessionId, state);
    writeHeartbeat({ event: "UserPromptSubmit", sessionId, used, action: "warn_notice" });
    return {
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: buildWarnMessage(used, hardLimit, target),
      },
    };
  }

  writeHeartbeat({ event: "UserPromptSubmit", sessionId, used, action: "pass" });
  return null;
}

function handlePreToolUse(payload, cfg, used) {
  const warnLimit = Number(cfg.warn_limit);
  const hardLimit = Number(cfg.hard_limit);
  const maxBytes = Number(cfg.max_handoff_bytes || 16384);
  const sessionId = String(payload.session_id || process.env.CLAUDE_SESSION_ID || "");
  const shortId = sessionId.slice(0, 12) || "unknown";
  const target = resolveHandoffTarget(payload, cfg);
  const state = loadState(sessionId);
  const toolName = String(payload.tool_name || "");

  if (used >= hardLimit) {
    if (!state.hard_triggered) {
      state.hard_triggered = true;
      state.hard_triggered_at = Date.now();
      state.warned = true;
    }

    const toolArgs = payload.tool_input || {};
    const baseDir = String(payload.cwd || process.env.ZCODE_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || "");

    if (isAllowedHandoffWrite(toolName, toolArgs, target, baseDir)) {
      const contentBytes = extractToolContentBytes(toolName, toolArgs);
      const limitForTool = maxBytes + (toolName === "ApplyPatch" ? 4096 : 0);
      if (contentBytes !== null && contentBytes > limitForTool) {
        saveState(sessionId, state);
        writeHeartbeat({ event: "PreToolUse", sessionId, used, toolName, action: "deny_bloated_handoff" });
        return {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason:
              `HANDOFF SIZE LIMIT EXCEEDED: 待写入内容为 ${contentBytes.toLocaleString()} 字节，超出上限 ${maxBytes.toLocaleString()} 字节（约 ${Math.floor(maxBytes / 1024)} KB）。` +
              `为防止新会话刚打开就被旧记忆占满上下文，严禁在 HANDOFF.md 中粘贴完整代码或原文日志。请改用高密度状态压缩 + \`文件路径#L起始-L结束\` 索引后重写。`,
          },
        };
      }

      if (!state.handoff_archived && fs.existsSync(target)) {
        archiveExistingHandoff(target, sessionId, cfg);
        state.handoff_archived = true;
      }

      state.handoff_allowed_write = true;
      saveState(sessionId, state);
      writeHeartbeat({ event: "PreToolUse", sessionId, used, toolName, action: "allow_handoff_write" });
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          additionalContext: `[CONTEXT GUARD] 放行写入交接文件 \`${target}\`（当前水位 ${used.toLocaleString()} / ${hardLimit.toLocaleString()} tokens）。写完后请立刻停止调用任何工具，直接提示用户新开会话继续。`,
        },
      };
    }

    saveState(sessionId, state);
    writeHeartbeat({ event: "PreToolUse", sessionId, used, toolName, action: "deny_over_limit" });
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason:
          `CONTEXT LIMIT REACHED: ${used.toLocaleString()} / ${hardLimit.toLocaleString()} tokens. ` +
          `工具 \`${toolName}\` 已被熔断（超限后仅允许写入紧凑版交接文件 \`${target}\`，上限 ${Math.floor(maxBytes / 1024)} KB）。` +
          `严禁重试业务工具或修改其他文件，请立刻调用 Write 将高密度无损进度快照写入 \`${target}\`（顶部含 \`Status: PENDING_RESUME\` 与 \`Source Session: ${shortId}\`，并包含 5 个核心章节），随后直接回复用户新建会话继续并结束本轮回复。`,
      },
    };
  }

  if (used >= warnLimit && !state.warned) {
    state.warned = true;
    saveState(sessionId, state);
    writeHeartbeat({ event: "PreToolUse", sessionId, used, toolName, action: "warn_once" });
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        additionalContext: buildWarnMessage(used, hardLimit, target),
      },
    };
  }

  writeHeartbeat({ event: "PreToolUse", sessionId, used, toolName, action: "pass" });
  return null;
}

function handleStop(payload, cfg, used) {
  const hardLimit = Number(cfg.hard_limit);
  const sessionId = String(payload.session_id || process.env.CLAUDE_SESSION_ID || "");

  if (used < hardLimit) {
    writeHeartbeat({ event: "Stop", sessionId, used, action: "pass" });
    return null;
  }

  const state = loadState(sessionId);
  if (payload.stop_hook_active || state.stop_nudged) {
    writeHeartbeat({ event: "Stop", sessionId, used, action: "allow_already_nudged" });
    return null;
  }

  const target = resolveHandoffTarget(payload, cfg);
  const [ok, reasonDetail] = validateHandoffQuality(target, sessionId, state, cfg);
  if (ok) {
    writeHeartbeat({ event: "Stop", sessionId, used, action: "allow_verified_handoff" });
    return null;
  }

  state.stop_nudged = true;
  saveState(sessionId, state);
  const shortId = sessionId.slice(0, 12) || "unknown";
  const maxKb = Math.floor(Number(cfg.max_handoff_bytes || 16384) / 1024);
  writeHeartbeat({ event: "Stop", sessionId, used, action: "block_for_handoff" });
  return {
    decision: "block",
    reason:
      `[CONTEXT GUARD STOP CHECK] 当前上下文已达 ${used.toLocaleString()} / ${hardLimit.toLocaleString()} tokens，交接验收未通过：${reasonDetail}\n` +
      `请立即调用 Write 将符合标准的高密度交接快照写入 \`${target}\`（含 \`Status: PENDING_RESUME\`、\`Source Session: ${shortId}\` 与全部 5 个核心章节，体积不超过 ${maxKb} KB），写完后再直接回复用户结束本轮会话。`,
  };
}

function main() {
  const cfg = loadConfig();
  try {
    const raw = fs.readFileSync(0, "utf8").trim();
    if (!raw) return;
    const payload = JSON.parse(raw);
    if (!payload || typeof payload !== "object") return;

    const event = String(payload.hook_event_name || payload.hookEventName || "");
    const used = event === "SessionStart" ? 0 : getZcodeContextTokens(payload, cfg);
    debugLog(cfg, `[NODE] Event=${event} used=${used}`);

    if (event === "SessionStart") {
      emit(handleSessionStart(payload, cfg));
    } else if (event === "UserPromptSubmit") {
      emit(handleUserPromptSubmit(payload, cfg, used));
    } else if (event === "PreToolUse") {
      emit(handlePreToolUse(payload, cfg, used));
    } else if (event === "Stop") {
      emit(handleStop(payload, cfg, used));
    }
  } catch (err) {
    debugLog(cfg, `Fail-open exception: ${err && err.stack ? err.stack : String(err)}`);
  }
}

main();
