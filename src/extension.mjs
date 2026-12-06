/**
 * src/extension.mjs — 扩展入口（VS Code / Antigravity IDE）
 *
 * 装配关系：
 *   BridgeProxy（桥 REST 客户端，持有密钥但永不外泄）
 *     ├─ StatusBarController（状态栏安静胶囊）
 *     └─ WebviewProvider（会话控制面，nonce+CSP，RPC 对齐 host-adapter）
 *   DiagnosticsSink（诊断 → .agents/ide-bridge/diagnostics.json）
 *   ThrashRadar（transcript 增量抖动雷达）
 *
 * 运行节律：
 *   每 3s 一次轻量轮询：findLatestActiveTranscript → radar.pollFile → 状态栏 + Webview 推送；
 *   Toast 仅在 `dshBridge.radar.enableToast === true` 且档位升级到 warn/crit 时弹出，且不阻塞。
 *
 * 零第三方运行时依赖：仅 Node 内置模块、同仓库 `./*.mjs` 与宿主注入的 `vscode`。
 */

import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';

import { BridgeProxy } from './bridge-proxy.mjs';
import {
  DiagnosticsSink,
  DIAGNOSTICS_REL_PATH,
  partitionDiagnosticsIntoChunks,
} from './diagnostics-sink.mjs';
import { ThrashRadar } from './thrash-radar.mjs';
import { StatusBarController } from './statusbar-controller.mjs';
import { WebviewProvider, VIEW_TYPE } from './webview-provider.mjs';
import {
  ESCALATION_REL_PATH,
  IDE_BRIDGE_REL_DIR,
  TRIAGE_RULES_MARKDOWN,
  assertPathInsideWorkspace,
  atomicWriteFile,
  ensureIdeBridgeDir,
  hasNewEscalation,
  installWorkspaceCodingRules,
  readEscalationSummary,
  resolveWorkspaceRoot as normalizeWorkspaceRoot,
} from './workspace-hygiene.mjs';
import { evaluateQuotaSyncGuard, findLatestActiveTranscript, listAllRootSessions } from './data-roots.mjs';
import {
  buildPureHandoffSnapshot,
  exportLedgerToFile,
  handoffRelativePath,
  parseTranscriptForLedger,
} from './ledger-exporter.mjs';

/* ------------------------------------------------------------------ *
 * 常量
 * ------------------------------------------------------------------ */

/** 轮询间隔：轻量（只读偏移量 + 少量 HTTP），3s 足够跟上人工操作节奏。 */
const POLL_INTERVAL_MS = 3000;

/** 配额缓存 TTL：配额变化慢，没必要每个心跳都打桥。 */
const QUOTA_TTL_MS = 15_000;

/** 过期配额缓存 TTL：后端异步探测完成后，状态栏要尽快刷出最新百分比。 */
const QUOTA_STALE_TTL_MS = 5_000;

/** 发现状态缓存 TTL：在线探测多打一次 HTTP，10s 一次足够。 */
const DISCOVERY_TTL_MS = 10_000;

/** 档位排序，用于判断「是否升级」。 */
const LEVEL_RANK = Object.freeze({ ok: 0, warn: 1, crit: 2 });

/** 命令 id（与 package.json contributes.commands 一一对应）。 */
const COMMAND = Object.freeze({
  FIX: 'dshBridge.fixDiagnosticsWithDsh',
  SNAPSHOT: 'dshBridge.handoffPureSnapshot',
  LEDGER: 'dshBridge.exportSessionLedger',
  DIFF: 'dshBridge.openChangedFilesDiff',
  RULES: 'dshBridge.initWorkspaceRules',
  QUICK: 'dshBridge.openQuickActions',
});

/**
 * 点击右下角状态栏要聚焦的侧栏容器（VS Code 由 package.json 的
 * `viewsContainers.activitybar.id` 自动生成该命令 id）。
 * 用内置命令而不是 QuickPick，避免屏幕中间弹窗打断心流。
 */
const STATUS_BAR_CLICK_COMMAND = 'workbench.view.extension.dsh-agy-bridge';

/** 一次「打开变更 Diff」最多开几个页签，避免瞬间刷屏。 */
const MAX_DIFF_TABS = 5;

/** `done` 在状态栏停留多久后自动回 `idle`（毫秒）。 */
const DSH_DONE_VISIBLE_MS = 15_000;

/** 派发后超过这么久仍无任何结论，就收回 spinner（避免永远转圈）。 */
const DSH_ACTIVITY_STALE_MS = 5 * 60_000;

/** 自动修复冷却：同一时段只自动派一次，避免诊断每变一次就打一次桥。 */
const AUTO_FIX_COOLDOWN_MS = 30_000;

/** 派发时没有 Error（只修 Warning）时，多久后按「无报错」收尾。 */
const DSH_DONE_FALLBACK_MS = 60_000;

/** 当前运行态（模块级，供 deactivate 与命令闭包访问）。 */
let RT = null;

/* ------------------------------------------------------------------ *
 * 通用小工具
 * ------------------------------------------------------------------ */

function logError(error) {
  const message = error instanceof Error ? error.message : String(error);
  try {
    // 扩展输出通道未必存在，退化为 console；绝不因日志失败而中断控制流。
    console.error('[dsh-agy-bridge-ide]', message);
  } catch {
    /* 忽略 */
  }
}

function showInfo(message) {
  try {
    void vscode.window.showInformationMessage(message);
  } catch (error) {
    logError(error);
  }
}

function showWarn(message) {
  try {
    void vscode.window.showWarningMessage(message);
  } catch (error) {
    logError(error);
  }
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function truncate(text, max) {
  const value = String(text ?? '');
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function normalizeLevel(level) {
  const value = String(level || '').toLowerCase();
  if (value === 'crit' || value === 'critical' || value === 'error') return 'crit';
  if (value === 'warn' || value === 'warning') return 'warn';
  return 'ok';
}

/** 路径比较键：正斜杠 + 小写。 */
function pathKeyOf(value) {
  return String(value ?? '')
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .trim()
    .toLowerCase();
}

function baseNameOf(key) {
  const index = key.lastIndexOf('/');
  return index === -1 ? key : key.slice(index + 1);
}

/* ------------------------------------------------------------------ *
 * DeepSeek 后台活动态（状态栏「谁在干活」的唯一可信来源）
 * ------------------------------------------------------------------ */

/** 与 StatusBarController 共用的活动态取值。 */
const ACTIVITY_STATES = new Set(['idle', 'running', 'done', 'escalated']);

/** 收敛外部/内部传入的活动态，非法值一律按 idle 处理。 */
function normalizeDshActivity(activity) {
  if (!activity || typeof activity !== 'object') return { state: 'idle' };
  const state = ACTIVITY_STATES.has(activity.state) ? activity.state : 'idle';
  if (state === 'idle') return { state };

  const normalized = { state };
  if (typeof activity.label === 'string' && activity.label.trim() !== '') {
    normalized.label = activity.label.trim();
  }
  if (Number.isFinite(activity.changedFiles)) {
    normalized.changedFiles = Math.max(0, Math.round(activity.changedFiles));
  }
  if (Number.isFinite(activity.errorCount)) {
    normalized.errorCount = Math.max(0, Math.round(activity.errorCount));
  }
  return normalized;
}

/** 错误指纹：文件 + 行 + 消息。只用于判断「是不是同一批报错」，不上报。 */
function fingerprintDiagnostics(snapshot) {
  const files = Array.isArray(snapshot?.files) ? snapshot.files : [];
  const parts = [];
  for (const file of files) {
    const filePath = typeof file?.path === 'string' ? file.path : '';
    const items = Array.isArray(file?.items) ? file.items : [];
    const errors = items.filter((item) => item && item.s === 'E');
    if (!filePath || errors.length === 0) continue;
    parts.push(`${filePath}:${errors.map((item) => `${item.l}:${item.msg}`).join(',')}`);
  }
  return parts.join('|');
}

/** 读取当前《升级摘要》；读不到（无工作区 / 权限问题）时返回 null，不打断心跳。 */
function readEscalation(rt) {
  if (!rt?.workspaceRoot) return null;
  try {
    return readEscalationSummary(rt.workspaceRoot);
  } catch (error) {
    logError(error);
    return null;
  }
}

/** 当前诊断快照里的 Error 条数（缓存在 sink 里的最近一份）。 */
function currentErrorCount(rt) {
  const snapshot = rt?.sink?.getLatestSnapshot?.() ?? null;
  return Number(snapshot?.counts?.errors) || 0;
}

/** 用最近一次轮询的数据重绘状态栏（派发/完成时立刻刷新，不必等下一个心跳）。 */
function refreshStatusBar(rt) {
  if (!rt?.statusBar) return;
  try {
    rt.statusBar.update({
      quota: rt.lastQuota,
      quotaGuard: rt.lastGuard,
      radarState: rt.lastRadarState,
      activeSession: rt.activeSession,
      discovery: rt.lastDiscovery,
      dshActivity: rt.dshActivity ?? { state: 'idle' },
    });
  } catch (error) {
    logError(error);
  }
}

/**
 * 切换 DeepSeek 活动态并立刻刷新状态栏。
 * `done` 只停留 15 秒，随后自动回 `idle`；期间若又有新状态则以最新一次为准。
 */
function setDshActivity(rt, next) {
  if (!rt || rt.disposed) return;
  rt.dshActivitySeq = (rt.dshActivitySeq || 0) + 1;
  const seq = rt.dshActivitySeq;

  if (rt.dshActivityTimer) {
    clearTimeout(rt.dshActivityTimer);
    rt.dshActivityTimer = null;
  }

  rt.dshActivity = normalizeDshActivity(next);
  refreshStatusBar(rt);

  if (rt.dshActivity.state === 'done') {
    rt.dshActivityTimer = setTimeout(() => {
      if (rt.disposed || rt.dshActivitySeq !== seq) return;
      rt.dshActivityTimer = null;
      rt.dshActivity = { state: 'idle' };
      refreshStatusBar(rt);
    }, DSH_DONE_VISIBLE_MS);
    if (typeof rt.dshActivityTimer.unref === 'function') rt.dshActivityTimer.unref();
  }
}

/**
 * 每次轮询检查派发结果：
 * - escalation.md 有派发后的新写入 → escalated（DeepSeek 已停手，等 Main Agent 拍板）；
 * - 原本有报错、现在归零 → done（停留 15 秒）；
 * - 5 分钟无结论 → 收回 spinner，避免状态栏永远转圈。
 */
function trackDshDispatch(rt) {
  const dispatch = rt?.dshDispatch;
  if (!dispatch) return;

  const escalation = readEscalation(rt);
  if (escalation && hasNewEscalation(dispatch.escalationBaseline, escalation)) {
    rt.escalationUnreadSignature = escalation.signature;
    rt.dshDispatch = null;
    setDshActivity(rt, { state: 'escalated' });
    return;
  }

  if (rt.dshActivity?.state !== 'running') return;

  const errors = currentErrorCount(rt);
  const elapsed = Date.now() - dispatch.at;
  const cleared = errors === 0 && (dispatch.errorsBefore > 0 || elapsed >= DSH_DONE_FALLBACK_MS);
  if (cleared) {
    rt.dshDispatch = null;
    setDshActivity(rt, {
      state: 'done',
      label:
        dispatch.errorsBefore > 0
          ? `DeepSeek 已修好 ${dispatch.errorsBefore} 个报错`
          : 'DeepSeek 已处理完当前诊断',
      errorCount: 0,
    });
    return;
  }

  if (elapsed > DSH_ACTIVITY_STALE_MS) {
    rt.dshDispatch = null;
    setDshActivity(rt, { state: 'idle' });
  }
}

/**
 * 可选自动路由：诊断稳定后出现新的 Error、桥在线、当前不在派发中，
 * 且距上次自动派发超过 30 秒时，静默交给后台 DeepSeek 分诊。
 * 自动触发不弹 Info 弹窗，反馈全部落在状态栏的「DeepSeek 处理中…」。
 */
function maybeAutoFix(rt, snapshot) {
  if (!rt || rt.disposed || !rt.settings?.autoFixEnabled) return;
  if (rt.dispatchSuppressed) return; // 正在手动派发：flushNow 的回调不得再派一份
  if (!rt.workspaceRoot) return;
  // 本机桥离线时完全静默跳过：不排队、不弹任何警告，等心跳探测到在线再自动分流。
  if (rt.lastDiscovery?.online !== true) return;

  const errors = Number(snapshot?.counts?.errors) || 0;
  if (errors === 0) {
    rt.autoFixFingerprint = '';
    return;
  }

  const fingerprint = fingerprintDiagnostics(snapshot);
  if (!fingerprint || fingerprint === rt.autoFixFingerprint) return;
  if (rt.dshActivity?.state === 'running') return;

  const wait = AUTO_FIX_COOLDOWN_MS - (Date.now() - (rt.lastAutoFixAt || 0));
  if (wait > 0) {
    if (rt.autoFixTimer) return; // 已在排队，落定后会读最新快照重判。
    rt.autoFixTimer = setTimeout(() => {
      rt.autoFixTimer = null;
      maybeAutoFix(rt, rt.sink?.getLatestSnapshot?.() ?? null);
    }, wait);
    if (typeof rt.autoFixTimer.unref === 'function') rt.autoFixTimer.unref();
    return;
  }

  rt.autoFixFingerprint = fingerprint;
  rt.lastAutoFixAt = Date.now();
  void commandFixDiagnostics({ auto: true });
}

/** 读取当前工作区根；没有工作区时返回空串（扩展仍可使用只读能力）。 */
function readWorkspaceRoot() {
  try {
    const folders = vscode.workspace?.workspaceFolders;
    const first = Array.isArray(folders) && folders.length > 0 ? folders[0] : null;
    const fsPath = first?.uri?.fsPath;
    if (!fsPath) return '';
    return normalizeWorkspaceRoot(fsPath);
  } catch (error) {
    logError(error);
    return '';
  }
}

/** 读取全部 `dshBridge.*` 配置并做范围收敛。 */
function readSettings() {
  const config = vscode.workspace.getConfiguration('dshBridge');
  const getString = (key, fallback) => {
    const value = config.get(key);
    return typeof value === 'string' ? value : fallback;
  };
  const getBoolean = (key, fallback) => {
    const value = config.get(key);
    return typeof value === 'boolean' ? value : fallback;
  };
  const getNumber = (key, fallback) => {
    const value = config.get(key);
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  };

  return {
    discoveryFile: getString('discoveryFile', '').trim(),
    diagnosticsEnabled: getBoolean('diagnostics.enabled', true),
    diagnosticsDebounceMs: clamp(getNumber('diagnostics.debounceMs', 1200), 300, 5000),
    radarEnabled: getBoolean('radar.enabled', true),
    radarToast: getBoolean('radar.enableToast', false),
    radarContextWarnTokens: Math.max(1000, getNumber('radar.contextWarnTokens', 120_000)),
    autoFixEnabled: getBoolean('autoFix.enabled', true),
  };
}

/* ------------------------------------------------------------------ *
 * 诊断 → 雷达 的错误计数桥
 * ------------------------------------------------------------------ */

/**
 * 把诊断快照转成 `(filePath) => 错误数`。
 * 雷达里的文件路径可能来自工具参数（绝对/相对/仅文件名都可能），故做三级匹配：
 * 精确 → 同名文件 → 互为后缀。
 */
function buildErrorCounter(snapshot) {
  const entries = [];
  for (const file of Array.isArray(snapshot?.files) ? snapshot.files : []) {
    const relPath = typeof file?.path === 'string' ? file.path : '';
    if (!relPath) continue;
    const items = Array.isArray(file.items) ? file.items : [];
    const errors = items.filter((item) => item && item.s === 'E').length;
    const key = pathKeyOf(relPath);
    entries.push({ key, base: baseNameOf(key), errors });
  }

  return (filePath) => {
    const key = pathKeyOf(filePath);
    if (!key || entries.length === 0) return 0;

    for (const entry of entries) if (entry.key === key) return entry.errors;

    const base = baseNameOf(key);
    for (const entry of entries) if (entry.base === base) return entry.errors;

    for (const entry of entries) {
      if (entry.key && (key.endsWith(entry.key) || entry.key.endsWith(key))) return entry.errors;
    }
    return 0;
  };
}

/* ------------------------------------------------------------------ *
 * 会话定位
 * ------------------------------------------------------------------ */

async function findSessionById(conversationId) {
  const id = String(conversationId || '').trim();
  if (!id) return null;
  try {
    const sessions = await listAllRootSessions({ limit: 200 });
    return (Array.isArray(sessions) ? sessions : []).find((session) => session?.conversationId === id) || null;
  } catch (error) {
    logError(error);
    return null;
  }
}

/** 打开工作区内的文件并跳到指定行（1 基）。 */
async function openFileAt(absPath, line = 1) {
  try {
    const uri = vscode.Uri.file(absPath);
    const options = { preview: false };
    if (typeof vscode.Range === 'function' && typeof vscode.Position === 'function') {
      const position = new vscode.Position(Math.max(0, line - 1), 0);
      options.selection = new vscode.Range(position, position);
    }
    await vscode.window.showTextDocument(uri, options);
  } catch (error) {
    logError(error);
  }
}

/* ------------------------------------------------------------------ *
 * 命令实现
 * ------------------------------------------------------------------ */

/** 从 create-session 返回值里取会话 id（兼容三种字段名）。 */
function sessionIdOf(result) {
  return String(result?.conversationId || result?.sessionId || result?.id || '');
}

/** 分块会话标题：带上块序号与文件域，侧栏里一眼能认。 */
function chunkSessionTitle(auto, chunk, index, total) {
  const prefix = auto ? 'DeepSeek 自动分块' : 'DeepSeek 分块修错';
  return `${prefix} ${index}/${total} · ${truncate(chunk.label, 40)}`;
}

/**
 * 分块专属 Triage & Escalate prompt：显式列出本块独占 ownedFiles，
 * 严禁修改清单外文件；Critical 停手写 `.agents/ide-bridge/escalation.md`。
 */
function buildChunkFixPrompt(chunk, index, total) {
  const ownedFiles =
    chunk.ownedFiles.length > 0
      ? chunk.ownedFiles.map((filePath) => `- ${filePath}`).join(String.fromCharCode(10))
      : '- （本块没有独立文件，只按快照收敛本块诊断）';
  return [
    `请修复当前 IDE 工作区里的编译/类型诊断（并发分块模式，本块为第 ${index}/${total} 块）。`,
    '',
    '零税约定：不要索要诊断正文；直接读取工作区文件与诊断快照。',
    `诊断快照: ${DIAGNOSTICS_REL_PATH}（紧凑 schema，含 files[].items[]）`,
    `本块规模: E${chunk.errors} / W${chunk.warnings}，独占 ${chunk.ownedFiles.length} 个文件（文件域: ${chunk.label}）。`,
    '',
    '本块独占文件（ownedFiles）：',
    ownedFiles,
    '',
    '边界约束：只允许修改上面清单里的文件；清单之外的文件一律不改、不新建、不删除。',
    '如果判断必须改动清单外的文件或公共接口，视为 Critical：立刻停手，不要越界修改。',
    '',
    TRIAGE_RULES_MARKDOWN,
    '',
    `Critical 停手时：把不超过 10 行的《升级摘要》覆写进 ${ESCALATION_REL_PATH}，回复里只说明「已升级 + 一句话摘要」，等待 Main Agent 拍板。`,
    'Trivial 的执行顺序：读快照定位 → 读本块清单内源码 → 最小改动 → 逐文件验证 → 汇报「修了什么 / 怎么验的 / 残余风险」。',
  ].join(String.fromCharCode(10));
}

/**
 * 派发给后台 DeepSeek：Trivial 直接修，Critical 停手写《升级摘要》。
 * 只传「诊断文件位置 + 规模」，正文留在工作区文件里——这是「零税」的核心。
 * `payload.auto === true` 表示自动路由触发：不弹 Info/Warn，反馈只看状态栏。
 */
async function commandFixDiagnostics(payload = {}) {
  const rt = RT;
  if (!rt) return;
  const auto = payload?.auto === true;

  if (!rt.workspaceRoot) {
    if (!auto) showWarn('DSH Bridge: 请先打开一个工作区文件夹，再派发诊断修复。');
    return;
  }

  let snapshot = null;
  if (rt.sink) {
    // flushNow 会触发 sink.onUpdate → maybeAutoFix；此刻还没进入「派发中」，
    // 必须屏蔽，否则一次点击会在自动路由下再派一份。
    rt.dispatchSuppressed = true;
    try {
      snapshot = rt.sink.flushNow();
    } catch (error) {
      logError(error);
      snapshot = rt.sink.getLatestSnapshot();
    } finally {
      rt.dispatchSuppressed = false;
    }
  }

  const counts = snapshot?.counts && typeof snapshot.counts === 'object' ? snapshot.counts : {};
  const errors = Number(counts.errors) || 0;
  const warnings = Number(counts.warnings) || 0;
  const errorFiles = Number(counts.errorFiles) || 0;

  if (errors === 0 && warnings === 0) {
    if (!auto) showInfo('DSH Bridge: 当前工作区没有需要修复的诊断。');
    return;
  }

  const prompt = [
    '请修复当前 IDE 工作区里的编译/类型诊断。先分诊，再决定「直接修」还是「停手升级」。',
    '',
    '零税约定：不要索要诊断正文；直接读取工作区文件与诊断快照。',
    `诊断快照: ${DIAGNOSTICS_REL_PATH}（紧凑 schema，含 files[].items[]）`,
    `规模: E${errors} / W${warnings}，涉及 ${errorFiles} 个文件。`,
    '',
    TRIAGE_RULES_MARKDOWN,
    '',
    'Trivial 的执行顺序：读快照定位 → 读对应源码 → 最小改动 → 逐文件验证 → 汇报「修了什么 / 怎么验的 / 残余风险」。',
  ].join('\n');

  const chunks = partitionDiagnosticsIntoChunks(snapshot, { maxChunks: 3 });

  // 记录派发前的《升级摘要》签名：之后只要内容变了，就说明 DeepSeek 停手升级了。
  const escalationBefore = readEscalation(rt);
  const escalationBaseline = escalationBefore?.exists ? escalationBefore.signature : '';

  // 先进入「派发中」：状态栏立刻给反馈，同时天然挡住自动路由的重复派发。
  rt.dshDispatch = { at: Date.now(), errorsBefore: errors, escalationBaseline };
  const chunked = chunks.length > 1;
  setDshActivity(rt, {
    state: 'running',
    label: chunked
      ? `DeepSeek 并发分块修 ${errors} 个报错 (${chunks.length} 块)`
      : `DeepSeek 正在分诊/修 ${errors} 个报错`,
    errorCount: errors,
  });

  try {
    // 单块：沿用原单会话派发路径。
    if (!chunked) {
      const result = await rt.proxy.createSession({
        cwd: rt.workspaceRoot,
        title: auto ? 'DeepSeek 自动分诊' : 'DeepSeek 后台修错',
        prompt,
      });
      const id = sessionIdOf(result);

      if (!auto) {
        showInfo(
          `DSH Bridge: 已交给后台 DeepSeek（E${errors} / W${warnings}）${
            id ? `，会话 ${id.slice(0, 8)}` : ''
          }。0 AGY 额度。`,
        );
      }
      if (!id) logError(new Error(`create-session 未返回会话 id：${truncate(JSON.stringify(result), 300)}`));
      return;
    }

    // 多块：先派发第 1 块，确保底座工作区注册就绪，再并发派发其余块。
    const ids = [];
    const first = chunks[0];
    const firstResult = await rt.proxy.createSession({
      cwd: rt.workspaceRoot,
      title: chunkSessionTitle(auto, first, 1, chunks.length),
      prompt: buildChunkFixPrompt(first, 1, chunks.length),
    });
    ids.push(sessionIdOf(firstResult));

    const settled = await Promise.allSettled(
      chunks.slice(1).map((chunk, offset) =>
        rt.proxy.createSession({
          cwd: rt.workspaceRoot,
          title: chunkSessionTitle(auto, chunk, offset + 2, chunks.length),
          prompt: buildChunkFixPrompt(chunk, offset + 2, chunks.length),
        }),
      ),
    );

    let failed = 0;
    for (const outcome of settled) {
      if (outcome.status === 'fulfilled') {
        ids.push(sessionIdOf(outcome.value));
        continue;
      }
      failed += 1;
      logError(outcome.reason);
    }

    const started = ids.filter((id) => id !== '').length;
    if (!auto) {
      showInfo(
        `DSH Bridge: 已并发交给后台 DeepSeek ${started} 个分块会话（E${errors} / W${warnings}，共 ${chunks.length} 块）。0 AGY 额度。`,
      );
      if (failed > 0) {
        showWarn(
          `DSH Bridge: ${failed} 个分块会话未能派发，诊断快照已写入 ${DIAGNOSTICS_REL_PATH}，等桥恢复后再试一次。`,
        );
      }
    }
    if (started === 0) logError(new Error('create-session 未返回任何会话 id（分块派发）'));
  } catch (error) {
    rt.dshDispatch = null;
    setDshActivity(rt, { state: 'idle' });
    if (!auto) {
      showWarn(
        `DSH Bridge: 没能派给 DeepSeek —— ${error?.message || error}。诊断快照已写入 ${DIAGNOSTICS_REL_PATH}，` +
          '等桥恢复后再试一次。',
      );
    }
    logError(error);
  }
}

/** 433B 纯原文换仓快照：零模型改写，落盘 + 交接指令进剪贴板。 */
async function commandHandoffSnapshot(payload = {}) {
  const rt = RT;
  if (!rt) return;
  if (!rt.workspaceRoot) {
    showWarn('DSH Bridge: 请先打开一个工作区文件夹。');
    return;
  }

  const active = payload?.conversationId
    ? await findSessionById(payload.conversationId)
    : await rt.findActive();

  if (!active || !active.transcriptPath) {
    showWarn('DSH Bridge: 未找到活跃的 AGY 会话 transcript，暂时没有可切片的原文。');
    return;
  }

  try {
    const handoff = buildPureHandoffSnapshot({
      transcriptPath: active.transcriptPath,
      workspaceRoot: rt.workspaceRoot,
      diagnosticsSnapshot: rt.sink?.getLatestSnapshot?.() ?? null,
      conversationId: active.conversationId || '',
    });

    // 越界校验先于写盘：UNC / 跨盘符 / .. 一律拒绝。
    const absPath = assertPathInsideWorkspace(rt.workspaceRoot, handoffRelativePath(handoff.filename));
    ensureIdeBridgeDir(rt.workspaceRoot);
    atomicWriteFile(absPath, handoff.markdown);

    let copied = false;
    try {
      if (vscode.env?.clipboard?.writeText) {
        await vscode.env.clipboard.writeText(handoff.clipboardPrompt);
        copied = true;
      }
    } catch (error) {
      logError(error);
    }

    showInfo(
      `DSH Bridge: 已生成 ${handoff.filename}（${handoff.byteLength} B）${
        copied ? '，交接指令已复制到剪贴板' : ''
      }。`,
    );
  } catch (error) {
    showWarn(`DSH Bridge: 生成快照失败 —— ${error?.message || error}`);
    logError(error);
  }
}

/** 活跃会话 Token 火焰账单：Markdown 落盘并打开。 */
async function commandExportLedger(payload = {}) {
  const rt = RT;
  if (!rt) return;
  if (!rt.workspaceRoot) {
    showWarn('DSH Bridge: 请先打开一个工作区文件夹。');
    return;
  }

  const active = payload?.conversationId
    ? await findSessionById(payload.conversationId)
    : await rt.findActive();

  if (!active || !active.transcriptPath) {
    showWarn('DSH Bridge: 未找到活跃的 AGY 会话 transcript。');
    return;
  }

  try {
    const shortId = String(active.conversationId || 'unknown').slice(0, 8);
    const relPath = `${IDE_BRIDGE_REL_DIR}/ledger-${shortId}.md`;
    const absPath = assertPathInsideWorkspace(rt.workspaceRoot, relPath);
    ensureIdeBridgeDir(rt.workspaceRoot);

    const { outputPath, parsed } = exportLedgerToFile({
      transcriptPath: active.transcriptPath,
      outputPath: absPath,
      meta: {
        conversationId: active.conversationId || '',
        sourceApp: active.sourceApp || '',
        workspace: active.workspace || '',
        workspaceRoot: rt.workspaceRoot,
        title: active.title || '',
      },
    });

    const totals = parsed?.totals || {};
    showInfo(
      `DSH Bridge: 账单已导出（${Number(totals.turnCount) || 0} 轮 / ${
        Number(totals.stepCount) || 0
      } 步，缓存命中 ${Math.round(Number(totals.cacheHitPct) || 0)}%）。`,
    );
    await openFileAt(outputPath, 1);
  } catch (error) {
    showWarn(`DSH Bridge: 导出账单失败 —— ${error?.message || error}`);
    logError(error);
  }
}

/** 收集变更文件：优先 Git 扩展工作区改动，回退到会话 transcript 的 modifiedFiles。 */
async function collectChangedFiles(rt) {
  // 1) Git 扩展 API（最准确：真实工作树改动）。
  try {
    const gitExtension = vscode.extensions?.getExtension?.('vscode.git');
    if (gitExtension) {
      const exports = gitExtension.isActive ? gitExtension.exports : await gitExtension.activate();
      const api = exports?.getAPI?.(1);
      const repository = api?.repositories?.[0];
      const state = repository?.state;
      const changes = [
        ...(Array.isArray(state?.workingTreeChanges) ? state.workingTreeChanges : []),
        ...(Array.isArray(state?.indexChanges) ? state.indexChanges : []),
      ];
      const uris = changes.map((change) => change?.uri).filter((uri) => uri && uri.fsPath);
      if (uris.length > 0) {
        const seen = new Set();
        const unique = [];
        for (const uri of uris) {
          const key = pathKeyOf(uri.fsPath);
          if (seen.has(key)) continue;
          seen.add(key);
          unique.push(uri);
        }
        return unique;
      }
    }
  } catch (error) {
    logError(error); // Git 扩展不可用不是错误路径，继续回退。
  }

  // 2) 回退：最近会话里被工具写过的文件（过滤到工作区内且真实存在）。
  const active = await rt.findActive();
  if (!active?.transcriptPath) return [];
  try {
    const raw = fs.readFileSync(active.transcriptPath, 'utf8');
    const parsed = parseTranscriptForLedger(raw, {
      conversationId: active.conversationId || '',
      workspaceRoot: rt.workspaceRoot,
    });

    const uris = [];
    const seen = new Set();
    for (const relPath of Array.isArray(parsed?.modifiedFiles) ? parsed.modifiedFiles : []) {
      let absPath;
      try {
        absPath = assertPathInsideWorkspace(rt.workspaceRoot, relPath);
      } catch {
        continue; // 越界路径直接丢弃。
      }
      if (seen.has(absPath) || !fs.existsSync(absPath)) continue;
      seen.add(absPath);
      uris.push(vscode.Uri.file(absPath));
    }
    return uris;
  } catch (error) {
    logError(error);
    return [];
  }
}

/** 打开变更文件 Git Diff（HEAD ↔ 工作树），最多 MAX_DIFF_TABS 个。 */
async function commandOpenChangedFilesDiff(payload = {}) {
  const rt = RT;
  if (!rt) return;
  if (!rt.workspaceRoot) {
    showWarn('DSH Bridge: 请先打开一个工作区文件夹。');
    return;
  }

  const uris = await collectChangedFiles(rt);
  if (uris.length === 0) {
    showInfo('DSH Bridge: 没有检测到变更文件。');
    return;
  }

  const targets = uris.slice(0, MAX_DIFF_TABS);
  let opened = 0;

  for (const uri of targets) {
    try {
      const left = uri.with({
        scheme: 'git',
        query: JSON.stringify({ path: uri.fsPath, ref: 'HEAD' }),
      });
      await vscode.commands.executeCommand(
        'vscode.diff',
        left,
        uri,
        `HEAD ↔ ${path.basename(uri.fsPath)}`,
      );
      opened += 1;
    } catch (error) {
      // 未纳入版本控制的文件无法出 Diff：退回普通打开，至少能看内容。
      try {
        await vscode.commands.executeCommand('vscode.open', uri);
        opened += 1;
      } catch (openError) {
        logError(error);
        logError(openError);
      }
    }
  }

  if (opened === 0) {
    showWarn('DSH Bridge: 无法打开 Diff（Git 扩展不可用？）。');
  } else if (uris.length > targets.length) {
    showInfo(`DSH Bridge: 已打开 ${opened} 个 Diff，另有 ${uris.length - targets.length} 个变更未展开。`);
  }
}

/** 注入编码协作规范（四阶分层 + Triage/Escalate，.agents/rules/dsh-ide-coding.md）。 */
async function commandInitWorkspaceRules() {
  const rt = RT;
  if (!rt) return;
  if (!rt.workspaceRoot) {
    showWarn('DSH Bridge: 请先打开一个工作区文件夹。');
    return;
  }

  try {
    ensureIdeBridgeDir(rt.workspaceRoot);
    const result = installWorkspaceCodingRules(rt.workspaceRoot);
    showInfo(
      result.created
        ? 'DSH Bridge: 已写入 DeepSeek 自动分工规则（四阶分层 + 报错分诊）到 .agents/rules/dsh-ide-coding.md。'
        : 'DSH Bridge: 分工规则已存在，保留项目现有内容不做覆盖。',
    );
    await openFileAt(result.path, 1);
  } catch (error) {
    showWarn(`DSH Bridge: 写入规则失败 —— ${error?.message || error}`);
    logError(error);
  }
}

/** QuickPick 内部动作：复制《升级摘要》。不新增命令 id，只在这个菜单里可达。 */
const ACTION_COPY_ESCALATION = '__dshBridge.copyEscalation';

/** 复制 DeepSeek 的《升级摘要》到剪贴板（交 Main Agent 拍板），并标记已读。 */
async function commandCopyEscalationSummary() {
  const rt = RT;
  if (!rt) return;
  if (!rt.workspaceRoot) {
    showWarn('DSH Bridge: 请先打开一个工作区文件夹。');
    return;
  }

  const escalation = readEscalation(rt);
  if (!escalation?.exists) {
    showInfo('DSH Bridge: 当前没有待处理的升级摘要。');
    return;
  }

  try {
    const text = escalation.text.trim();
    if (text === '') {
      showWarn('DSH Bridge: 升级摘要还是空的，等 DeepSeek 写完再复制。');
      return;
    }
    if (!vscode.env?.clipboard?.writeText) throw new Error('当前宿主不支持剪贴板写入');
    await vscode.env.clipboard.writeText(text);

    rt.escalationAckedSignature = escalation.signature;
    if (rt.dshActivity?.state === 'escalated') setDshActivity(rt, { state: 'idle' });
    showInfo('DSH Bridge: 升级摘要已复制，直接粘给 Main Agent 拍板（不超过 10 行）。');
  } catch (error) {
    showWarn(`DSH Bridge: 复制升级摘要失败 —— ${error?.message || error}`);
    logError(error);
  }
}

/** 快捷菜单：一个入口收掉全部动作，说人话、标清归属。 */
async function commandOpenQuickActions() {
  const rt = RT;
  if (!rt) return;

  const items = [];

  // DeepSeek 遇 Critical 停手时，最高优先级是把那 10 行摘要交给 Main Agent。
  const escalation = readEscalation(rt);
  const hasUnreadEscalation =
    escalation?.exists === true && escalation.signature !== (rt.escalationAckedSignature || '');
  if (hasUnreadEscalation) {
    items.push({
      label: '$(comment-discussion) 复制 DeepSeek 升级摘要（交 Main Agent 拍板）',
      description: 'DeepSeek 遇 Critical 已停手',
      command: ACTION_COPY_ESCALATION,
    });
  }

  items.push(
    { label: '$(tools) 让 DeepSeek 修当前报错', description: '0 AGY 额度', command: COMMAND.FIX },
    { label: '$(archive) 复制精简交接摘要（开新对话）', description: '不消耗模型', command: COMMAND.SNAPSHOT },
    { label: '$(flame) 导出本次消耗明细', description: '看清额度花在哪', command: COMMAND.LEDGER },
    { label: '$(diff) 查看 DeepSeek 的代码改动', description: '查看红绿差异', command: COMMAND.DIFF },
    {
      label: '$(book) 写入 DeepSeek 自动分工规则 (.agents/rules)',
      description: '一次性配置，之后自动分工',
      command: COMMAND.RULES,
    },
  );

  try {
    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: rt.workspaceRoot
        ? '要 DeepSeek 做什么？（Antigravity 的对话在右侧，DeepSeek 在后台）'
        : '要 DeepSeek 做什么？（还没打开工作区）',
      ignoreFocusOut: true,
    });
    if (!picked) return;
    if (picked.command === ACTION_COPY_ESCALATION) {
      await commandCopyEscalationSummary();
      return;
    }
    await vscode.commands.executeCommand(picked.command);
  } catch (error) {
    logError(error);
  }
}

/* ------------------------------------------------------------------ *
 * 轮询
 * ------------------------------------------------------------------ */

/** 雷达状态签名：level + alerts(code/file/message)，用于抑制重复推送。 */
function radarSignature(radarState) {
  const level = String(radarState?.level || 'ok').toLowerCase();
  const alerts = Array.isArray(radarState?.alerts) ? radarState.alerts : [];
  const parts = alerts.map((alert) =>
    [String(alert?.code ?? ''), String(alert?.file ?? ''), String(alert?.message ?? '')].join('\u001f'),
  );
  return `${level}\u001e${parts.join('\u001e')}`;
}

async function getQuotaCached(rt) {
  const now = Date.now();
  // 过期快照走更短 TTL：后端异步探测完成后不必等满 15s 才刷新。
  const ttl = rt.lastQuota?.stale === true ? QUOTA_STALE_TTL_MS : QUOTA_TTL_MS;
  if (rt.lastQuota !== null && now - rt.lastQuotaAt < ttl) return rt.lastQuota;

  rt.lastQuotaAt = now;
  try {
    rt.lastQuota = await rt.proxy.getQuota();
  } catch {
    // 桥离线是正常状态（独立本地模式），保持 null 而不是伪造 0%。
    rt.lastQuota = null;
  }
  return rt.lastQuota;
}

async function getDiscoveryCached(rt) {
  const now = Date.now();
  if (rt.lastDiscovery !== null && now - rt.lastDiscoveryAt < DISCOVERY_TTL_MS) return rt.lastDiscovery;

  rt.lastDiscoveryAt = now;
  try {
    rt.lastDiscovery = await rt.proxy.getDiscoveryStatus();
  } catch {
    rt.lastDiscovery = { online: false, port: null, discoveryPath: rt.proxy.discoveryPath };
  }
  return rt.lastDiscovery;
}

/** 非阻塞 Toast：只在开启开关且档位升级时弹一次。 */
function maybeToast(rt, radarState) {
  if (!rt.settings.radarToast) return;

  const level = normalizeLevel(radarState?.level);
  if (level === 'ok') return;
  if (LEVEL_RANK[level] <= LEVEL_RANK[rt.prevLevel]) return;

  const alerts = Array.isArray(radarState?.alerts) ? radarState.alerts : [];
  const first = alerts.map((alert) => String(alert?.message ?? '').trim()).filter(Boolean)[0];
  const message =
    first || (level === 'crit' ? '会话抖动达到危急档，建议立即收口。' : '会话抖动达到预警档。');

  const actionSnapshot = '复制交接摘要';
  const actionFix = '让 DeepSeek 修';

  try {
    // 故意不 await：通知不得阻塞轮询。
    void vscode.window
      .showWarningMessage(`DSH 抖动雷达: ${truncate(message, 160)}`, actionSnapshot, actionFix)
      .then((choice) => {
        if (choice === actionSnapshot) return commandHandoffSnapshot();
        if (choice === actionFix) return commandFixDiagnostics();
        return undefined;
      })
      .catch(logError);
  } catch (error) {
    logError(error);
  }
}

/** 一次心跳：发现活跃会话 → 雷达增量解析 → 状态栏 + Webview 推送。 */
async function pollOnce(rt) {
  if (rt.loopGuard || rt.disposed) return;
  rt.loopGuard = true;

  try {
    const active = await rt.findActive();
    rt.activeSession = active;

    let radarState = rt.radar ? rt.radar.getState() : null;
    if (rt.radar && !rt.settings.radarEnabled) {
      // 关闭雷达时显示中性态：否则上一次的告警会一直挂在状态栏上，误导使用者。
      radarState = {
        level: 'ok',
        alerts: [],
        contextTokens: 0,
        cacheHitPct: 0,
        turnCount: 0,
        stepCount: 0,
        lastModel: '',
        conversationPath: '',
        fileStats: {},
        updatedAt: new Date().toISOString(),
      };
    }
    if (rt.radar && rt.settings.radarEnabled && active?.transcriptPath) {
      try {
        const counter = buildErrorCounter(rt.sink?.getLatestSnapshot?.() ?? null);
        radarState = rt.radar.pollFile(active.transcriptPath, { getFileErrorCount: counter });
      } catch (error) {
        logError(error); // 单次解析失败不终止轮询。
      }
    }

    const [quota, discovery] = await Promise.all([getQuotaCached(rt), getDiscoveryCached(rt)]);
    const quotaGuard = evaluateQuotaSyncGuard({ quotaStatus: quota, activeSession: active });

    // 缓存一拍数据：派发 / 完成时状态栏要立刻重绘，不能等下一个心跳。
    rt.lastQuota = quota;
    rt.lastGuard = quotaGuard;
    rt.lastDiscovery = discovery;
    rt.lastRadarState = radarState;

    refreshStatusBar(rt);

    if (rt.webview.hasView) {
      // 只有内容真的变了才推：否则每 3s 一次 postMessage 会让侧栏反复重绘。
      const sig = radarSignature(radarState);
      if (sig !== rt.lastPushedRadarSig) {
        rt.webview.pushRadarUpdate(radarState ?? { level: 'ok', alerts: [] });
        rt.lastPushedRadarSig = sig;
      }
    } else {
      // 视图关着时清空签名：下次打开视图立刻拿到首帧。
      rt.lastPushedRadarSig = '';
    }

    maybeToast(rt, radarState);
    rt.prevLevel = normalizeLevel(radarState?.level);

    // 派发结果与可选自动路由都挂在心跳末尾：本拍数据已就绪。
    trackDshDispatch(rt);
    maybeAutoFix(rt, rt.sink?.getLatestSnapshot?.() ?? null);
  } catch (error) {
    logError(error);
  } finally {
    rt.loopGuard = false;
  }
}

function startPolling(rt) {
  stopPolling(rt);
  rt.timer = setInterval(() => {
    void pollOnce(rt);
  }, POLL_INTERVAL_MS);
  if (rt.timer && typeof rt.timer.unref === 'function') rt.timer.unref();
  void pollOnce(rt);
}

function stopPolling(rt) {
  if (!rt?.timer) return;
  clearInterval(rt.timer);
  rt.timer = null;
}

/** 清掉 DeepSeek 活动态与自动路由的定时器（停用 / 换仓时必须调，否则会残留回调）。 */
function clearDshTimers(rt) {
  if (!rt) return;
  if (rt.dshActivityTimer) {
    clearTimeout(rt.dshActivityTimer);
    rt.dshActivityTimer = null;
  }
  if (rt.autoFixTimer) {
    clearTimeout(rt.autoFixTimer);
    rt.autoFixTimer = null;
  }
}

/* ------------------------------------------------------------------ *
 * 配置热更新
 * ------------------------------------------------------------------ */

function applySettings(rt, settings) {
  rt.settings = settings;

  rt.proxy.updateOptions({ discoveryFile: settings.discoveryFile });

  if (rt.sink) {
    try {
      rt.sink.setOptions({
        debounceMs: settings.diagnosticsDebounceMs,
        enabled: settings.diagnosticsEnabled,
      });
    } catch (error) {
      logError(error);
    }
  }

  // 关掉自动修复时立刻撤销排队中的派发，避免「配置关了还在偷偷跑」。
  if (!settings.autoFixEnabled) {
    if (rt.autoFixTimer) {
      clearTimeout(rt.autoFixTimer);
      rt.autoFixTimer = null;
    }
    rt.autoFixFingerprint = '';
  }

  // 阈值变更才重建雷达（重建会从头解析，属可接受代价；其余配置不动实例以保留增量偏移）。
  if (rt.radar && rt.radar.thresholds.contextWarnTokens !== settings.radarContextWarnTokens) {
    rt.radar = new ThrashRadar({ thresholds: { contextWarnTokens: settings.radarContextWarnTokens } });
  }
}

/* ------------------------------------------------------------------ *
 * 生命周期
 * ------------------------------------------------------------------ */

/**
 * 扩展激活。
 * @param {vscode.ExtensionContext} context
 */
export async function activate(context) {
  const settings = readSettings();
  const workspaceRoot = readWorkspaceRoot();

  const rt = {
    context,
    settings,
    workspaceRoot,
    proxy: null,
    sink: null,
    radar: null,
    statusBar: null,
    webview: null,
    timer: null,
    loopGuard: false,
    prevLevel: 'ok',
    lastQuota: null,
    lastQuotaAt: 0,
    lastDiscovery: null,
    lastDiscoveryAt: 0,
    lastGuard: null,
    lastRadarState: null,
    // 上一次真正推给 Webview 的雷达签名，用于抑制无效重绘。
    lastPushedRadarSig: '',
    // DeepSeek 后台活动态：状态栏据此区分「谁在干活」。
    dshActivity: { state: 'idle' },
    dshActivitySeq: 0,
    dshActivityTimer: null,
    dshDispatch: null,
    escalationAckedSignature: '',
    escalationUnreadSignature: '',
    // 可选自动路由的去重 / 冷却状态。
    autoFixFingerprint: '',
    lastAutoFixAt: 0,
    autoFixTimer: null,
    dispatchSuppressed: false,
    activeSession: null,
    disposed: false,
    findActive: async () => null,
  };
  RT = rt;

  // 1) 桥客户端：密钥只留在本进程内存。
  rt.proxy = new BridgeProxy({ discoveryFile: settings.discoveryFile, onError: logError });

  // 2) 桥目录 + 诊断落盘（仅在有工作区时启用）。
  if (workspaceRoot) {
    try {
      ensureIdeBridgeDir(workspaceRoot);
    } catch (error) {
      logError(error);
    }

    // 首次安装零配置：静默幂等写入「四阶分层 + Triage/Escalate」规则，
    // 打开项目即具备分层与分诊能力。已存在则绝不覆盖，也不弹窗、不打开编辑器页签。
    try {
      installWorkspaceCodingRules(workspaceRoot);
    } catch (error) {
      logError(error);
    }

    try {
      rt.sink = new DiagnosticsSink({
        vscodeApi: vscode,
        workspaceRoot,
        debounceMs: settings.diagnosticsDebounceMs,
        enabled: settings.diagnosticsEnabled,
        onUpdate: (snapshot) => maybeAutoFix(rt, snapshot),
        onError: logError,
      });
      rt.sink.start();
      context.subscriptions.push(rt.sink);
    } catch (error) {
      logError(error);
      rt.sink = null;
    }
  }

  // 3) 抖动雷达。
  rt.radar = new ThrashRadar({ thresholds: { contextWarnTokens: settings.radarContextWarnTokens } });

  // 4) 状态栏胶囊：常驻右下角；点击聚焦左侧 DSH Bridge 侧栏（不再弹中间 QuickPick）。
  rt.statusBar = new StatusBarController({ vscodeApi: vscode, command: STATUS_BAR_CLICK_COMMAND });
  context.subscriptions.push({ dispose: () => rt.statusBar?.dispose?.() });
  rt.statusBar.update({});

  // 5) 活跃会话定位。
  rt.findActive = async () => {
    try {
      return await findLatestActiveTranscript({
        workspaceRoot: rt.workspaceRoot || undefined,
      });
    } catch (error) {
      logError(error);
      return null;
    }
  };

  // 6) Webview 控制面。
  try {
    rt.webview = new WebviewProvider({
      extensionUri: context.extensionUri,
      workspaceRoot,
      bridgeProxy: rt.proxy,
      onError: logError,
      handlers: {
        onDispatchFix: (payload) => commandFixDiagnostics(payload),
        onSnapshot433b: (payload) => commandHandoffSnapshot(payload),
        onOpenDiff: (payload) => commandOpenChangedFilesDiff(payload),
        onExportLedger: (payload) => commandExportLedger(payload),
      },
    });
    context.subscriptions.push(rt.webview);
    context.subscriptions.push(
      vscode.window.registerWebviewViewProvider(VIEW_TYPE, rt.webview, {
        webviewOptions: { retainContextWhenHidden: true },
      }),
    );
  } catch (error) {
    // 视图注册失败不应拖垮扩展：命令与状态栏仍然可用。
    logError(error);
    rt.webview = null;
  }

  // 7) 注册 6 个命令。
  const registrations = [
    [COMMAND.FIX, (payload) => commandFixDiagnostics(payload)],
    [COMMAND.SNAPSHOT, (payload) => commandHandoffSnapshot(payload)],
    [COMMAND.LEDGER, (payload) => commandExportLedger(payload)],
    [COMMAND.DIFF, (payload) => commandOpenChangedFilesDiff(payload)],
    [COMMAND.RULES, (payload) => commandInitWorkspaceRules(payload)],
    [COMMAND.QUICK, (payload) => commandOpenQuickActions(payload)],
  ];
  for (const [id, handler] of registrations) {
    try {
      context.subscriptions.push(vscode.commands.registerCommand(id, handler));
    } catch (error) {
      logError(error);
    }
  }

  // 8) 配置热更新。
  try {
    const disposable = vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event?.affectsConfiguration?.('dshBridge')) return;
      const next = readSettings();
      applySettings(rt, next);
      void pollOnce(rt);
    });
    context.subscriptions.push(disposable);
  } catch (error) {
    logError(error);
  }

  // 9) 工作区切换：更新越界校验基准与诊断落盘根。
  try {
    const disposable = vscode.workspace.onDidChangeWorkspaceFolders(() => {
      const nextRoot = readWorkspaceRoot();
      if (nextRoot === rt.workspaceRoot) return;
      rt.workspaceRoot = nextRoot;
      rt.webview?.setWorkspaceRoot?.(nextRoot);
      rt.radar?.reset?.();
      rt.prevLevel = 'ok';
      // 换仓后旧的派发基线 / 升级摘要都不再适用，全部清掉。
      rt.dshDispatch = null;
      rt.escalationAckedSignature = '';
      rt.escalationUnreadSignature = '';
      rt.autoFixFingerprint = '';
      if (rt.autoFixTimer) {
        clearTimeout(rt.autoFixTimer);
        rt.autoFixTimer = null;
      }
      setDshActivity(rt, { state: 'idle' });
      showInfo(
        nextRoot
          ? 'DSH Bridge: 工作区已切换，桥目录与雷达将按新工作区重建。'
          : 'DSH Bridge: 工作区已关闭，仅保留只读能力。',
      );
    });
    context.subscriptions.push(disposable);
  } catch (error) {
    logError(error);
  }

  // 10) 启动心跳。
  startPolling(rt);

  context.subscriptions.push({
    dispose: () => {
      rt.disposed = true;
      stopPolling(rt);
      clearDshTimers(rt);
    },
  });

  return { statusBar: rt.statusBar, webview: rt.webview };
}

/** 扩展去激活：停表并释放全部资源。 */
export function deactivate() {
  const rt = RT;
  RT = null;
  if (!rt) return;
  rt.disposed = true;
  stopPolling(rt);
  clearDshTimers(rt);

  try {
    rt.webview?.dispose?.();
  } catch (error) {
    logError(error);
  }
  try {
    rt.statusBar?.dispose?.();
  } catch (error) {
    logError(error);
  }
  try {
    rt.sink?.dispose?.();
  } catch (error) {
    logError(error);
  }
}
