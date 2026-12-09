#!/usr/bin/env node
/**
 * Context Handoff Guard (V3.0 · Multi-Track Parallel Isolation · Zero-Dep Node.js for ZCode)
 *
 * Supports BOTH:
 *   1. Single long task spanning N x 500K windows (rolls in-place on `.handoff/<track>.md`,
 *      auto-archiving previous generations to OS temp history so size stays <= 16 KB forever).
 *   2. Multiple concurrent long tasks inside the SAME project directory (each task owns its
 *      own `.handoff/<track>.md` file; automatic track binding on resume + anti-clobber lock
 *      prevents one session from overwriting another session's PENDING_RESUME track).
 *
 * Also remains backward-compatible with legacy root `HANDOFF.md` files on SessionStart.
 * Design principle: Fail-Open. Never break normal workflows on unexpected I/O errors.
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
const SOURCE_SESSION_RE = /Source Session\*{0,2}\s*[:：]\s*`?([A-Za-z0-9_.-]+)`?/i;
const TRACK_NAME_RE = /Track\*{0,2}\s*[:：]\s*`?([^\r\n`]+)`?/i;
const GEN_RE = /Handoff Generation\*{0,2}\s*[:：]\s*`?([^\r\n`]+)`?/i;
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
    handoff_dir: ".handoff",
    legacy_handoff_filename: "HANDOFF.md",
    fallback_desktop_dir: "",
    min_handoff_bytes: 300,
    max_handoff_bytes: 16384,
    archive_previous_handoff: true,
    debug_log: false,
  };
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const userCfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
      if (userCfg && typeof userCfg === "object") Object.assign(cfg, userCfg);
    }
  } catch {
    // ignore malformed config
  }

  for (const [envKey, cfgKey] of [
    ["CTX_WARN_LIMIT", "warn_limit"],
    ["CTX_HARD_LIMIT", "hard_limit"],
    ["CTX_MAX_HANDOFF_BYTES", "max_handoff_bytes"],
  ]) {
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
    fs.appendFileSync(DEBUG_LOG_PATH, `[${new Date().toISOString()}] ${msg}\n`, "utf8");
  } catch {
    // ignore
  }
}

function writeHeartbeat(info) {
  try {
    ensureDir(STATE_DIR);
    const tmp = `${HEARTBEAT_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({ ts: new Date().toISOString(), runtime: "node", version: "1.3.0", ...info }, null, 2),
      "utf8"
    );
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
    bound_track: "",
    handoff_written_path: "",
    handoff_allowed_write: false,
    archived_targets: [],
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
  if (!Array.isArray(state.archived_targets)) state.archived_targets = [];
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
  let lastInputTokens = 0;
  ZCODE_INPUT_TOKENS_RE.lastIndex = 0;
  let m;
  while ((m = ZCODE_INPUT_TOKENS_RE.exec(chunk)) !== null) {
    const v = Number.parseInt(m[1], 10);
    if (v > 0) lastInputTokens = v;
  }
  if (lastInputTokens > 0) return lastInputTokens;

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
    for (const win of [262144, 2097152, 8388608, 25165824]) {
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
  return [normalizePath(os.homedir()), normalizePath(os.tmpdir()), normalizePath(PLUGIN_DIR)].includes(norm);
}

function resolveProjectRoot(payload, cfg) {
  for (const cand of [payload.cwd, process.env.ZCODE_PROJECT_DIR, process.env.CLAUDE_PROJECT_DIR]) {
    if (typeof cand === "string" && cand.trim()) {
      try {
        if (fs.statSync(cand).isDirectory() && !isGenericNonProjectDir(cand)) {
          return path.resolve(cand);
        }
      } catch {
        // ignore
      }
    }
  }
  const fallbackDir =
    (typeof cfg.fallback_desktop_dir === "string" && cfg.fallback_desktop_dir.trim()) ||
    path.join(os.homedir(), "Desktop");
  return path.resolve(fallbackDir);
}

function resolveHandoffDir(payload, cfg) {
  const root = resolveProjectRoot(payload, cfg);
  const relDir = String(cfg.handoff_dir || ".handoff").trim() || ".handoff";
  return path.join(root, relDir);
}

function resolveLegacyHandoffPath(payload, cfg) {
  const root = resolveProjectRoot(payload, cfg);
  const name = String(cfg.legacy_handoff_filename || "HANDOFF.md").trim() || "HANDOFF.md";
  return path.join(root, name);
}

function isDirectMdFileInDir(candidatePath, targetDir) {
  const normDir = normalizePath(targetDir);
  const normParent = normalizePath(path.dirname(candidatePath));
  if (normParent !== normDir) return false;
  const base = path.basename(candidatePath);
  return base.toLowerCase().endsWith(".md") && base.length > 3 && !base.startsWith(".");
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

function parseHandoffHeader(filePath) {
  const head = readHeadText(filePath, 4096);
  const isPending = PENDING_STATUS_RE.test(head);
  const srcMatch = head.match(SOURCE_SESSION_RE);
  const trackMatch = head.match(TRACK_NAME_RE);
  const genMatch = head.match(GEN_RE);
  const lines = head
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  // Find breakpoint hint line if present
  const bpLine = lines.find((l) => /精确断点|断点|In Progress|进行中/i.test(l)) || "";
  return {
    filePath,
    fileName: path.basename(filePath),
    isPending,
    sourceSession: srcMatch ? srcMatch[1].trim() : "",
    track: trackMatch ? trackMatch[1].trim() : path.basename(filePath, ".md"),
    generation: genMatch ? genMatch[1].trim() : "",
    breakpointHint: bpLine.slice(0, 120),
    preview: lines.slice(0, 8).join("\n"),
  };
}

function listPendingTracks(payload, cfg) {
  const handoffDir = resolveHandoffDir(payload, cfg);
  const legacyPath = resolveLegacyHandoffPath(payload, cfg);
  const candidates = [];

  try {
    if (fs.existsSync(handoffDir) && fs.statSync(handoffDir).isDirectory()) {
      for (const entry of fs.readdirSync(handoffDir)) {
        if (!entry.toLowerCase().endsWith(".md")) continue;
        const full = path.join(handoffDir, entry);
        try {
          const st = fs.statSync(full);
          if (st.isFile()) candidates.push({ full, mtimeMs: st.mtimeMs });
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }

  try {
    if (fs.existsSync(legacyPath) && fs.statSync(legacyPath).isFile()) {
      candidates.push({ full: legacyPath, mtimeMs: fs.statSync(legacyPath).mtimeMs });
    }
  } catch {
    // ignore
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const pending = [];
  for (const item of candidates) {
    const info = parseHandoffHeader(item.full);
    if (info.isPending) {
      pending.push({ ...info, mtimeMs: item.mtimeMs });
    }
  }
  return pending;
}

function stripSessPrefix(id) {
  return String(id || "").trim().replace(/^sess_/i, "");
}

function isOwnedByCurrentSession(sourceSession, sessionId) {
  const a = stripSessPrefix(sourceSession);
  const b = stripSessPrefix(sessionId);
  if (!a || !b || a.length < 6) return false;
  return b.startsWith(a) || a.startsWith(b);
}

/**
 * Evaluate if a PreToolUse write at >= hard_limit is permitted.
 * Enforces:
 *   1. Must be a single `.md` file directly inside `<project>/.handoff/` (or the bound legacy path if resuming one).
 *   2. If the session already bound a track (via resuming or earlier write), it MUST write back to that exact track.
 *   3. Anti-clobber lock: cannot overwrite an existing PENDING_RESUME file belonging to a DIFFERENT session.
 */
function checkHandoffWriteTarget(toolName, toolArgs, payload, cfg, state, sessionId) {
  if (!WRITE_TOOLS.has(toolName)) {
    return { allowed: false, code: "NOT_WRITE_TOOL" };
  }
  const rawTargets = extractToolTargetPaths(toolName, toolArgs);
  if (rawTargets.length === 0) {
    return { allowed: false, code: "NO_TARGET" };
  }

  const baseDir = String(payload.cwd || process.env.ZCODE_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || "");
  const resolvedTargets = rawTargets.map((t) => path.resolve(path.isAbsolute(t) ? t : path.join(baseDir || resolveProjectRoot(payload, cfg), t)));
  const uniqueNorms = new Set(resolvedTargets.map((t) => normalizePath(t)));
  if (uniqueNorms.size !== 1) {
    return { allowed: false, code: "MULTIPLE_FILES" };
  }

  const targetPath = resolvedTargets[0];
  const handoffDir = resolveHandoffDir(payload, cfg);
  const legacyPath = resolveLegacyHandoffPath(payload, cfg);
  const inHandoffDir = isDirectMdFileInDir(targetPath, handoffDir);
  const isBoundLegacy =
    Boolean(state.bound_track) &&
    normalizePath(state.bound_track) === normalizePath(legacyPath) &&
    normalizePath(targetPath) === normalizePath(legacyPath);

  if (!inHandoffDir && !isBoundLegacy) {
    return { allowed: false, code: "OUTSIDE_HANDOFF_DIR", targetPath, handoffDir };
  }

  // If this session already bound to a specific track file, lock writes to that exact track
  if (state.bound_track && normalizePath(state.bound_track) !== normalizePath(targetPath)) {
    return {
      allowed: false,
      code: "WRONG_TRACK",
      targetPath,
      boundTrack: state.bound_track,
    };
  }

  // Anti-clobber check: refuse overwriting another session's active PENDING_RESUME track
  if (fs.existsSync(targetPath)) {
    const info = parseHandoffHeader(targetPath);
    const sameTrackBound = state.bound_track && normalizePath(state.bound_track) === normalizePath(targetPath);
    if (info.isPending && !sameTrackBound && !isOwnedByCurrentSession(info.sourceSession, sessionId)) {
      return {
        allowed: false,
        code: "CLOBBER_OTHER_TRACK",
        targetPath,
        otherSession: info.sourceSession || "unknown",
        handoffDir,
      };
    }
  }

  return { allowed: true, targetPath, handoffDir };
}

function archiveExistingHandoff(targetPath, sessionId, cfg) {
  if (!cfg.archive_previous_handoff) return;
  try {
    if (!fs.existsSync(targetPath)) return;
    ensureDir(ARCHIVE_DIR);
    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 15);
    const shortId = String(sessionId || "prev").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 12) || "prev";
    const base = path.basename(targetPath, ".md").replace(/[^A-Za-z0-9_\u4e00-\u9fa5-]/g, "_").slice(0, 40);
    const dst = path.join(ARCHIVE_DIR, `${base}_${stamp}_${shortId}.md`);
    fs.copyFileSync(targetPath, dst);
    debugLog(cfg, `Archived previous handoff to ${dst}`);
  } catch {
    // ignore
  }
}

function findSessionWrittenHandoff(payload, cfg, state, sessionId) {
  const candidates = [];
  if (state.handoff_written_path && fs.existsSync(state.handoff_written_path)) {
    candidates.push(state.handoff_written_path);
  }
  if (state.bound_track && fs.existsSync(state.bound_track) && !candidates.includes(state.bound_track)) {
    candidates.push(state.bound_track);
  }
  const handoffDir = resolveHandoffDir(payload, cfg);
  try {
    if (fs.existsSync(handoffDir) && fs.statSync(handoffDir).isDirectory()) {
      for (const entry of fs.readdirSync(handoffDir)) {
        if (!entry.toLowerCase().endsWith(".md")) continue;
        const full = path.join(handoffDir, entry);
        if (!candidates.includes(full)) candidates.push(full);
      }
    }
  } catch {
    // ignore
  }

  for (const target of candidates) {
    try {
      const st = fs.statSync(target);
      if (!st.isFile()) continue;
      const info = parseHandoffHeader(target);
      if (info.isPending && isOwnedByCurrentSession(info.sourceSession, sessionId)) {
        return target;
      }
      if (
        state.handoff_allowed_write &&
        state.handoff_written_path &&
        normalizePath(target) === normalizePath(state.handoff_written_path) &&
        Number(state.hard_triggered_at || 0) > 0 &&
        st.mtimeMs >= Number(state.hard_triggered_at) - 2000
      ) {
        return target;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

function validateHandoffQuality(payload, cfg, state, sessionId) {
  const minBytes = Number(cfg.min_handoff_bytes || 300);
  const maxBytes = Number(cfg.max_handoff_bytes || 16384);
  const matchedPath = findSessionWrittenHandoff(payload, cfg, state, sessionId);

  if (!matchedPath) {
    return [
      false,
      "尚未检测到本轮写入的交接文件（或缺少 Status: PENDING_RESUME 与 Source Session 标记）。",
    ];
  }

  let stat;
  try {
    stat = fs.statSync(matchedPath);
  } catch {
    return [false, "无法读取已写入的交接文件大小。"];
  }

  if (stat.size > maxBytes) {
    return [
      false,
      `交接文件 \`${path.basename(matchedPath)}\` 体积超标（当前 ${stat.size.toLocaleString()} 字节，上限 ${maxBytes.toLocaleString()} 字节 / 约 ${Math.floor(maxBytes / 1024)} KB）。严禁粘贴完整代码或原文日志，请改用高密度状态压缩 + 文件行号索引重写。`,
    ];
  }

  if (stat.size < minBytes) {
    return [
      false,
      `交接文件 \`${path.basename(matchedPath)}\` 内容过短（仅 ${stat.size} 字节），请按规范补全 5 个核心章节。`,
    ];
  }

  const contentLower = readHeadText(matchedPath, maxBytes + 1024).toLowerCase();
  const missing = [];
  for (const [label, keywords] of REQUIRED_SECTION_GROUPS) {
    if (!keywords.some((kw) => contentLower.includes(kw))) {
      missing.push(label);
    }
  }
  if (missing.length > 0) {
    return [false, `交接文件 \`${path.basename(matchedPath)}\` 缺少关键章节（${missing.join("、")}），请补全后再结束。`];
  }

  return [true, matchedPath];
}

function getSuggestedTargetDesc(payload, cfg, state, sessionId) {
  if (state.bound_track) return state.bound_track;
  const handoffDir = resolveHandoffDir(payload, cfg);
  const short8 = String(sessionId || "task").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 8) || "task";
  return path.join(handoffDir, `<任务简称-${short8}>.md`);
}

function buildWarnMessage(used, hardLimit, targetHint) {
  const remaining = Math.max(hardLimit - used, 0);
  return (
    `[CONTEXT GUARD - WARNING] 当前会话上下文已使用 ${used.toLocaleString()} / ${hardLimit.toLocaleString()} tokens（距离硬熔断线还剩约 ${remaining.toLocaleString()} tokens）。\n` +
    `为保证换窗后质量不降级，请优先把当前最小原子子任务推进到“干净验收边界”（代码可编译/测试结论明确/文件已落盘），不要开启新模块或批量读取；到达干净边界即可主动落盘高密度交接快照到 \`${targetHint}\` 并建议用户换新窗口。`
  );
}

function buildHardMessage(used, hardLimit, maxKb, targetHint, shortId, boundTrack) {
  const trackRule = boundTrack
    ? `2. 本会话已绑定任务轨道，请立即调用 Write 原地覆盖写入：\`${boundTrack}\`（严禁修改其他轨道文件）；\n`
    : `2. 立即调用 Write 将【高密度无损交接快照】写入专属轨道文件：\`${targetHint}\`（目录为 \`.handoff/\`，文件名请用简短清晰的英文或中文任务名如 \`ptp-refactor.md\`，严禁覆盖其他未续接的轨道文件）；\n`;

  return (
    `[CONTEXT GUARD - HARD LIMIT] 当前上下文已达 ${used.toLocaleString()} / ${hardLimit.toLocaleString()} tokens（已触达硬熔断红线）。\n` +
    `所有业务工具与非交接文件写入已被熔断。请立即执行：\n` +
    `1. 停止推进业务步骤，严禁修改任何业务代码或普通文档；\n` +
    trackRule +
    `   • 体积硬上限：不超过 ${maxKb} KB（约 3K 至 4K tokens），严禁粘贴完整代码段或原文日志，一律用 \`文件路径#L起始-L结束\` 替代；\n` +
    `   • 顶部元信息必须含 \`Status: PENDING_RESUME\`、\`Track: <轨道名>\`、\`Source Session: ${shortId}\` 与 \`Handoff Generation: Gen N\`；\n` +
    `   • 必须包含 5 个核心块：① 已完成任务账本（产出品路径 + 验收证据，多轮换窗时将更早的闭合阶段折叠成单行里程碑） ② 已拍板决策、接口契约与硬约束 ③ 精确断点与已排除的错误假设 ④ 下一步可执行队列 ⑤ 按需冷启动文件索引（最多 5 至 8 个文件）；\n` +
    `3. 写入完成后立刻停止调用工具，向用户汇报交接轨道文件路径并提示新建会话无缝继续。`
  );
}

function emit(obj) {
  if (obj == null) return;
  process.stdout.write(JSON.stringify(obj));
}

function handleSessionStart(payload, cfg) {
  const handoffDir = resolveHandoffDir(payload, cfg);
  const warnK = Math.floor(Number(cfg.warn_limit) / 1000);
  const hardK = Math.floor(Number(cfg.hard_limit) / 1000);
  const maxKb = Math.max(1, Math.floor(Number(cfg.max_handoff_bytes || 16384) / 1024));

  const parts = [
    `[CONTEXT HANDOFF GUARD ACTIVE · MULTI-TRACK] 本会话已启用 ${hardK}K 多轨道上下文无损交接守卫（${warnK}K 预警，${hardK}K 硬熔断并落盘至 \`${handoffDir}\\<任务轨道名>.md\`，单份上限 ${maxKb} KB，同项目多任务互不干扰）。`,
  ];

  const pending = listPendingTracks(payload, cfg);
  if (pending.length === 1) {
    const t = pending[0];
    parts.push(
      `[CONTEXT HANDOFF DETECTED] 检测到 1 条待续接的任务轨道：\`${t.filePath}\`\n` +
        `快照摘要：\n${t.preview}\n\n` +
        `接棒原则：\n` +
        `1. 若用户本轮意在继续该长任务，先读取该文件恢复账本与精确断点，随后立刻将其顶部 \`Status: PENDING_RESUME\` 改为 \`Status: RESUMED\`（此操作会自动把本会话绑定到该轨道，后续到 500K 时原地滚动更新同一文件）；\n` +
        `2. 已标注“已完成并验收”的模块直接信任，禁止无故重读或返工；\n` +
        `3. 若用户本轮开启的是全新无关方向，请正常推进新任务，不要改动该轨道文件。`
    );
  } else if (pending.length > 1) {
    const listLines = pending.slice(0, 8).map((t, idx) => {
      const gen = t.generation ? ` · ${t.generation}` : "";
      const bp = t.breakpointHint ? ` | ${t.breakpointHint}` : "";
      return `${idx + 1}. \`${t.filePath}\`（Track: ${t.track}${gen}）${bp}`;
    });
    parts.push(
      `[MULTIPLE PENDING HANDOFF TRACKS DETECTED] 当前项目存在 ${pending.length} 条并行待续接的任务轨道：\n` +
        listLines.join("\n") +
        `\n\n多轨道精准接棒原则（严禁串台）：\n` +
        `1. 根据用户本轮描述判断对应哪一条轨道：若能明确匹配，仅读取该轨道文件并将其 \`Status: PENDING_RESUME\` 更新为 \`Status: RESUMED\`（自动绑定本会话至该轨道，严禁改动其他轨道文件）；\n` +
        `2. 若用户未指明方向且意图不明确，请列出上述轨道清单询问用户要续接哪一条，或确认是否开启全新轨道；\n` +
        `3. 若用户开启全新方向，正常推进即可，到 500K 时会为你分配独立的新轨道文件。`
    );
  }

  writeHeartbeat({
    event: "SessionStart",
    sessionId: payload.session_id || "",
    used: 0,
    pendingTracks: pending.length,
    action: pending.length > 0 ? `detected_${pending.length}_tracks` : "inject_guard_active",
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
  const state = loadState(sessionId);
  const targetHint = getSuggestedTargetDesc(payload, cfg, state, sessionId);

  if (used >= hardLimit) {
    if (!state.hard_triggered) {
      state.hard_triggered = true;
      state.hard_triggered_at = Date.now();
      state.warned = true;
      saveState(sessionId, state);
    }
    writeHeartbeat({ event: "UserPromptSubmit", sessionId, used, boundTrack: state.bound_track, action: "hard_limit_notice" });
    return {
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: buildHardMessage(used, hardLimit, maxKb, targetHint, shortId, state.bound_track),
      },
    };
  }

  if (used >= warnLimit && !state.warned) {
    state.warned = true;
    saveState(sessionId, state);
    writeHeartbeat({ event: "UserPromptSubmit", sessionId, used, boundTrack: state.bound_track, action: "warn_notice" });
    return {
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: buildWarnMessage(used, hardLimit, targetHint),
      },
    };
  }

  writeHeartbeat({ event: "UserPromptSubmit", sessionId, used, boundTrack: state.bound_track, action: "pass" });
  return null;
}

function maybeBindTrackInSafeZone(toolName, toolArgs, payload, cfg, state, sessionId) {
  // When a resumed session updates a `.handoff/<track>.md` (or legacy `HANDOFF.md`) to RESUMED,
  // automatically bind this session to that exact track so future 500K cutoffs roll in-place!
  if (!WRITE_TOOLS.has(toolName)) return;
  const rawTargets = extractToolTargetPaths(toolName, toolArgs);
  if (rawTargets.length !== 1) return;
  const baseDir = String(payload.cwd || process.env.ZCODE_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || "");
  const targetPath = path.resolve(
    path.isAbsolute(rawTargets[0]) ? rawTargets[0] : path.join(baseDir || resolveProjectRoot(payload, cfg), rawTargets[0])
  );
  const handoffDir = resolveHandoffDir(payload, cfg);
  const legacyPath = resolveLegacyHandoffPath(payload, cfg);
  const isTrackFile =
    isDirectMdFileInDir(targetPath, handoffDir) || normalizePath(targetPath) === normalizePath(legacyPath);
  if (!isTrackFile) return;

  // Bind if not yet bound (or if writing a brand-new track file under .handoff/)
  if (!state.bound_track) {
    state.bound_track = targetPath;
    saveState(sessionId, state);
    debugLog(cfg, `Auto-bound session ${sessionId.slice(0, 12)} to track ${targetPath}`);
  }
}

function handlePreToolUse(payload, cfg, used) {
  const warnLimit = Number(cfg.warn_limit);
  const hardLimit = Number(cfg.hard_limit);
  const maxBytes = Number(cfg.max_handoff_bytes || 16384);
  const sessionId = String(payload.session_id || process.env.CLAUDE_SESSION_ID || "");
  const shortId = sessionId.slice(0, 12) || "unknown";
  const state = loadState(sessionId);
  const toolName = String(payload.tool_name || "");
  const toolArgs = payload.tool_input || {};

  // Hard limit gate
  if (used >= hardLimit) {
    if (!state.hard_triggered) {
      state.hard_triggered = true;
      state.hard_triggered_at = Date.now();
      state.warned = true;
    }

    const check = checkHandoffWriteTarget(toolName, toolArgs, payload, cfg, state, sessionId);
    if (check.allowed) {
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
              `严禁粘贴完整代码或原文日志，请改用高密度状态压缩 + \`文件路径#L起始-L结束\` 索引后重写。`,
          },
        };
      }

      // Ensure .handoff directory exists so Write succeeds smoothly on first track creation
      if (check.handoffDir) ensureDir(check.handoffDir);

      // Auto-archive previous generation once per target before overwriting
      const normTarget = normalizePath(check.targetPath);
      if (fs.existsSync(check.targetPath) && !state.archived_targets.includes(normTarget)) {
        archiveExistingHandoff(check.targetPath, sessionId, cfg);
        state.archived_targets.push(normTarget);
      }

      state.bound_track = check.targetPath;
      state.handoff_written_path = check.targetPath;
      state.handoff_allowed_write = true;
      saveState(sessionId, state);
      writeHeartbeat({ event: "PreToolUse", sessionId, used, toolName, boundTrack: check.targetPath, action: "allow_handoff_write" });
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          additionalContext: `[CONTEXT GUARD] 放行写入轨道交接文件 \`${check.targetPath}\`（当前水位 ${used.toLocaleString()} / ${hardLimit.toLocaleString()} tokens）。写完后请立刻停止调用任何工具，直接提示用户新开会话继续。`,
        },
      };
    }

    saveState(sessionId, state);
    const targetHint = getSuggestedTargetDesc(payload, cfg, state, sessionId);
    let denyReason;
    if (check.code === "CLOBBER_OTHER_TRACK") {
      denyReason =
        `TRACK CONFLICT BLOCKED: \`${check.targetPath}\` 正属于另一条尚未续接的并行任务轨道（Source Session: ${check.otherSession}），严禁覆盖！` +
        `请更换一个能代表当前任务方向的新文件名写入 \`${check.handoffDir}\\<新任务名>.md\`（上限 ${Math.floor(maxBytes / 1024)} KB）。`;
    } else if (check.code === "WRONG_TRACK") {
      denyReason =
        `TRACK LOCKED: 本会话已绑定轨道 \`${check.boundTrack}\`，超限后只允许原地滚动写回该轨道文件，严禁写入或修改其他轨道文件 \`${check.targetPath}\`。`;
    } else {
      denyReason =
        `CONTEXT LIMIT REACHED: ${used.toLocaleString()} / ${hardLimit.toLocaleString()} tokens. ` +
        `工具 \`${toolName}\` 已被熔断（超限后仅允许写入本会话专属轨道文件 \`${targetHint}\`，上限 ${Math.floor(maxBytes / 1024)} KB）。` +
        `严禁重试业务工具或修改业务代码，请立刻调用 Write 将高密度五段式快照写入 \`${targetHint}\`（顶部含 \`Status: PENDING_RESUME\`、\`Track\` 与 \`Source Session: ${shortId}\`），写完后直接提示用户新建会话继续并结束回复。`;
    }

    writeHeartbeat({ event: "PreToolUse", sessionId, used, toolName, action: `deny_${check.code.toLowerCase()}` });
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: denyReason,
      },
    };
  }

  // Safe/Warn zone: track auto-binding when model updates a track file (e.g. PENDING_RESUME -> RESUMED)
  maybeBindTrackInSafeZone(toolName, toolArgs, payload, cfg, state, sessionId);

  if (used >= warnLimit && !state.warned) {
    state.warned = true;
    saveState(sessionId, state);
    const targetHint = getSuggestedTargetDesc(payload, cfg, state, sessionId);
    writeHeartbeat({ event: "PreToolUse", sessionId, used, toolName, boundTrack: state.bound_track, action: "warn_once" });
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        additionalContext: buildWarnMessage(used, hardLimit, targetHint),
      },
    };
  }

  writeHeartbeat({ event: "PreToolUse", sessionId, used, toolName, boundTrack: state.bound_track, action: "pass" });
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

  const [ok, detail] = validateHandoffQuality(payload, cfg, state, sessionId);
  if (ok) {
    writeHeartbeat({ event: "Stop", sessionId, used, boundTrack: detail, action: "allow_verified_handoff" });
    return null;
  }

  state.stop_nudged = true;
  saveState(sessionId, state);
  const shortId = sessionId.slice(0, 12) || "unknown";
  const maxKb = Math.floor(Number(cfg.max_handoff_bytes || 16384) / 1024);
  const targetHint = getSuggestedTargetDesc(payload, cfg, state, sessionId);
  writeHeartbeat({ event: "Stop", sessionId, used, action: "block_for_handoff" });
  return {
    decision: "block",
    reason:
      `[CONTEXT GUARD STOP CHECK] 当前上下文已达 ${used.toLocaleString()} / ${hardLimit.toLocaleString()} tokens，交接验收未通过：${detail}\n` +
      `请立即调用 Write 将符合标准的高密度交接快照写入 \`${targetHint}\`（含 \`Status: PENDING_RESUME\`、\`Track\`、\`Source Session: ${shortId}\` 与全部 5 个核心章节，体积不超过 ${maxKb} KB），写完后再直接回复用户结束本轮会话。`,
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
    debugLog(cfg, `[NODE v1.3] Event=${event} used=${used}`);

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
