/**
 * thrash-radar.mjs
 * 会话抖动雷达：增量读取 transcript.jsonl，用确定性算子识别
 *   FILE_THRASH / CACHE_SLOPE / KV_CACHE_BUST
 * 三类「越改越乱」信号。
 *
 * 零第三方运行时依赖：仅 node:fs / node:path 与本地 workspace-hygiene。
 * 不 import 'vscode'，可直接在纯 Node 单测里使用。
 *
 * 增量语义：
 * - 内部记录 byteOffset，只解析新增字节；只有「已见到换行」的完整行才被消费。
 * - 文件被截断（size < offset）、或换新文件（inode / birthtime 变化）时自动重置 offset 与
 *   派生计数，从头重新解析，避免计数错乱。
 * - 工作区根从 `<workspace>/.agents/ide-bridge/transcript.jsonl` 的路径结构反推；
 *   路径不含该结构时退化为 transcript 所在目录。
 */

import fs from 'node:fs';
import path from 'node:path';
import { IDE_BRIDGE_REL_DIR } from './workspace-hygiene.mjs';

/** 默认阈值（全部可在构造时用 thresholds 覆盖）。 */
export const DEFAULT_RADAR_THRESHOLDS = Object.freeze({
  /** 同一文件累计读 >= 3 且改 >= 2 时 warn。 */
  fileReadWarn: 3,
  fileEditWarn: 2,
  /** 最近 fileCritWindowSteps 个 step 内对同一文件改 >= 3 且仍有未下降错误时 crit。 */
  fileCritWindowSteps: 8,
  fileCritEdits: 3,
  /** 上下文增量 T_k - T_{k-1}。 */
  cacheStepDeltaWarn: 15000,
  cacheStreakDeltaWarn: 8000,
  cacheStreakLength: 3,
  /** T_k 绝对值。 */
  contextWarnTokens: 120000,
  contextCritTokens: 150000,
  /** 会话轮数。 */
  turnWarnCount: 4,
  /** 模型切换击穿 KV 缓存。 */
  kvPrevContextTokens: 30000,
  kvCacheHitRatioWarn: 0.25,
});

const READ_TOOLS = new Set([
  'read_file',
  'read_slices',
  'read_files',
  'read_text_file',
  'view_file',
  'open_file',
]);
const EDIT_TOOLS = new Set([
  'edit_file',
  'apply_edits',
  'write_file',
  'create_file',
  'replace_file',
  'multi_edit',
  'patch_file',
]);
const EDIT_TOOL_RE = /^(edit|write|apply|patch|replace|create|multi)[_.]/;
const READ_TOOL_RE = /^read[_.]/;

const PATH_KEYS = new Set([
  'path',
  'file_path',
  'filepath',
  'target_path',
  'targetpath',
  'filename',
  'file',
  'abs_path',
  'absolute_path',
  'rel_path',
  'relative_path',
]);

const INPUT_TOKEN_KEYS = new Set([
  'input_tokens',
  'prompt_tokens',
  'inputtokens',
  'prompttokens',
  'input_token_count',
  'context_tokens',
  'contexttokens',
]);
/** 泛化别名只在 usage 语义容器里接受，避免把工具参数里的 input 当 token。 */
const INPUT_GENERIC_KEYS = new Set(['input', 'in', 'prompt']);
const CACHE_READ_KEYS = new Set([
  'cache_read_tokens',
  'cache_read_input_tokens',
  'cache_read',
  'cachereadtokens',
  'cached_tokens',
  'cachedtokens',
  'cache_hit_tokens',
  'cached_input_tokens',
]);
const TOTAL_TOKEN_KEYS = new Set(['total_tokens', 'totaltokens']);
const TOTAL_GENERIC_KEYS = new Set(['total']);
const MODEL_KEYS = new Set(['model', 'model_name', 'modelname', 'model_id', 'modelid']);

const MAX_SAMPLES = 16;
const MAX_DEPTH = 5;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 判定一条 transcript 记录是否代表「真实用户轮次」。
 *
 * 口径与 ledger-exporter.mjs 完全一致：`type === 'USER_INPUT'` 或
 * `source === 'USER_EXPLICIT'`。工具回调步、模型中间步即使带 token 用量
 * 也只算「步」，绝不累加轮次——否则 23 次模型调用会被误报成十几轮。
 */
function isUserTurnEntry(entry) {
  if (!isPlainObject(entry)) return false;
  const type = typeof entry.type === 'string' ? entry.type.trim() : '';
  const source = typeof entry.source === 'string' ? entry.source.trim() : '';
  return type === 'USER_INPUT' || source === 'USER_EXPLICIT';
}

function asFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function pickNumber(container, keys) {
  if (!isPlainObject(container)) return null;
  for (const key of Object.keys(container)) {
    if (!keys.has(key.toLowerCase())) continue;
    const value = asFiniteNumber(container[key]);
    if (value !== null) return value;
  }
  return null;
}

function pickString(container, keys) {
  if (!isPlainObject(container)) return null;
  for (const key of Object.keys(container)) {
    if (!keys.has(key.toLowerCase())) continue;
    const value = container[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return null;
}

function parseMaybeJson(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (trimmed === '') return {};
  try {
    return JSON.parse(trimmed);
  } catch {
    return {};
  }
}

/** 工具名归一化：取最后一段（兼容 mcp__x__read_file / fs.read_file）。 */
function baseToolName(name) {
  const raw = String(name ?? '').trim();
  if (raw === '') return '';
  const parts = raw.split(/__|[./\\]/).filter(Boolean);
  return (parts.length > 0 ? parts[parts.length - 1] : raw).toLowerCase();
}

function isReadTool(name) {
  const base = baseToolName(name);
  return READ_TOOLS.has(base) || READ_TOOL_RE.test(base);
}

function isEditTool(name) {
  const base = baseToolName(name);
  if (READ_TOOLS.has(base) || READ_TOOL_RE.test(base)) return false;
  return EDIT_TOOLS.has(base) || EDIT_TOOL_RE.test(base);
}

/** 把单个 tool_call 归一化成 { name, args }；无法识别返回 null。 */
function normalizeCall(node) {
  if (!isPlainObject(node)) return null;
  if (node.type === 'tool_result') return null;
  if ((node.type === 'tool_use' || node.type === 'tool_call' || node.type === 'toolcall') && typeof node.name === 'string') {
    return { name: node.name, args: parseMaybeJson(node.input ?? node.args ?? node.arguments ?? {}) };
  }
  if (node.type === 'function_call' && typeof node.name === 'string') {
    return { name: node.name, args: parseMaybeJson(node.arguments ?? node.args ?? {}) };
  }
  if (isPlainObject(node.function) && typeof node.function.name === 'string') {
    return { name: node.function.name, args: parseMaybeJson(node.function.arguments ?? node.function.input ?? {}) };
  }
  if (typeof node.tool_name === 'string') {
    return { name: node.tool_name, args: parseMaybeJson(node.tool_input ?? node.toolInput ?? node.tool_args ?? {}) };
  }
  if (typeof node.name === 'string' && (node.arguments !== undefined || node.input !== undefined || node.args !== undefined)) {
    return { name: node.name, args: parseMaybeJson(node.arguments ?? node.input ?? node.args) };
  }
  return null;
}

const CALL_CONTAINER_KEYS = [
  'tool_calls',
  'toolcalls',
  'tool_use',
  'tool_uses',
  'tooluses',
  'tool_call',
  'toolcall',
  'function_calls',
  'functioncalls',
  'function_call',
  'functioncall',
  'content',
];

/**
 * 从一条 transcript 记录里提取所有工具调用。
 * 支持：PLANNER_RESPONSE.tool_calls、Anthropic tool_use、OpenAI function_call、
 * 以及 message.content / data / response 里的常见嵌套。
 */
function extractToolCalls(entry) {
  const calls = [];
  const seen = new Set();

  const scan = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > MAX_DEPTH || seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) {
      for (const child of node) scan(child, depth + 1);
      return;
    }

    const call = normalizeCall(node);
    if (call) {
      calls.push(call);
      return; // 不再深入参数，避免把参数里的同名字段误判成调用
    }

    for (const key of CALL_CONTAINER_KEYS) {
      if (key in node) scan(node[key], depth + 1);
    }
    if (node.PLANNER_RESPONSE) scan(node.PLANNER_RESPONSE, depth + 1);
    if (node.message) scan(node.message, depth + 1);
    if (node.data) scan(node.data, depth + 1);
    if (node.response) scan(node.response, depth + 1);
  };

  scan(entry, 0);
  return calls;
}

/** 从工具参数里收集目标路径（递归，最多 4 层）。 */
function extractPaths(args) {
  const paths = [];
  const seen = new Set();

  const walk = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 4 || seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) {
      for (const child of node) walk(child, depth + 1);
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      const lower = key.toLowerCase();
      if (typeof value === 'string') {
        if (PATH_KEYS.has(lower) && value.trim() !== '' && value.length <= 4096) {
          paths.push(value.trim());
        }
      } else if (Array.isArray(value) && PATH_KEYS.has(lower)) {
        for (const item of value) {
          if (typeof item === 'string' && item.trim() !== '') paths.push(item.trim());
        }
      } else if (value && typeof value === 'object') {
        walk(value, depth + 1);
      }
    }
  };

  walk(args, 0);
  return [...new Set(paths)];
}

function isUnc(target) {
  return target.length >= 2 && (target[0] === '\\' || target[0] === '/') && (target[1] === '\\' || target[1] === '/');
}

/**
 * 目标路径归一化：统一为正斜杠；工作区内输出相对路径，工作区外输出绝对路径。
 * UNC 路径直接拒绝（返回 null）。
 */
function normalizeTargetPath(raw, workspaceRoot) {
  let value = String(raw ?? '').trim();
  if (value === '') return null;
  value = value.replace(/^["'`]+|["'`]+$/g, '');
  if (value === '' || isUnc(value)) return null;
  value = value.replace(/\\/g, '/');

  let abs;
  if (/^[a-zA-Z]:\//.test(value) || value.startsWith('/')) {
    abs = path.resolve(value);
  } else if (/^[a-zA-Z]:$/.test(value)) {
    return null;
  } else {
    abs = path.resolve(workspaceRoot, value);
  }

  const rel = path.relative(workspaceRoot, abs);
  if (rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
    return rel.split(path.sep).join('/');
  }
  if (rel === '') return '.';
  return abs.split(path.sep).join('/');
}

/** 从记录里提取 usage 样本；没有 token 信息返回 null。 */
function extractUsage(entry) {
  if (!isPlainObject(entry)) return null;

  const usage = isPlainObject(entry.usage) ? entry.usage : null;
  const containers = [];
  const add = (node, usageLike) => {
    if (isPlainObject(node)) containers.push({ node, usageLike });
  };

  // 顶层记录只接受显式字段（input_tokens / total_tokens），泛化别名仅在 usage 语义容器内生效。
  add(entry, false);
  add(entry.usage, true);
  add(entry.usage_metadata, true);
  add(entry.token_usage, true);
  add(entry.tokens, true);
  add(entry.stats, true);
  add(entry.metrics, true);
  add(entry.cost, true);
  add(entry.PLANNER_RESPONSE, false);
  add(entry.PLANNER_RESPONSE?.usage, true);
  add(entry.response, false);
  add(entry.response?.usage, true);
  add(entry.response_metadata?.usage, true);
  add(entry.message, false);
  add(entry.message?.usage, true);
  add(entry.data, false);
  add(entry.data?.usage, true);
  add(entry.result, false);
  add(entry.result?.usage, true);
  add(entry.output, false);
  add(entry.outputs?.[0], false);
  add(entry.outputs?.[0]?.usage, true);
  add(usage?.input_tokens_details, true);
  add(usage?.prompt_tokens_details, true);
  add(usage?.input_details, true);
  add(usage?.cache, true);

  let input = null;
  let cacheRead = null;
  let total = null;
  for (const candidate of containers) {
    if (input === null) {
      input = pickNumber(candidate.node, INPUT_TOKEN_KEYS);
      if (input === null && candidate.usageLike) input = pickNumber(candidate.node, INPUT_GENERIC_KEYS);
    }
    if (cacheRead === null) cacheRead = pickNumber(candidate.node, CACHE_READ_KEYS);
    if (total === null) {
      total = pickNumber(candidate.node, TOTAL_TOKEN_KEYS);
      if (total === null && candidate.usageLike) total = pickNumber(candidate.node, TOTAL_GENERIC_KEYS);
    }
    if (input !== null && cacheRead !== null) break;
  }

  if (input === null && total === null) return null;
  if (input === null) input = total;
  if (cacheRead === null) cacheRead = 0;

  const modelCandidates = [
    entry,
    usage,
    entry.usage_metadata,
    entry.tokens,
    entry.PLANNER_RESPONSE,
    entry.response,
    entry.request,
    entry.data,
    entry.message,
  ].filter(isPlainObject);

  let model = null;
  for (const candidate of modelCandidates) {
    model = pickString(candidate, MODEL_KEYS);
    if (model) break;
  }

  return { input: Math.max(0, input), cacheRead: Math.max(0, cacheRead), model };
}

/** 从 transcript 路径反推工作区根。 */
function deriveWorkspaceRoot(transcriptPath) {
  const normalized = transcriptPath.replace(/\\/g, '/');
  const marker = `/${IDE_BRIDGE_REL_DIR}/`.toLowerCase();
  const index = normalized.toLowerCase().lastIndexOf(marker);
  if (index > 0) {
    const rootPart = normalized.slice(0, index);
    if (rootPart !== '') return path.resolve(rootPart);
  } else if (index === 0) {
    return path.parse(path.resolve(transcriptPath)).root;
  }
  return path.dirname(transcriptPath);
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function formatTokens(value) {
  return Math.round(value).toLocaleString('en-US');
}

/**
 * 抖动雷达。
 *
 * 用法：
 *   const radar = new ThrashRadar();
 *   const state = radar.pollFile('/ws/.agents/ide-bridge/transcript.jsonl', {
 *     getFileErrorCount: (relPath) => errorCountByFile.get(relPath) ?? 0,
 *   });
 */
export class ThrashRadar {
  /**
   * @param {object} [options]
   * @param {object} [options.thresholds] 覆盖 DEFAULT_RADAR_THRESHOLDS 的部分字段
   */
  constructor(options = {}) {
    const overrides = isPlainObject(options?.thresholds) ? options.thresholds : {};
    this._thresholds = { ...DEFAULT_RADAR_THRESHOLDS };
    for (const key of Object.keys(this._thresholds)) {
      const value = overrides[key];
      if (typeof value === 'number' && Number.isFinite(value)) this._thresholds[key] = value;
    }

    this._conversationPath = '';
    this._workspaceRoot = '';
    this._identity = null;
    this._offset = 0;
    this._stepIndex = 0;
    /** 真实用户回合数（只由 USER_INPUT / USER_EXPLICIT 累加，与 _samples 无关）。 */
    this._turnCount = 0;
    this._lastModel = '';
    this._samples = [];
    this._fileStats = new Map();
    this._editEvents = new Map();
    this._prevFileErrors = new Map();
    this._kvBust = null;
    this._alerts = [];
    this._parseErrors = 0;
    this._updatedAt = new Date().toISOString();
  }

  /** 当前阈值（副本）。 */
  get thresholds() {
    return { ...this._thresholds };
  }

  /**
   * 增量轮询 transcript 文件并返回最新状态。
   * 文件不存在时返回空状态（不抛错），便于扩展在文件创建前安全轮询。
   *
   * @param {string} transcriptPath
   * @param {{ getFileErrorCount?: (relPath: string) => number }} [options]
   * @returns {object} 状态对象
   */
  pollFile(transcriptPath, options = {}) {
    if (typeof transcriptPath !== 'string' || transcriptPath.trim() === '') {
      throw new TypeError('ThrashRadar.pollFile: transcriptPath 必须是非空字符串');
    }
    const abs = path.resolve(transcriptPath.trim());
    this._conversationPath = abs;
    this._workspaceRoot = deriveWorkspaceRoot(abs);

    const getFileErrorCount =
      typeof options?.getFileErrorCount === 'function' ? options.getFileErrorCount : null;

    let stat;
    try {
      stat = fs.statSync(abs);
    } catch (err) {
      if (err.code === 'ENOENT') {
        this._resetDerived();
        this._alerts = [];
        this._updatedAt = new Date().toISOString();
        return this.getState();
      }
      throw err;
    }
    if (!stat.isFile()) {
      throw new Error(`ThrashRadar.pollFile: 不是普通文件: ${abs}`);
    }

    const identity = { dev: stat.dev, ino: stat.ino, birthtimeMs: stat.birthtimeMs };
    const replaced =
      !this._identity ||
      this._identity.ino !== identity.ino ||
      this._identity.birthtimeMs !== identity.birthtimeMs;
    if (replaced || stat.size < this._offset) {
      this._resetDerived();
      this._identity = identity;
      this._offset = 0;
    }

    if (stat.size > this._offset) {
      this._readNewBytes(abs, stat.size);
    }

    this._alerts = this._computeAlerts(getFileErrorCount);
    this._updatedAt = new Date().toISOString();
    return this.getState();
  }

  /** 清空全部状态（含 transcript 路径）。 */
  reset() {
    this._resetDerived();
    this._conversationPath = '';
    this._workspaceRoot = '';
    this._identity = null;
    this._alerts = [];
    this._updatedAt = new Date().toISOString();
  }

  /** 返回当前状态副本（不读盘、不重算）。 */
  getState() {
    const last = this._samples.length > 0 ? this._samples[this._samples.length - 1] : null;
    const fileStats = {};
    for (const [file, stats] of this._fileStats) {
      fileStats[file] = { reads: stats.reads, edits: stats.edits };
    }
    return {
      level: this._levelOf(this._alerts),
      conversationPath: this._conversationPath,
      turnCount: this._turnCount,
      stepCount: this._stepIndex,
      contextTokens: last ? last.total : 0,
      cacheHitPct: last ? round1((last.cacheRead / (last.total || 1)) * 100) : 0,
      lastModel: this._lastModel,
      alerts: this._alerts.map((alert) => ({ ...alert })),
      fileStats,
      updatedAt: this._updatedAt,
    };
  }

  _readNewBytes(filePath, size) {
    const length = size - this._offset;
    if (length <= 0) return;
    const fd = fs.openSync(filePath, 'r');
    let buffer;
    try {
      buffer = Buffer.allocUnsafe(length);
      const read = fs.readSync(fd, buffer, 0, length, this._offset);
      buffer = buffer.subarray(0, read);
    } finally {
      fs.closeSync(fd);
    }
    if (buffer.length === 0) return;

    let lastNewline = -1;
    for (let i = buffer.length - 1; i >= 0; i -= 1) {
      if (buffer[i] === 0x0a) {
        lastNewline = i;
        break;
      }
    }

    let consumed;
    if (lastNewline >= 0) {
      consumed = buffer.subarray(0, lastNewline + 1);
    } else {
      // 没有换行：只有整块正好是一个完整 JSON 时才消费（兼容最后一行无换行）。
      const candidate = buffer.toString('utf8');
      try {
        JSON.parse(candidate);
        consumed = buffer;
      } catch {
        return; // 半行，等下次补齐
      }
    }

    this._offset += consumed.length;
    for (const line of consumed.toString('utf8').split(/\r?\n/)) {
      const text = line.trim();
      if (text !== '') this._handleLine(text);
    }
  }

  _handleLine(text) {
    let entry;
    try {
      entry = JSON.parse(text);
    } catch {
      this._parseErrors += 1;
      return;
    }
    if (!isPlainObject(entry) && !Array.isArray(entry)) return;

    this._stepIndex += 1;
    if (isPlainObject(entry)) {
      const stepField = asFiniteNumber(entry.step) ?? asFiniteNumber(entry.step_index) ?? asFiniteNumber(entry.stepIndex);
      if (stepField !== null) this._stepIndex = Math.max(this._stepIndex, Math.floor(stepField));
      // 只有真实用户回合才 +1：工具回调 / 模型中间步不计入轮次。
      if (isUserTurnEntry(entry)) this._turnCount += 1;
    }

    const usage = isPlainObject(entry) ? extractUsage(entry) : null;
    if (usage?.model) this._lastModel = usage.model;

    const calls = extractToolCalls(entry);
    for (const call of calls) {
      const read = isReadTool(call.name);
      const edit = !read && isEditTool(call.name);
      if (!read && !edit) continue;
      for (const rawPath of extractPaths(call.args)) {
        const rel = normalizeTargetPath(rawPath, this._workspaceRoot);
        if (!rel) continue;
        this._recordFileTouch(rel, read ? 'read' : 'edit');
      }
    }

    if (usage) {
      const total = usage.input + usage.cacheRead;
      this._recordSample({
        total,
        input: usage.input,
        cacheRead: usage.cacheRead,
        model: usage.model ?? this._lastModel ?? '',
      });
    }
  }

  _recordFileTouch(relPath, kind) {
    let stats = this._fileStats.get(relPath);
    if (!stats) {
      stats = { reads: 0, edits: 0 };
      this._fileStats.set(relPath, stats);
    }
    if (kind === 'read') {
      stats.reads += 1;
      return;
    }
    stats.edits += 1;
    const events = this._editEvents.get(relPath) ?? [];
    events.push(this._stepIndex);
    this._editEvents.set(relPath, events);
  }

  _recordSample({ total, input, cacheRead, model }) {
    const previous = this._samples.length > 0 ? this._samples[this._samples.length - 1] : null;
    const ratio = total > 0 ? cacheRead / total : 0;
    const sample = {
      total,
      input,
      cacheRead,
      model,
      ratio,
      delta: previous ? total - previous.total : 0,
    };
    this._samples.push(sample);
    if (this._samples.length > MAX_SAMPLES) this._samples.shift();

    const th = this._thresholds;
    const modelChanged = previous && previous.model && model && previous.model !== model;
    if (previous && previous.total >= th.kvPrevContextTokens && modelChanged && ratio < th.kvCacheHitRatioWarn) {
      this._kvBust = {
        previousModel: previous.model,
        model,
        previousTokens: previous.total,
        contextTokens: total,
        cacheHitPct: round1(ratio * 100),
      };
    } else {
      this._kvBust = null;
    }
  }

  _computeAlerts(getFileErrorCount) {
    const th = this._thresholds;
    const alerts = [];

    // 1) FILE_THRASH
    for (const [file, stats] of this._fileStats) {
      const events = (this._editEvents.get(file) ?? []).filter(
        (seq) => seq > this._stepIndex - th.fileCritWindowSteps,
      );
      this._editEvents.set(file, events);

      let errorCount = null;
      const candidateForCrit = events.length >= th.fileCritEdits && typeof getFileErrorCount === 'function';
      if (candidateForCrit) {
        try {
          const value = getFileErrorCount(file);
          if (typeof value === 'number' && Number.isFinite(value)) errorCount = Math.max(0, value);
        } catch {
          errorCount = null; // 探测失败按「无法确认」处理，不升级为 crit
        }
      }

      const previousErrors = this._prevFileErrors.get(file);
      const notDecreasing =
        errorCount !== null &&
        errorCount > 0 &&
        (previousErrors === undefined || errorCount >= previousErrors);

      if (candidateForCrit && notDecreasing) {
        alerts.push({
          code: 'FILE_THRASH',
          level: 'crit',
          message: `高频反复编辑：${file} 最近 ${th.fileCritWindowSteps} 步内改 ${events.length} 次，且仍有 ${errorCount} 个错误未消除`,
          file,
          stats: { reads: stats.reads, edits: stats.edits, recentEdits: events.length, errors: errorCount },
        });
        this._prevFileErrors.set(file, errorCount);
        continue;
      }
      if (candidateForCrit && errorCount !== null) {
        this._prevFileErrors.set(file, errorCount);
      }

      if (stats.reads >= th.fileReadWarn && stats.edits >= th.fileEditWarn) {
        alerts.push({
          code: 'FILE_THRASH',
          level: 'warn',
          message: `文件抖动：${file} 已读 ${stats.reads} 次 / 改 ${stats.edits} 次，建议先收敛再继续编辑`,
          file,
          stats: { reads: stats.reads, edits: stats.edits },
        });
      }
    }

    // 2) CACHE_SLOPE
    const samples = this._samples;
    const last = samples.length > 0 ? samples[samples.length - 1] : null;
    if (last) {
      const deltas = [];
      for (let i = 1; i < samples.length; i += 1) deltas.push(samples[i].total - samples[i - 1].total);
      const delta = deltas.length > 0 ? deltas[deltas.length - 1] : 0;

      let streak = 0;
      for (let i = deltas.length - 1; i >= 0; i -= 1) {
        if (deltas[i] >= th.cacheStreakDeltaWarn) streak += 1;
        else break;
      }

      if (last.total >= th.contextCritTokens) {
        alerts.push({
          code: 'CACHE_SLOPE',
          level: 'crit',
          message: `上下文已达 ${formatTokens(last.total)} tokens，超过硬阈值 ${formatTokens(th.contextCritTokens)}，必须压缩或换会话`,
          stats: { contextTokens: last.total, delta, turnCount: this._turnCount },
        });
      } else {
        const reasons = [];
        if (delta >= th.cacheStepDeltaWarn) {
          reasons.push(`单步增长 +${formatTokens(delta)} tokens（阈值 ${formatTokens(th.cacheStepDeltaWarn)}）`);
        }
        if (streak >= th.cacheStreakLength) {
          reasons.push(`连续 ${streak} 步每步增长 ≥${formatTokens(th.cacheStreakDeltaWarn)} tokens`);
        }
        if (last.total >= th.contextWarnTokens) {
          reasons.push(`上下文 ${formatTokens(last.total)} tokens 超过警戒线 ${formatTokens(th.contextWarnTokens)}`);
        }
        if (this._turnCount >= th.turnWarnCount) {
          reasons.push(`已进行 ${this._turnCount} 轮仍未收敛（阈值 ${th.turnWarnCount} 轮）`);
        }
        if (reasons.length > 0) {
          alerts.push({
            code: 'CACHE_SLOPE',
            level: 'warn',
            message: `上下文成本快速上升：${reasons.join('；')}`,
            stats: {
              contextTokens: last.total,
              delta,
              streak,
              turnCount: this._turnCount,
              reasons: reasons.length,
            },
          });
        }
      }
    }

    // 3) KV_CACHE_BUST（_kvBust 只对最新样本有效）
    if (this._kvBust) {
      const bust = this._kvBust;
      alerts.push({
        code: 'KV_CACHE_BUST',
        level: 'warn',
        message: `模型切换 ${bust.previousModel} → ${bust.model} 后缓存命中率仅 ${bust.cacheHitPct}%（<%${Math.round(
          th.kvCacheHitRatioWarn * 100,
        )}），前一步上下文 ${formatTokens(bust.previousTokens)} tokens，KV 缓存已被击穿`,
        stats: {
          previousModel: bust.previousModel,
          model: bust.model,
          previousTokens: bust.previousTokens,
          contextTokens: bust.contextTokens,
          cacheHitPct: bust.cacheHitPct,
        },
      });
    }

    const levelRank = { crit: 2, warn: 1 };
    alerts.sort((a, b) => {
      const rank = (levelRank[b.level] ?? 0) - (levelRank[a.level] ?? 0);
      if (rank !== 0) return rank;
      if (a.code !== b.code) return a.code < b.code ? -1 : 1;
      return (a.file ?? '') < (b.file ?? '') ? -1 : (a.file ?? '') > (b.file ?? '') ? 1 : 0;
    });
    return alerts;
  }

  _levelOf(alerts) {
    if (alerts.some((alert) => alert.level === 'crit')) return 'crit';
    if (alerts.some((alert) => alert.level === 'warn')) return 'warn';
    return 'ok';
  }

  _resetDerived() {
    this._identity = null;
    this._offset = 0;
    this._stepIndex = 0;
    this._turnCount = 0;
    this._lastModel = '';
    this._samples = [];
    this._fileStats = new Map();
    this._editEvents = new Map();
    this._prevFileErrors = new Map();
    this._kvBust = null;
    this._alerts = [];
    this._parseErrors = 0;
  }
}
