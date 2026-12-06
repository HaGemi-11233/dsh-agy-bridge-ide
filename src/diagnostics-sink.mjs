/**
 * diagnostics-sink.mjs
 * 把 VS Code 诊断（Diagnostics）压缩成一份供 Agent 消费的紧凑快照，并原子落盘到
 * <workspace>/.agents/ide-bridge/diagnostics.json。
 *
 * 零第三方运行时依赖：只 import node:fs / node:path 与本地 workspace-hygiene。
 * 不在顶层 import 'vscode'：宿主能力一律通过构造参数 `vscodeApi` 注入，便于纯 Node 离线测试。
 *
 * 快照 Schema（Compact JSON，schemaVersion: 1）：
 * {
 *   schemaVersion: 1,
 *   workspace: "<归一化绝对路径>",
 *   updatedAt: "<ISO-8601>",
 *   counts: { errors, warnings, errorFiles },
 *   files: [{ path: "<工作区相对 POSIX 路径>", items: [{ s:'E'|'W', l, c, src, code, msg }] }]
 * }
 *
 * 约定：
 * - l / c 为 1 基（编辑器习惯，0 基输入 +1），无范围信息时为 0。
 * - files[].path 为工作区相对 POSIX 路径，便于 Agent 直接拼命令。
 * - counts 与 files 始终一致（都基于「实际装进快照的条目」重算）。
 * - maxBytes 是序列化后 UTF-8 字节上限，超限时先丢尾部的 Warning、再丢尾部的 Error。
 *   极端小 maxBytes（连空快照都装不下）时做 best-effort 回退：返回空 files 的快照。
 */

import path from 'node:path';
import {
  atomicWriteFile,
  ensureIdeBridgeDir,
  IDE_BRIDGE_REL_DIR,
  resolveWorkspaceRoot,
} from './workspace-hygiene.mjs';

/** 快照文件名。 */
export const DIAGNOSTICS_FILE_NAME = 'diagnostics.json';

/** 快照在工作区内的相对路径。 */
export const DIAGNOSTICS_REL_PATH = `${IDE_BRIDGE_REL_DIR}/${DIAGNOSTICS_FILE_NAME}`;

/** 快照 Schema 版本。 */
export const DIAGNOSTICS_SCHEMA_VERSION = 1;

/** 默认压缩上限。 */
export const DEFAULT_SNAPSHOT_LIMITS = Object.freeze({
  maxErrors: 50,
  maxWarnings: 30,
  maxMsgLen: 240,
  maxBytes: 16384,
});

const EXCLUDED_SEGMENTS = new Set(['node_modules', 'dist', 'build', '.git']);
const EXCLUDED_PAIR = ['.agents', 'ide-bridge'];
const MAX_SOURCE_LEN = 40;
const MAX_CODE_LEN = 64;

function toPosix(p) {
  return p.split(path.sep).join('/').replace(/\\/g, '/');
}

function compareStrings(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function clampInt(value, fallback, min = 0) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.floor(value));
}

function truncate(value, max) {
  const str = String(value ?? '');
  if (!Number.isFinite(max) || max <= 0) return '';
  if (str.length <= max) return str;
  if (max === 1) return '…';
  return `${str.slice(0, max - 1)}…`;
}

function oneBased(value) {
  return Number.isInteger(value) && value >= 0 ? value + 1 : 0;
}

/** 把 vscode.Uri 或 `file:` URL 字符串还原为文件系统路径；无法识别返回 null。 */
function uriToFsPath(uriLike) {
  if (uriLike === null || uriLike === undefined) return null;

  if (typeof uriLike === 'string') {
    const raw = uriLike.trim();
    if (raw === '') return null;
    if (!raw.startsWith('file:')) return raw;
    let rest = raw.slice('file:'.length);
    if (rest.startsWith('//')) {
      const nextSlash = rest.indexOf('/', 2);
      const host = nextSlash === -1 ? rest.slice(2) : rest.slice(2, nextSlash);
      if (host && host.toLowerCase() !== 'localhost') return null;
      rest = nextSlash === -1 ? '/' : rest.slice(nextSlash);
    }
    try {
      rest = decodeURIComponent(rest);
    } catch {
      /* 保留原样 */
    }
    if (/^\/[a-zA-Z]:/.test(rest)) rest = rest.slice(1);
    return rest;
  }

  if (typeof uriLike === 'object') {
    if (typeof uriLike.fsPath === 'string' && uriLike.fsPath !== '') return uriLike.fsPath;
    if (typeof uriLike.scheme === 'string' && uriLike.scheme !== 'file') return null;
    if (typeof uriLike.path === 'string' && uriLike.path !== '') return uriLike.path;
    if (typeof uriLike.toString === 'function') {
      const str = uriLike.toString();
      if (str && str !== '[object Object]') return uriToFsPath(str);
    }
  }
  return null;
}

/** 计算工作区相对 POSIX 路径；不在工作区内返回 null。 */
function toWorkspaceRelative(workspaceRoot, fsPath) {
  const abs = path.isAbsolute(fsPath) ? path.resolve(fsPath) : path.resolve(workspaceRoot, fsPath);
  const rel = path.relative(workspaceRoot, abs);
  if (rel === '' || rel === '.') return null;
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return toPosix(rel);
}

function isExcludedRelative(relPosix) {
  const segments = relPosix.toLowerCase().split('/');
  if (segments.some((s) => EXCLUDED_SEGMENTS.has(s))) return true;
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (segments[i] === EXCLUDED_PAIR[0] && segments[i + 1] === EXCLUDED_PAIR[1]) return true;
  }
  return false;
}

function severityCode(severity) {
  if (typeof severity === 'number') {
    if (severity === 0) return 'E';
    if (severity === 1) return 'W';
    return null;
  }
  if (severity && typeof severity === 'object' && typeof severity.value === 'number') {
    return severityCode(severity.value);
  }
  if (typeof severity === 'string') {
    const s = severity.toLowerCase();
    if (s === 'error') return 'E';
    if (s === 'warning') return 'W';
  }
  return null;
}

function normalizeCode(code) {
  if (code === null || code === undefined) return '';
  if (typeof code === 'object') {
    if (code.value !== undefined) return truncate(code.value, MAX_CODE_LEN);
    return '';
  }
  return truncate(code, MAX_CODE_LEN);
}

function normalizeMessage(message) {
  return String(message ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildItem(diag, severity, maxMsgLen) {
  const start = diag && diag.range && diag.range.start ? diag.range.start : {};
  return {
    s: severity,
    l: oneBased(start.line),
    c: oneBased(start.character),
    src: truncate(String(diag?.source ?? '').trim(), MAX_SOURCE_LEN),
    code: normalizeCode(diag?.code),
    msg: truncate(normalizeMessage(diag?.message), maxMsgLen),
  };
}

/** 兼容 vscode 的 [Uri, Diagnostic[]][]、{uri, diagnostics}、以及扁平诊断对象。 */
function iterateDiagnosticEntries(entries) {
  const out = [];
  if (!Array.isArray(entries)) return out;
  for (const entry of entries) {
    if (!entry) continue;
    if (Array.isArray(entry)) {
      if (entry.length >= 2 && Array.isArray(entry[1])) {
        out.push({ uri: entry[0], diagnostics: entry[1] });
      }
      continue;
    }
    if (typeof entry === 'object' && Array.isArray(entry.diagnostics)) {
      out.push({ uri: entry.uri ?? entry.file ?? entry.path ?? entry.fileName, diagnostics: entry.diagnostics });
      continue;
    }
    if (typeof entry === 'object' && (entry.severity !== undefined || entry.message !== undefined)) {
      out.push({ uri: entry.uri ?? entry.file ?? entry.fileName ?? entry.path, diagnostics: [entry] });
    }
  }
  return out;
}

function compareItems(a, b) {
  return (
    compareStrings(a.s, b.s) ||
    a.l - b.l ||
    a.c - b.c ||
    compareStrings(a.src, b.src) ||
    compareStrings(a.code, b.code) ||
    compareStrings(a.msg, b.msg)
  );
}

function recount(files) {
  let errors = 0;
  let warnings = 0;
  const errorFiles = new Set();
  for (const file of files) {
    for (const item of file.items) {
      if (item.s === 'E') {
        errors += 1;
        errorFiles.add(file.path);
      } else {
        warnings += 1;
      }
    }
  }
  return { errors, warnings, errorFiles: errorFiles.size };
}

/* ------------------------------------------------------------------ *
 * 诊断分块（路由时多文件域自动强制分块）
 * ------------------------------------------------------------------ */

/** 分块默认上限：一次最多并发 3 个修复会话，再多调度收益小于上下文成本。 */
export const DEFAULT_DIAGNOSTICS_CHUNKS = Object.freeze({ maxChunks: 3 });

/** 单目录报错文件达到这个数就值得切分。 */
const SINGLE_DOMAIN_SPLIT_THRESHOLD = 4;

function normalizeRelativePath(value) {
  return String(value ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .trim();
}

/** 文件域 = 顶层目录；根目录下的散文件归 `root`。 */
function fileDomainOf(relativePath) {
  const slash = relativePath.indexOf('/');
  return slash > 0 ? relativePath.slice(0, slash) : 'root';
}

function domainLabelOf(domain) {
  return domain === 'root' ? 'root' : `${domain}/`;
}

function countSnapshotItems(items) {
  let errors = 0;
  let warnings = 0;
  for (const item of Array.isArray(items) ? items : []) {
    const severity = itemSeverityOf(item);
    if (severity === 'E') errors += 1;
    else if (severity === 'W') warnings += 1;
  }
  return { errors, warnings };
}

/** 快照里用 `s:'E'|'W'`；同时也容忍直接传入 vscode 风格的 `severity`（纯测试/兼容用）。 */
function itemSeverityOf(item) {
  if (!item || typeof item !== 'object') return '';
  if (item.s === 'E' || item.s === 'W') return item.s;
  const severity = item.severity;
  if (typeof severity === 'number') return severity === 0 ? 'E' : severity === 1 ? 'W' : '';
  if (typeof severity === 'string') {
    const lower = severity.toLowerCase();
    if (lower === 'error') return 'E';
    if (lower === 'warning') return 'W';
  }
  if (severity && typeof severity === 'object' && typeof severity.value === 'number') {
    return severity.value === 0 ? 'E' : severity.value === 1 ? 'W' : '';
  }
  return '';
}

function createChunkBin(files) {
  let errors = 0;
  let warnings = 0;
  for (const file of files) {
    errors += file.errors;
    warnings += file.warnings;
  }
  return { files, errors, warnings };
}

/** 二分切分：按错误数从大到小，逐个小步塞给当前更轻的一侧（LPT 近似均衡）。 */
function splitChunkFilesBalanced(files) {
  const ordered = [...files].sort(
    (a, b) => b.errors - a.errors || b.warnings - a.warnings || compareStrings(a.path, b.path),
  );
  const left = [];
  const right = [];
  let leftErrors = 0;
  let rightErrors = 0;
  let leftWarnings = 0;
  let rightWarnings = 0;

  for (const file of ordered) {
    const preferLeft = leftErrors < rightErrors || (leftErrors === rightErrors && leftWarnings <= rightWarnings);
    if (preferLeft) {
      left.push(file);
      leftErrors += file.errors;
      leftWarnings += file.warnings;
    } else {
      right.push(file);
      rightErrors += file.errors;
      rightWarnings += file.warnings;
    }
  }

  const bins = [];
  if (left.length > 0) bins.push(createChunkBin(left));
  if (right.length > 0) bins.push(createChunkBin(right));
  return bins;
}

/**
 * 把 `diagnostics.json` 快照切分成互不重叠的修复块（纯函数，可直接单测）。
 *
 * 规则：
 * - 只统计含 Error 的文件；一个 Error 都没有时退化为统计含 Warning 的文件；
 * - 文件域 = 顶层目录（`src/`、`tests/`、`scripts/`…），根目录散文件归 `root`；
 * - 文件数 <= 1，或只涉及 1 个文件域且文件数 < 4：返回 1 个块（不分块）；
 * - 涉及 >= 2 个文件域，或单目录报错文件 >= 4 个：按错误数均衡合并 / 切分为
 *   最多 `maxChunks`（默认 3）个块；`ownedFiles` 严格互不重叠；
 * - 返回按错误数从大到小排序，`chunk-1` 为底座块（扩展先派发它）。
 *
 * @param {object} snapshot `{ files: [{ path, items: [{ s: 'E'|'W' }] }] }`
 * @param {{ maxChunks?: number }} [options]
 * @returns {Array<{ chunkId: string, label: string, ownedFiles: string[], errors: number, warnings: number }>}
 */
export function partitionDiagnosticsIntoChunks(snapshot, options = {}) {
  const { maxChunks = 3 } = options ?? {};
  const limit = clampInt(maxChunks, DEFAULT_DIAGNOSTICS_CHUNKS.maxChunks, 1);

  // 同一路径去重合并，保证最终 ownedFiles 在任何输入下都不会重叠。
  const byPath = new Map();
  for (const file of Array.isArray(snapshot?.files) ? snapshot.files : []) {
    if (!file || typeof file !== 'object') continue;
    const filePath = normalizeRelativePath(file.path);
    if (filePath === '') continue;

    const counts = countSnapshotItems(file.items);
    const existing = byPath.get(filePath);
    if (existing) {
      existing.errors += counts.errors;
      existing.warnings += counts.warnings;
    } else {
      byPath.set(filePath, {
        path: filePath,
        domain: fileDomainOf(filePath),
        errors: counts.errors,
        warnings: counts.warnings,
      });
    }
  }

  const entries = [...byPath.values()].sort((a, b) => compareStrings(a.path, b.path));
  const hasErrors = entries.some((entry) => entry.errors > 0);
  const candidates = entries.filter((entry) => (hasErrors ? entry.errors > 0 : entry.warnings > 0));

  if (candidates.length === 0) {
    return [{ chunkId: 'chunk-1', label: 'all', ownedFiles: [], errors: 0, warnings: 0 }];
  }

  const groups = new Map();
  for (const entry of candidates) {
    if (!groups.has(entry.domain)) groups.set(entry.domain, { files: [], errors: 0, warnings: 0 });
    const group = groups.get(entry.domain);
    group.files.push(entry);
    group.errors += entry.errors;
    group.warnings += entry.warnings;
  }
  const groupList = [...groups.entries()]
    .sort((a, b) => compareStrings(a[0], b[0]))
    .map(([, group]) => group);
  const maxDomainFiles = groupList.reduce((most, group) => Math.max(most, group.files.length), 0);

  // 目标块数：多域时一域一块（域太多则合并）；单目录 >=4 文件时均衡切分。
  let target = 1;
  if (groups.size >= 2) target = Math.min(limit, groups.size);
  if (maxDomainFiles >= SINGLE_DOMAIN_SPLIT_THRESHOLD) {
    target = Math.max(target, Math.min(limit, candidates.length));
  }

  let bins;
  if (target <= 1) {
    bins = [createChunkBin(candidates)];
  } else if (groups.size >= target) {
    // 合并模式：按错误数把文件域压进 target 个块，避免单块过大。
    const orderedGroups = [...groupList].sort((a, b) => b.errors - a.errors || b.warnings - a.warnings);
    bins = Array.from({ length: target }, () => createChunkBin([]));
    for (const group of orderedGroups) {
      let best = bins[0];
      for (const bin of bins) {
        if (bin.errors < best.errors) {
          best = bin;
          continue;
        }
        if (bin.errors > best.errors) continue;
        if (bin.warnings < best.warnings) {
          best = bin;
          continue;
        }
        if (bin.warnings > best.warnings) continue;
        // 等错误、等警告时优先填空块，保证没有空块被留下。
        if (bin.files.length < best.files.length) best = bin;
      }
      best.files.push(...group.files);
      best.errors += group.errors;
      best.warnings += group.warnings;
    }
  } else {
    // 切分模式：先一域一块，再把错误最多的多文件块反复二分，直到达到 target。
    bins = groupList.map((group) => createChunkBin(group.files));
    while (bins.length < target) {
      let index = -1;
      for (let i = 0; i < bins.length; i += 1) {
        const bin = bins[i];
        if (bin.files.length < 2) continue;
        if (index === -1) {
          index = i;
          continue;
        }
        const best = bins[index];
        if (bin.errors > best.errors || (bin.errors === best.errors && bin.files.length > best.files.length)) {
          index = i;
        }
      }
      if (index === -1) break; // 全部块都只剩单文件，无法再切。
      bins.splice(index, 1, ...splitChunkFilesBalanced(bins[index].files));
    }
  }

  const finalized = bins
    .filter((bin) => bin.files.length > 0)
    .map((bin) => {
      const files = [...bin.files].sort((a, b) => compareStrings(a.path, b.path));
      const domains = [...new Set(files.map((file) => file.domain))].sort(compareStrings);
      return {
        label: domains.map(domainLabelOf).join(' + ') || 'all',
        ownedFiles: files.map((file) => file.path),
        errors: files.reduce((total, file) => total + file.errors, 0),
        warnings: files.reduce((total, file) => total + file.warnings, 0),
      };
    })
    .sort((a, b) => b.errors - a.errors || b.warnings - a.warnings || compareStrings(a.label, b.label));

  return finalized.map((bin, index) => ({
    chunkId: `chunk-${index + 1}`,
    label: bin.label,
    ownedFiles: bin.ownedFiles,
    errors: bin.errors,
    warnings: bin.warnings,
  }));
}

function byteLengthOf(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/**
 * 构建紧凑诊断快照对象（尚未序列化）。
 *
 * @param {object} options
 * @param {string} options.workspaceRoot 工作区根（必需）
 * @param {Array} [options.entries] vscode.languages.getDiagnostics() 的结果或等价结构
 * @param {number} [options.maxErrors=50]
 * @param {number} [options.maxWarnings=30]
 * @param {number} [options.maxMsgLen=240]
 * @param {number} [options.maxBytes=16384] 序列化后 UTF-8 字节上限（严格小于）
 * @param {string|Date} [options.updatedAt] 注入时间，默认当前时间（便于测试确定性）
 * @returns {object} 快照对象
 */
export function buildDiagnosticsSnapshot(options = {}) {
  const opts = options ?? {};
  if (typeof opts.workspaceRoot !== 'string' || opts.workspaceRoot.trim() === '') {
    throw new TypeError('buildDiagnosticsSnapshot: workspaceRoot 必须是非空字符串');
  }
  const workspaceRoot = resolveWorkspaceRoot(opts.workspaceRoot);

  const maxErrors = clampInt(opts.maxErrors, DEFAULT_SNAPSHOT_LIMITS.maxErrors);
  const maxWarnings = clampInt(opts.maxWarnings, DEFAULT_SNAPSHOT_LIMITS.maxWarnings);
  const maxMsgLen = clampInt(opts.maxMsgLen, DEFAULT_SNAPSHOT_LIMITS.maxMsgLen);
  const maxBytes = clampInt(opts.maxBytes, DEFAULT_SNAPSHOT_LIMITS.maxBytes, 1);

  const updatedAt =
    opts.updatedAt instanceof Date
      ? opts.updatedAt.toISOString()
      : typeof opts.updatedAt === 'string' && opts.updatedAt.trim() !== ''
        ? opts.updatedAt
        : new Date().toISOString();

  const errors = [];
  const warnings = [];

  for (const entry of iterateDiagnosticEntries(opts.entries)) {
    const fsPath = uriToFsPath(entry.uri);
    if (!fsPath) continue;
    const relPath = toWorkspaceRelative(workspaceRoot, fsPath);
    if (!relPath || isExcludedRelative(relPath)) continue;

    for (const diag of entry.diagnostics) {
      if (!diag || typeof diag !== 'object') continue;
      const severity = severityCode(diag.severity);
      if (!severity) continue;

      const item = buildItem(diag, severity, maxMsgLen);
      (severity === 'E' ? errors : warnings).push({ file: relPath, item });
    }
  }

  errors.sort((a, b) => compareStrings(a.file, b.file) || compareItems(a.item, b.item));
  warnings.sort((a, b) => compareStrings(a.file, b.file) || compareItems(a.item, b.item));

  // 先按条数上限裁剪，再按字节上限裁剪。
  let errorSlice = errors.slice(0, maxErrors);
  let warningSlice = warnings.slice(0, maxWarnings);

  const assemble = () => {
    const byFile = new Map();
    const push = (file, item) => {
      if (!byFile.has(file)) byFile.set(file, []);
      byFile.get(file).push(item);
    };
    for (const entry of errorSlice) push(entry.file, entry.item);
    for (const entry of warningSlice) push(entry.file, entry.item);

    const files = [...byFile.keys()].sort(compareStrings).map((filePath) => ({
      path: filePath,
      items: byFile.get(filePath).sort(compareItems),
    }));

    return {
      schemaVersion: DIAGNOSTICS_SCHEMA_VERSION,
      workspace: workspaceRoot,
      updatedAt,
      counts: recount(files),
      files,
    };
  };

  let snapshot = assemble();
  let guard = 0;
  while (byteLengthOf(snapshot) >= maxBytes) {
    guard += 1;
    if (guard > 10000) break; // 理论不可达，防呆。
    if (warningSlice.length > 0) {
      warningSlice.pop();
    } else if (errorSlice.length > 0) {
      errorSlice.pop();
    } else {
      break; // 空快照仍超限：best-effort 回退。
    }
    snapshot = assemble();
  }

  return snapshot;
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function normalizeDebounce(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

/**
 * 诊断收集器：监听 onDidChangeDiagnostics，防抖后采集并原子写入
 * <workspace>/.agents/ide-bridge/diagnostics.json。
 *
 * 用法：
 *   const sink = new DiagnosticsSink({ vscodeApi: vscode, workspaceRoot, onUpdate: s => ... });
 *   sink.start();
 *   ...
 *   sink.dispose();
 */
export class DiagnosticsSink {
  /**
   * @param {object} options
   * @param {object} options.vscodeApi 必需，至少提供 languages.getDiagnostics / languages.onDidChangeDiagnostics
   * @param {string} options.workspaceRoot 必需
   * @param {number} [options.debounceMs=1200]
   * @param {boolean} [options.enabled=true]
   * @param {(snapshot: object) => void} [options.onUpdate]
   * @param {(error: Error) => void} [options.onError]
   * @param {number} [options.maxErrors=50]
   * @param {number} [options.maxWarnings=30]
   * @param {number} [options.maxMsgLen=240]
   * @param {number} [options.maxBytes=16384]
   */
  constructor(options = {}) {
    const opts = options ?? {};
    const { vscodeApi } = opts;

    if (!vscodeApi || typeof vscodeApi !== 'object') {
      throw new TypeError('DiagnosticsSink: 需要注入 vscodeApi');
    }
    const languages = vscodeApi.languages;
    if (
      !languages ||
      typeof languages.getDiagnostics !== 'function' ||
      typeof languages.onDidChangeDiagnostics !== 'function'
    ) {
      throw new TypeError(
        'DiagnosticsSink: vscodeApi.languages 必须提供 getDiagnostics() 与 onDidChangeDiagnostics',
      );
    }
    if (typeof opts.workspaceRoot !== 'string' || opts.workspaceRoot.trim() === '') {
      throw new TypeError('DiagnosticsSink: workspaceRoot 必须是非空字符串');
    }

    this._vscode = vscodeApi;
    this._workspaceRoot = resolveWorkspaceRoot(opts.workspaceRoot);
    this._limits = {
      maxErrors: clampInt(opts.maxErrors, DEFAULT_SNAPSHOT_LIMITS.maxErrors),
      maxWarnings: clampInt(opts.maxWarnings, DEFAULT_SNAPSHOT_LIMITS.maxWarnings),
      maxMsgLen: clampInt(opts.maxMsgLen, DEFAULT_SNAPSHOT_LIMITS.maxMsgLen),
      maxBytes: clampInt(opts.maxBytes, DEFAULT_SNAPSHOT_LIMITS.maxBytes, 1),
    };
    this._debounceMs = normalizeDebounce(opts.debounceMs, 1200);
    this._enabled = opts.enabled !== false;
    this._onUpdate = typeof opts.onUpdate === 'function' ? opts.onUpdate : null;
    this._onError = typeof opts.onError === 'function' ? opts.onError : null;

    this._timer = null;
    this._subscription = null;
    this._started = false;
    this._disposed = false;
    this._latest = null;
    this._lastError = null;
    this._bridgeInfo = null;

    this._handleChange = () => {
      this._schedule();
    };
  }

  /** 工作区根（归一化绝对路径）。 */
  get workspaceRoot() {
    return this._workspaceRoot;
  }

  /** diagnostics.json 的绝对路径。 */
  get diagnosticsPath() {
    return path.join(this._workspaceRoot, '.agents', 'ide-bridge', DIAGNOSTICS_FILE_NAME);
  }

  /** 当前生效的压缩上限。 */
  get limits() {
    return { ...this._limits };
  }

  /** 是否启用。 */
  get enabled() {
    return this._enabled;
  }

  /**
   * 开始监听诊断变化（幂等）。enabled=false 时仍注册监听，但不会触发写入。
   * @returns {this}
   */
  start() {
    if (this._disposed) throw new Error('DiagnosticsSink 已 dispose，不能再次 start');
    if (this._started) return this;
    this._started = true;
    this._subscription = this._vscode.languages.onDidChangeDiagnostics(this._handleChange);
    return this;
  }

  /**
   * 立即采集并原子写入，返回快照对象。
   * @returns {object|null} 已 dispose 时返回最后一份快照，不写盘。
   */
  flushNow() {
    if (this._disposed) return this._latest;
    this._cancelTimer();

    const snapshot = this._collect();
    const { diagnosticsPath } = this._ensureBridge();
    atomicWriteFile(diagnosticsPath, JSON.stringify(snapshot));
    this._latest = snapshot;
    this._emitUpdate(snapshot);
    return snapshot;
  }

  /** 最近一次成功采集的快照（未采集过返回 null）。 */
  getLatestSnapshot() {
    return this._latest;
  }

  /** 最近一次被捕获的异常（用于不打断编辑器又便于排查）。 */
  getLastError() {
    return this._lastError;
  }

  /**
   * 动态更新选项。
   * @param {{ debounceMs?: number, enabled?: boolean, maxErrors?: number, maxWarnings?: number, maxMsgLen?: number, maxBytes?: number }} options
   * @returns {{ debounceMs: number, enabled: boolean } & object}
   */
  setOptions(options = {}) {
    const opts = options ?? {};
    if (hasOwn(opts, 'debounceMs')) this._debounceMs = normalizeDebounce(opts.debounceMs, this._debounceMs);
    if (hasOwn(opts, 'enabled')) {
      this._enabled = opts.enabled !== false;
      if (!this._enabled) this._cancelTimer();
    }
    if (hasOwn(opts, 'maxErrors')) this._limits.maxErrors = clampInt(opts.maxErrors, this._limits.maxErrors);
    if (hasOwn(opts, 'maxWarnings')) this._limits.maxWarnings = clampInt(opts.maxWarnings, this._limits.maxWarnings);
    if (hasOwn(opts, 'maxMsgLen')) this._limits.maxMsgLen = clampInt(opts.maxMsgLen, this._limits.maxMsgLen);
    if (hasOwn(opts, 'maxBytes')) this._limits.maxBytes = clampInt(opts.maxBytes, this._limits.maxBytes, 1);
    return { debounceMs: this._debounceMs, enabled: this._enabled, ...this._limits };
  }

  /** 停止监听并清理定时器（幂等）。 */
  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this._cancelTimer();
    try {
      this._subscription?.dispose?.();
    } catch (err) {
      this._lastError = err instanceof Error ? err : new Error(String(err));
    }
    this._subscription = null;
  }

  _collect() {
    const entries = this._vscode.languages.getDiagnostics();
    return buildDiagnosticsSnapshot({
      workspaceRoot: this._workspaceRoot,
      entries,
      ...this._limits,
    });
  }

  _ensureBridge() {
    if (this._bridgeInfo) return this._bridgeInfo;
    this._bridgeInfo = ensureIdeBridgeDir(this._workspaceRoot);
    return this._bridgeInfo;
  }

  _schedule() {
    if (this._disposed || !this._enabled) return;
    this._cancelTimer();
    this._timer = setTimeout(() => {
      this._timer = null;
      try {
        this.flushNow();
      } catch (err) {
        this._reportError(err);
      }
    }, this._debounceMs);
    // 不让未释放的定时器拖住宿主/测试进程退出。
    this._timer.unref?.();
  }

  _cancelTimer() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }

  _emitUpdate(snapshot) {
    if (!this._onUpdate) return;
    try {
      this._onUpdate(snapshot);
    } catch (err) {
      this._reportError(err);
    }
  }

  _reportError(err) {
    const error = err instanceof Error ? err : new Error(String(err));
    this._lastError = error;
    if (!this._onError) return;
    try {
      this._onError(error);
    } catch {
      /* onError 自身失败时不再递归 */
    }
  }
}
