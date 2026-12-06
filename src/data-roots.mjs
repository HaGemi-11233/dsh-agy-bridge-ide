/**
 * src/data-roots.mjs — AGY 三根会话发现（desktop / ide / cli）
 *
 * 责任边界：
 *   - 只读探测 `~/.gemini/{antigravity,antigravity-ide,antigravity-cli}`；
 *   - 只读打开 `conversation_summaries.db`（node:sqlite，{ open:true, readOnly:true }）；
 *   - 只读扫描 `brain/<cid>/.system_generated/logs/transcript.jsonl`。
 *
 * 零第三方依赖；仅 Node.js 内置模块。node:sqlite 为动态导入，缺失时静默降级。
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

/** 三根官方目录（相对 homeDir）与来源标识。 */
export const DEFAULT_ROOT_SPECS = Object.freeze([
  { rel: path.join('.gemini', 'antigravity'), sourceApp: 'desktop' },
  { rel: path.join('.gemini', 'antigravity-ide'), sourceApp: 'ide' },
  { rel: path.join('.gemini', 'antigravity-cli'), sourceApp: 'cli' },
]);

/** 本地 IDE/Desktop 会话「活跃写入」判定窗口：10 分钟。 */
export const AGY_QUOTA_RECENT_MS = 10 * 60 * 1000;

const TRANSCRIPT_REL = path.join('.system_generated', 'logs', 'transcript.jsonl');

const QUOTA_SOURCE_LABEL = '配额采样源: agy CLI';

const LOCAL_APPS = new Set(['desktop', 'ide']);

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

/** 统一成 forward slash。 */
function toPosix(p) {
  return String(p == null ? '' : p).replace(/\\/g, '/');
}

/** 去尾斜杠 + forward slash。 */
function trimSlash(p) {
  const s = toPosix(p);
  return s.length > 1 ? s.replace(/\/+$/, '') : s;
}

/** 路径比较键：forward slash、小写、去尾斜杠。 */
export function pathKey(p) {
  if (p == null) return '';
  return trimSlash(p).toLowerCase();
}

/**
 * 解析 SQLite datetime 文本。
 * 形如 `2026-12-06 05:07:12.6788947+00:00`（7 位小数 + 偏移），JS 原生 Date 解析不了。
 * @returns {number} epoch ms，无法解析时为 NaN
 */
export function parseSqliteDatetime(value) {
  if (value == null) return NaN;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  const s = String(value).trim();
  if (!s) return NaN;
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?\s*(Z|[+-]\d{2}:?\d{2})?$/.exec(s);
  if (m) {
    const [, date, time, frac, rawZone] = m;
    const ms = frac ? (frac + '000').slice(0, 3) : '000';
    let zone = rawZone || 'Z';
    if (/^[+-]\d{4}$/.test(zone)) zone = `${zone.slice(0, 3)}:${zone.slice(3)}`;
    const epoch = Date.parse(`${date}T${time}.${ms}${zone}`);
    return Number.isFinite(epoch) ? epoch : NaN;
  }
  const fallback = Date.parse(s);
  return Number.isFinite(fallback) ? fallback : NaN;
}

/** `file:///e%3A/workspace/demo-repo` -> `e:/workspace/demo-repo` */
export function fileUriToPath(uri) {
  if (uri == null) return '';
  let s = String(uri).trim();
  if (!s) return '';
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\//i, '');
    // Windows: file:///e:/x -> /e:/x -> e:/x
    if (/^\/[A-Za-z]:/.test(s)) s = s.slice(1);
  }
  try {
    s = decodeURIComponent(s);
  } catch {
    /* 非法百分号编码：保留原样 */
  }
  // file://host/path 形式：Host 已被上一步吞掉，这里只清理多余前导斜杠
  if (/^\/[A-Za-z]:/.test(s)) s = s.slice(1);
  return toPosix(s);
}

function safeJsonArray(text) {
  if (Array.isArray(text)) return text;
  if (typeof text !== 'string' || !text.trim()) return [];
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function fileStat(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * 1) 三根目录发现
 * ------------------------------------------------------------------ */

/**
 * 探测三根官方目录。
 *
 * @param {object} [opts]
 * @param {string} [opts.homeDir=os.homedir()] 用户主目录（测试注入）
 * @param {Array<string|{path:string,sourceApp?:string}>} [opts.customRoots] 额外根目录
 * @returns {Array<{path:string,sourceApp:string,exists:boolean,brainDir:string,dbPath:string}>}
 */
export function discoverAntigravityRoots({ homeDir = os.homedir(), customRoots } = {}) {
  const home = homeDir || os.homedir();

  /** @type {Array<{path:string,sourceApp:string}>} */
  const specs = DEFAULT_ROOT_SPECS.map((spec) => ({
    path: path.resolve(home, spec.rel),
    sourceApp: spec.sourceApp,
  }));

  const extra = Array.isArray(customRoots) ? customRoots : customRoots ? [customRoots] : [];
  for (const item of extra) {
    if (!item) continue;
    const rawPath = typeof item === 'string' ? item : item.path;
    if (!rawPath) continue;
    const sourceApp = typeof item === 'string' ? 'custom' : item.sourceApp || 'custom';
    specs.push({ path: path.resolve(home, rawPath), sourceApp });
  }

  // 按规范化路径去重（后者覆盖前者，保留首次出现顺序）
  const order = [];
  const byKey = new Map();
  for (const spec of specs) {
    const key = pathKey(spec.path);
    if (!byKey.has(key)) order.push(key);
    byKey.set(key, spec);
  }

  return order.map((key) => {
    const spec = byKey.get(key);
    const rootPath = trimSlash(spec.path);
    return {
      path: rootPath,
      sourceApp: spec.sourceApp,
      exists: isDirectory(rootPath),
      brainDir: path.join(rootPath, 'brain'),
      dbPath: path.join(rootPath, 'conversation_summaries.db'),
    };
  });
}

/* ------------------------------------------------------------------ *
 * 2) 只读摘要表
 * ------------------------------------------------------------------ */

function normalizeSummaryRow(row, rootPath) {
  const workspaceUris = safeJsonArray(row.workspace_uris).map(fileUriToPath).filter(Boolean);
  return {
    conversationId: row.conversation_id,
    title: row.title || '',
    preview: row.preview || '',
    stepCount: Number(row.step_count) || 0,
    lastModifiedTime: row.last_modified_time,
    lastModifiedMs: parseSqliteDatetime(row.last_modified_time),
    workspaceUris,
    workspace: workspaceUris[0] || '',
    status: row.status || '',
    source: row.source || '',
    projectId: row.project_id || '',
    agentName: row.agent_name || '',
    parentConversationId: row.parent_conversation_id || '',
    nestingDepth: Number(row.nesting_depth) || 0,
    notFullyIdle: Boolean(row.not_fully_idle),
    killed: Boolean(row.killed),
    lastUserInputTime: row.last_user_input_time,
    lastUserInputMs: parseSqliteDatetime(row.last_user_input_time),
    lastUserInputStepIndex: Number(row.last_user_input_step_index),
    appDataDir: row.app_data_dir || '',
    groupId: row.group_id || '',
    rootPath,
  };
}

/**
 * 只读读取某个根的 conversation_summaries。
 *
 * 不写死 `WHERE app_data_dir = ...`（同库可能混挂多来源）。
 * 锁表 / 缺表 / 无 node:sqlite / 库缺失 → 静默返回空 Map。
 *
 * @param {string} rootPath 根目录，或直接给 .db 文件路径
 * @returns {Promise<Map<string, object>>} conversationId -> 摘要
 */
export async function readSummariesFromRoot(rootPath) {
  const result = new Map();
  if (!rootPath) return result;

  const dbPath = /\.db$/i.test(String(rootPath))
    ? String(rootPath)
    : path.join(rootPath, 'conversation_summaries.db');

  if (!fileStat(dbPath)) return result;

  let db = null;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    const rows = db
      .prepare(
        `SELECT conversation_id, title, preview, step_count, last_modified_time,
                workspace_uris, status, source, project_id, agent_name,
                parent_conversation_id, nesting_depth, not_fully_idle, killed,
                last_user_input_time, last_user_input_step_index, app_data_dir, group_id
           FROM conversation_summaries`,
      )
      .all();

    for (const row of rows) {
      if (!row || !row.conversation_id) continue;
      result.set(row.conversation_id, normalizeSummaryRow(row, rootPath));
    }
  } catch {
    // 锁表（SQLITE_BUSY）、schema 缺失、模块不可用：一律静默降级
    return new Map();
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }

  return result;
}

/* ------------------------------------------------------------------ *
 * 3) 会话扫描
 * ------------------------------------------------------------------ */

/** 把 workspaceRoot 编成能容忍 JSON 双反斜杠转义的匹配正则。 */
function buildWorkspaceRegex(workspaceRoot) {
  const parts = trimSlash(workspaceRoot)
    .split('/')
    .filter((seg) => seg && seg !== '.');
  if (!parts.length) return null;
  const escaped = parts.map((seg) => seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  try {
    return new RegExp(escaped.join('[\\\\/]+'), 'i');
  } catch {
    return null;
  }
}

/** 读取 transcript 前若干字节，判断是否提到该工作区。 */
function transcriptMentionsWorkspace(transcriptPath, workspaceRoot, maxBytes = 512 * 1024) {
  const re = buildWorkspaceRegex(workspaceRoot);
  if (!re) return false;
  let fd = null;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    const buf = Buffer.allocUnsafe(maxBytes);
    const read = fs.readSync(fd, buf, 0, maxBytes, 0);
    return re.test(buf.toString('utf8', 0, read));
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function sessionMatchesWorkspace(session, workspaceRoot) {
  const wanted = pathKey(workspaceRoot);
  if (!wanted) return false;

  for (const uri of session.workspaceUris || []) {
    const key = pathKey(uri);
    if (!key) continue;
    if (key === wanted || key.startsWith(`${wanted}/`) || wanted.startsWith(`${key}/`)) return true;
  }
  return transcriptMentionsWorkspace(session.transcriptPath, workspaceRoot);
}

function toSession(conversationId, transcriptPath, rootPath, sourceApp, mtimeMs, sizeBytes) {
  return {
    conversationId,
    shortId: String(conversationId).slice(0, 8),
    transcriptPath,
    sourceApp,
    rootPath,
    workspace: '',
    workspaceUris: [],
    title: '',
    status: '',
    mtimeMs,
    sizeBytes,
    stepCount: 0,
    hasSummary: false,
  };
}

/** 扫描单根的 brain 目录（内部用）。 */
function scanRootBrain(root) {
  /** @type {object[]} */
  const sessions = [];
  const brainDir = root.brainDir || path.join(root.path, 'brain');
  let entries;
  try {
    entries = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return sessions;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const conversationId = entry.name;
    const transcriptPath = path.join(brainDir, conversationId, TRANSCRIPT_REL);
    const st = fileStat(transcriptPath);
    if (!st || !st.isFile()) continue;
    sessions.push(
      toSession(conversationId, transcriptPath, trimSlash(root.path), root.sourceApp, st.mtimeMs, st.size),
    );
  }
  return sessions;
}

async function resolveRoots({ roots, homeDir } = {}) {
  if (Array.isArray(roots) && roots.length) {
    return roots.map((root) =>
      typeof root === 'string'
        ? {
            path: trimSlash(path.resolve(root)),
            sourceApp: 'custom',
            exists: isDirectory(trimSlash(path.resolve(root))),
            brainDir: path.join(trimSlash(path.resolve(root)), 'brain'),
            dbPath: path.join(trimSlash(path.resolve(root)), 'conversation_summaries.db'),
          }
        : {
            ...root,
            path: trimSlash(root.path),
            exists: root.exists != null ? root.exists : isDirectory(root.path),
            brainDir: root.brainDir || path.join(trimSlash(root.path), 'brain'),
            dbPath: root.dbPath || path.join(trimSlash(root.path), 'conversation_summaries.db'),
          },
    );
  }
  return discoverAntigravityRoots({ homeDir });
}

/**
 * 收集全部根上的会话（已合并摘要元数据、未排序未去重）。
 * @private
 */
async function collectSessions({ roots, homeDir } = {}) {
  const resolved = await resolveRoots({ roots, homeDir });
  const all = [];

  for (const root of resolved) {
    const rootPath = trimSlash(root.path);
    const scanned = scanRootBrain({ ...root, path: rootPath });
    if (!scanned.length) continue;

    let summaries = new Map();
    try {
      summaries = await readSummariesFromRoot(rootPath);
    } catch {
      summaries = new Map();
    }

    for (const session of scanned) {
      const summary = summaries.get(session.conversationId);
      if (summary) {
        session.hasSummary = true;
        session.title = summary.title;
        session.status = summary.status;
        session.workspaceUris = summary.workspaceUris;
        session.workspace = summary.workspace;
        session.stepCount = summary.stepCount;
        session.lastUserInputMs = summary.lastUserInputMs;
        session.summary = summary;
      }
      all.push(session);
    }
  }

  return all;
}

function dedupeByConversationId(sessions) {
  const byId = new Map();
  for (const session of sessions) {
    const prev = byId.get(session.conversationId);
    if (!prev || session.mtimeMs > prev.mtimeMs) byId.set(session.conversationId, session);
  }
  return [...byId.values()];
}

/* ------------------------------------------------------------------ *
 * 4) 最新活跃会话
 * ------------------------------------------------------------------ */

/**
 * 定位最新活跃会话。
 *
 * - 提供 workspaceRoot：优先返回关联该工作区的最新活跃会话（DB workspace_uris 或 transcript 路径线索）；
 * - 无匹配 / 未提供 workspaceRoot：返回全局 mtimeMs 最新的活跃会话；
 * - 一个都没有：返回 null。
 *
 * @returns {Promise<null|{conversationId:string,shortId:string,transcriptPath:string,
 *   sourceApp:string,rootPath:string,workspace:string,mtimeMs:number}>}
 */
export async function findLatestActiveTranscript({ roots, workspaceRoot, homeDir } = {}) {
  const sessions = await collectSessions({ roots, homeDir });
  if (!sessions.length) return null;

  const deduped = dedupeByConversationId(sessions);

  if (workspaceRoot) {
    const matched = deduped.filter((s) => sessionMatchesWorkspace(s, workspaceRoot));
    if (matched.length) {
      matched.sort((a, b) => b.mtimeMs - a.mtimeMs);
      return pickSession(matched[0]);
    }
  }

  deduped.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return pickSession(deduped[0]);
}

function pickSession(session) {
  return {
    conversationId: session.conversationId,
    shortId: session.shortId,
    transcriptPath: session.transcriptPath,
    sourceApp: session.sourceApp,
    rootPath: session.rootPath,
    workspace: session.workspace || '',
    mtimeMs: session.mtimeMs,
  };
}

/* ------------------------------------------------------------------ *
 * 5) 全部会话列表
 * ------------------------------------------------------------------ */

/**
 * 聚合三根会话元数据：mtimeMs 降序，同 conversationId 去重保留最新。
 *
 * @param {object} [opts]
 * @param {number} [opts.limit=50]
 * @returns {Promise<Array<object>>}
 */
export async function listAllRootSessions({ roots, homeDir, limit = 50 } = {}) {
  const sessions = await collectSessions({ roots, homeDir });
  const merged = dedupeByConversationId(sessions);
  merged.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const capped = Number.isFinite(limit) && limit >= 0 ? merged.slice(0, limit) : merged;

  return capped.map((s) => ({
    conversationId: s.conversationId,
    shortId: s.shortId,
    transcriptPath: s.transcriptPath,
    sourceApp: s.sourceApp,
    rootPath: s.rootPath,
    workspace: s.workspace || '',
    workspaceUris: s.workspaceUris || [],
    title: s.title || '',
    status: s.status || '',
    stepCount: s.stepCount || 0,
    mtimeMs: s.mtimeMs,
    sizeBytes: s.sizeBytes,
    hasSummary: Boolean(s.hasSummary),
  }));
}

/* ------------------------------------------------------------------ *
 * 6) 配额同源性守卫
 * ------------------------------------------------------------------ */

function quotaFlagIsUnhealthy(status) {
  if (status == null) return true; // 缺省：无法验证 → 保守判定为不可用

  if (typeof status === 'string') {
    const s = status.trim().toLowerCase();
    if (!s) return true;
    if (/offline|stale|unauth|not[_\s-]?log|missing|unavailable|unknown|expired|error|denied|fail/.test(s)) {
      return true;
    }
    if (/synced|online|ok|active|live|fresh|healthy|ready/.test(s)) return false;
    return true;
  }

  if (typeof status === 'boolean') return !status;
  if (typeof status !== 'object') return true;

  const negative = [
    'synced',
    'available',
    'online',
    'loggedIn',
    'authenticated',
    'ok',
    'healthy',
    'ready',
  ];
  for (const key of negative) {
    if (status[key] === false) return true;
  }
  const positiveBad = ['stale', 'expired', 'offline', 'unauthenticated', 'missing'];
  for (const key of positiveBad) {
    if (status[key] === true) return true;
  }
  for (const key of ['status', 'state', 'reason', 'label']) {
    if (typeof status[key] === 'string' && status[key].trim()) {
      return quotaFlagIsUnhealthy(status[key]);
    }
  }
  // 没有任何正向可用标记的对象 → 视为不可用
  const anyPositive = negative.some((key) => status[key] === true);
  return !anyPositive;
}

function sessionLastActiveMs(activeSession) {
  if (!activeSession || typeof activeSession !== 'object') return NaN;
  const candidates = [activeSession.mtimeMs, activeSession.lastActiveMs, activeSession.lastModifiedMs];
  for (const value of candidates) {
    const n = typeof value === 'number' ? value : parseSqliteDatetime(value);
    if (Number.isFinite(n)) return n;
  }
  return NaN;
}

/**
 * 账号同源性守卫。
 *
 * 当 CLI 配额源离线 / stale / 未登录，而本地 IDE(Desktop) 会话最近 10 分钟内有活跃写入时，
 * 说明 CLI 采样到的配额与真实账号状态不同步 → 不允许据此降档。
 *
 * @param {object} [opts]
 * @param {object|string|boolean|null} [opts.quotaStatus] 配额源状态
 * @param {object|null} [opts.activeSession] 本地活跃会话（需含 sourceApp 与 mtimeMs/lastActiveMs）
 * @param {number} [opts.now=Date.now()]
 * @returns {{synced:boolean,label:string,sourceLabel:string,allowDowngrade:boolean}}
 */
export function evaluateQuotaSyncGuard({ quotaStatus, activeSession, now = Date.now() } = {}) {
  const sourceLabel = QUOTA_SOURCE_LABEL;
  const healthy = !quotaFlagIsUnhealthy(quotaStatus);

  let recentLocal = false;
  if (activeSession && typeof activeSession === 'object') {
    const app = String(activeSession.sourceApp || '').toLowerCase();
    const lastMs = sessionLastActiveMs(activeSession);
    if (LOCAL_APPS.has(app) && Number.isFinite(lastMs) && Number.isFinite(now)) {
      const distance = Math.abs(now - lastMs);
      recentLocal = distance <= AGY_QUOTA_RECENT_MS;
    }
  }

  if (!healthy && recentLocal) {
    return { synced: false, label: '配额源未同步', sourceLabel, allowDowngrade: false };
  }
  return { synced: true, label: '已同步', sourceLabel, allowDowngrade: true };
}

export default {
  DEFAULT_ROOT_SPECS,
  AGY_QUOTA_RECENT_MS,
  discoverAntigravityRoots,
  readSummariesFromRoot,
  findLatestActiveTranscript,
  listAllRootSessions,
  evaluateQuotaSyncGuard,
};
