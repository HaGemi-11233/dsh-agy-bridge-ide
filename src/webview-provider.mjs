/**
 * src/webview-provider.mjs — CLI 会话 Webview 视图宿主
 *
 * 责任边界：
 *   - 把核心仓库的 `cli-sessions.html` 装进 VS Code Webview，并注入随机 nonce 的 CSP；
 *   - 实现与 `agy-plugin/ui/src/host-adapter.mjs` 严格对齐的 RPC 协议（双端可只实现自己关心的一半）；
 *   - 把 UI 需要的宿主能力（配额、会话列表、会话详情、IDE 动作）桥到 Node 侧模块；
 *   - 主动推送 `radar_update` 事件。
 *
 * 安全红线：
 *   1) CSP 必须是 `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-<random>';`，
 *      nonce 每次 `resolveWebviewView` 重新生成（`crypto.randomBytes(16).toString('base64')`）。
 *   2) 桥的 `secret` 绝不进入 HTML、postMessage、tooltip 或错误消息。本模块只通过 `BridgeProxy`
 *      的公开方法取数据，从不读 discovery 文件。
 *   3) Webview 回传的任何文件路径都必须过 `assertPathInsideWorkspace`，拒绝 UNC / 跨盘符 / `..` 越界。
 *
 * 零第三方运行时依赖。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as vscode from 'vscode';
import { assertPathInsideWorkspace } from './workspace-hygiene.mjs';
import { parseTranscriptForLedger } from './ledger-exporter.mjs';
import { listAllRootSessions } from './data-roots.mjs';

/** 视图 id（与 package.json 的 contributes.views 保持一致）。 */
export const VIEW_TYPE = 'dshBridge.sessionsView';

/** Webview -> 扩展宿主：一次 RPC 请求。 */
export const RPC_REQUEST_TYPE = 'dsh-bridge/rpc';
/** 扩展宿主 -> Webview：RPC 成功结果。 */
export const RPC_RESULT_TYPE = 'dsh-bridge/rpc-result';
/** 扩展宿主 -> Webview：RPC 失败结果。 */
export const RPC_ERROR_TYPE = 'dsh-bridge/rpc-error';
/** 扩展宿主 -> Webview：主动推送。 */
export const EVENT_TYPE = 'dsh-bridge/event';
/** 常驻预警事件名。 */
export const RADAR_EVENT = 'radar_update';

/** Webview 侧声明的宿主能力。 */
const HOST_CAPABILITIES = Object.freeze({ serverTools: true, isVsCode: true });

/** 会话列表默认条数。 */
const DEFAULT_LIST_LIMIT = 40;

/** 单次会话详情最多回传的步骤数（与核心仓库 maxSteps 默认值对齐）。 */
const DEFAULT_MAX_STEPS = 250;

/** 告警码到中文标题的映射（用于 radar 推送的 title 字段）。 */
const ALERT_TITLES = Object.freeze({
  FILE_THRASH: '文件抖动',
  CACHE_SLOPE: '上下文成本斜率',
  KV_CACHE_BUST: 'KV 缓存击穿',
});

/* ------------------------------------------------------------------ *
 * CSP / nonce 注入
 * ------------------------------------------------------------------ */

/** 构造 CSP 内容。nonce 为 base64，符合 CSP nonce-source 的字符集。 */
export function buildCspContent(nonce) {
  return `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';`;
}

/**
 * 给 HTML 注入 CSP meta 与 script nonce。
 *
 * - 已存在 `Content-Security-Policy` meta 时整条替换（不叠加，避免多策略求交）；
 * - 不存在时插到 `<head ...>` 之后，其次是 `<html ...>` 之后，兜底前置；
 * - 所有 `<script ...>` 开标签补 nonce（内联与外链都要，否则会被 `script-src 'nonce-…'` 拦掉）。
 *
 * @param {string} html
 * @param {string} nonce
 * @returns {string}
 */
export function injectCspAndNonce(html, nonce) {
  if (typeof html !== 'string' || html === '') {
    throw new TypeError('injectCspAndNonce: html 必须是非空字符串');
  }
  if (typeof nonce !== 'string' || nonce === '') {
    throw new TypeError('injectCspAndNonce: nonce 必须是非空字符串');
  }

  const meta = `<meta http-equiv="Content-Security-Policy" content="${buildCspContent(nonce)}">`;
  const metaRe = /<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/i;

  let output;
  if (metaRe.test(html)) {
    output = html.replace(metaRe, meta);
  } else {
    const headRe = /<head\b[^>]*>/i;
    const htmlRe = /<html\b[^>]*>/i;
    if (headRe.test(html)) {
      output = html.replace(headRe, (match) => `${match}\n${meta}`);
    } else if (htmlRe.test(html)) {
      output = html.replace(htmlRe, (match) => `${match}\n${meta}`);
    } else {
      output = `${meta}\n${html}`;
    }
  }

  // 只补开标签；已有 nonce 的不动（便于未来 UI 自带 nonce）。
  output = output.replace(/<script\b([^>]*)>/gi, (match, attrs) => {
    if (/\bnonce\s*=/i.test(attrs)) return match;
    return `<script${attrs} nonce="${nonce}">`;
  });

  return output;
}

/**
 * 把雷达状态包装成 Webview 可渲染的负载。
 *
 * 为什么要加派生字段：`host-adapter.mjs` 侧的 `normalizeRadarSnapshot` 只读
 * `severity|level` + `title` + `message` + `at|updatedAt`，而 `ThrashRadar.getState()`
 * 只给 `level` + `alerts[]`。原样推送会导致横幅永远判定为空（不显示）。
 * 因此这里在保留全部原始字段的前提下补 4 个派生别名，双端都不需要改。
 *
 * @param {object|null} radarState
 * @returns {object}
 */
export function buildRadarPayload(radarState) {
  if (!radarState || typeof radarState !== 'object') {
    return { severity: 'ok', level: 'ok', title: '', message: '', at: Date.now() };
  }

  const level = String(radarState.level || 'ok').toLowerCase();
  const severity = level === 'crit' ? 'crit' : level === 'warn' ? 'warn' : 'ok';
  const alerts = Array.isArray(radarState.alerts) ? radarState.alerts : [];

  const codes = [];
  for (const alert of alerts) {
    const code = String(alert?.code || '').trim();
    if (code && !codes.includes(code)) codes.push(code);
  }

  const title =
    severity === 'ok' ? '' : codes.map((code) => ALERT_TITLES[code] || code).join(' / ');

  const message = alerts
    .map((alert) => String(alert?.message || '').trim())
    .filter(Boolean)
    .slice(0, 3)
    .join('；');

  const at = Date.parse(radarState.updatedAt) || Date.now();

  return { ...radarState, severity, level: severity, title, message, at };
}

/* ------------------------------------------------------------------ *
 * 会话数据整形
 * ------------------------------------------------------------------ */

function safeText(value) {
  return typeof value === 'string' ? value : '';
}

function toIso(ms) {
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : '';
}

/** 从 warm 响应里提取热会话 id 集合（容忍多种字段名）。 */
function collectWarmIds(warm) {
  const ids = new Set();
  if (!warm || typeof warm !== 'object') return ids;

  const pool = warm.warmPool && typeof warm.warmPool === 'object' ? warm.warmPool : null;
  const sessions = pool && Array.isArray(pool.sessions) ? pool.sessions : [];
  for (const session of sessions) {
    if (typeof session === 'string' && session) ids.add(session);
    else if (session && typeof session === 'object') {
      const id = safeText(session.conversationId) || safeText(session.id);
      if (id) ids.add(id);
    }
  }

  if (warm.channels && typeof warm.channels === 'object') {
    for (const key of Object.keys(warm.channels)) if (key) ids.add(key);
  }
  return ids;
}

/** 把 data-roots 的会话元数据映射成 UI 期望的形状。 */
function mapSessionForUi(session, warmIds) {
  const conversationId = safeText(session?.conversationId);
  const workspace = safeText(session?.workspace);
  const status = safeText(session?.status);
  const mtimeMs = typeof session?.mtimeMs === 'number' ? session.mtimeMs : 0;
  return {
    conversationId,
    shortId: safeText(session?.shortId) || conversationId.slice(0, 8),
    title: safeText(session?.title) || safeText(session?.shortId) || conversationId.slice(0, 8),
    preview: '',
    lastReplyPreview: '',
    workspace,
    workspaceName: workspace ? path.basename(workspace.replace(/[\\/]+$/, '')) : '',
    model: '',
    sourceApp: safeText(session?.sourceApp),
    updatedAtMs: mtimeMs,
    updatedAt: toIso(mtimeMs),
    running: /running|active|in[_\s-]?progress/i.test(status),
    warm: warmIds.has(conversationId),
    channel: '',
    errorCount: 0,
    stepCount: typeof session?.stepCount === 'number' ? session.stepCount : 0,
    turnCount: 0,
    sizeBytes: typeof session?.sizeBytes === 'number' ? session.sizeBytes : 0,
    transcriptPath: safeText(session?.transcriptPath),
  };
}

/** 从解析结果组装 UI 的 `items`（kind + text + toolCalls）。 */
function buildItems(parsed) {
  const steps = Array.isArray(parsed?.steps) ? parsed.steps : [];
  const items = [];

  for (const step of steps) {
    const stepIndex = typeof step.stepIndex === 'number' ? step.stepIndex : items.length;
    if (step.isSystem) continue; // 系统消息不进对话流。

    if (step.isUser) {
      items.push({ kind: 'user', text: safeText(step.content), stepIndex });
      continue;
    }

    if (step.error) {
      items.push({ kind: 'error', text: String(step.error), stepIndex });
    }

    const toolCalls = Array.isArray(step.toolCalls)
      ? step.toolCalls.map((call) => ({
          displayName: safeText(call?.name) || safeText(call?.key) || 'tool',
          key: safeText(call?.key),
          kind: safeText(call?.kind),
          args: call?.args ?? {},
        }))
      : [];

    const text = safeText(step.content);
    if (text || toolCalls.length > 0) {
      items.push({ kind: 'assistant', text, toolCalls, stepIndex });
    }
  }

  return items;
}

/** 生成会话摘要 Markdown（供 UI 的「引用会话摘要」按钮）。 */
function buildQuoteSummaryMarkdown(detail) {
  const usage = detail.usage || {};
  const lines = [
    `### ${detail.title || detail.shortId}`,
    '',
    `- 会话: \`${detail.conversationId}\``,
    `- 来源: ${detail.sourceApp || '—'}`,
    `- 工作区: ${detail.workspace || '—'}`,
    `- 模型: ${detail.model || '—'}`,
    `- 轮次: ${detail.turnCount} · 步数: ${detail.stepCount} · 错误: ${detail.errorCount}`,
    `- 用量: 输入 ${usage.inputTokens} / 缓存读 ${usage.cacheReadTokens} / 输出 ${usage.outputTokens}`,
    `- 更新: ${detail.updatedAt || '—'}`,
  ];
  return lines.join('\n');
}

/* ------------------------------------------------------------------ *
 * Provider
 * ------------------------------------------------------------------ */

/**
 * Webview 视图提供者。
 *
 * 用法：
 *   const provider = new WebviewProvider({
 *     extensionUri: context.extensionUri,
 *     workspaceRoot,
 *     bridgeProxy,
 *     handlers: { onDispatchFix, onSnapshot433b, onOpenDiff, onExportLedger },
 *   });
 *   vscode.window.registerWebviewViewProvider(VIEW_TYPE, provider, { webviewOptions: { retainContextWhenHidden: true } });
 */
export class WebviewProvider {
  /**
   * @param {object} options
   * @param {object} options.extensionUri 扩展根 Uri（用于定位 media/cli-sessions.html）
   * @param {string} [options.workspaceRoot] 工作区根（`ide_open_file` 越界校验基准）
   * @param {object} options.bridgeProxy BridgeProxy 实例
   * @param {object} [options.handlers] 动作回调：onDispatchFix / onSnapshot433b / onOpenDiff / onExportLedger
   * @param {object} [options.vscodeApi] 注入的 vscode 模块（默认真实模块）
   * @param {(error: Error) => void} [options.onError] 观测钩子
   */
  constructor(options = {}) {
    const opts = options ?? {};
    if (!opts.extensionUri) throw new TypeError('WebviewProvider: 需要 extensionUri');
    if (!opts.bridgeProxy) throw new TypeError('WebviewProvider: 需要 bridgeProxy');

    this._vscode = opts.vscodeApi ?? vscode;
    this._extensionUri = opts.extensionUri;
    this._workspaceRoot = typeof opts.workspaceRoot === 'string' ? opts.workspaceRoot : '';
    this._proxy = opts.bridgeProxy;
    this._handlers = opts.handlers && typeof opts.handlers === 'object' ? opts.handlers : {};
    this._onError = typeof opts.onError === 'function' ? opts.onError : null;

    this._view = null;
    this._viewDisposables = [];
  }

  /** 是否有已解析的视图（未打开视图时不产生任何 postMessage）。 */
  get hasView() {
    return Boolean(this._view);
  }

  /** 视图 id（供 extension.mjs 注册时复用）。 */
  get viewType() {
    return VIEW_TYPE;
  }

  /** 热更新工作区根（切换工作区 / 配置变更时调用）。 */
  setWorkspaceRoot(workspaceRoot) {
    this._workspaceRoot = typeof workspaceRoot === 'string' ? workspaceRoot : '';
    return this;
  }

  /** 热更新动作回调。 */
  setHandlers(handlers) {
    if (handlers && typeof handlers === 'object') this._handlers = handlers;
    return this;
  }

  /* ---------------------------------------------------------------- *
   * 视图生命周期
   * ---------------------------------------------------------------- */

  /**
   * @param {object} webviewView vscode.WebviewView
   */
  resolveWebviewView(webviewView) {
    this._disposeViewSubscriptions();
    this._view = webviewView;

    const webview = webviewView?.webview;
    if (!webview) return;

    try {
      webview.options = {
        enableScripts: true,
        localResourceRoots: this._localResourceRoots(),
      };
    } catch {
      // 极老版本/替身环境：至少保证 enableScripts，让 UI 能跑起来。
      try {
        webview.options = { enableScripts: true };
      } catch {
        /* 忽略：后续赋值 html 仍会尝试 */
      }
    }

    webview.html = this._buildHtml();

    if (typeof webview.onDidReceiveMessage === 'function') {
      this._viewDisposables.push(
        webview.onDidReceiveMessage((message) => {
          void this._handleMessage(message, webview);
        }),
      );
    }

    if (typeof webviewView.onDidDispose === 'function') {
      this._viewDisposables.push(
        webviewView.onDidDispose(() => {
          if (this._view === webviewView) this._view = null;
          this._disposeViewSubscriptions();
        }),
      );
    }
  }

  _localResourceRoots() {
    const UriApi = this._vscode?.Uri;
    if (!UriApi || typeof UriApi.joinPath !== 'function') return [];
    try {
      return [UriApi.joinPath(this._extensionUri, 'media')];
    } catch {
      return [];
    }
  }

  _mediaFilePath() {
    const mediaDir = path.join(this._extensionUri?.fsPath || '.', 'media');
    return path.join(mediaDir, 'cli-sessions.html');
  }

  /** 读取 UI 并注入 nonce/CSP。文件缺失时给出可行动提示页，而不是空白。 */
  _buildHtml() {
    const nonce = crypto.randomBytes(16).toString('base64');
    const htmlPath = this._mediaFilePath();

    let html;
    try {
      html = fs.readFileSync(htmlPath, 'utf8');
    } catch (error) {
      this._notifyError(
        new Error(`读取 Webview UI 失败（${path.basename(htmlPath)}）：${error?.message || error}`),
      );
      return this._fallbackHtml(nonce);
    }

    if (html.trim() === '') return this._fallbackHtml(nonce);

    try {
      return injectCspAndNonce(html, nonce);
    } catch (error) {
      this._notifyError(new Error(`注入 CSP/nonce 失败：${error?.message || error}`));
      return this._fallbackHtml(nonce);
    }
  }

  /** UI 缺失时的降级页：不加载任何外部资源，只提示如何生成。 */
  _fallbackHtml(nonce) {
    return `<!DOCTYPE html>
<html lang="zh-CN"><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${buildCspContent(nonce)}">
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 16px; line-height: 1.6; }
  code { background: var(--vscode-textCodeBlock-background); padding: 1px 5px; border-radius: 3px; }
  .hint { opacity: .75; font-size: 12px; }
</style>
</head><body>
<h3>DSH 会话控制面未就绪</h3>
<p>缺少 <code>media/cli-sessions.html</code>。请在扩展仓库根目录执行：</p>
<p><code>npm run sync-ui</code></p>
<p class="hint">该命令从核心仓库同步 CLI 会话 UI，并校验体积与脚本结构。</p>
</body></html>`;
  }

  _disposeViewSubscriptions() {
    for (const disposable of this._viewDisposables.splice(0)) {
      try {
        disposable?.dispose?.();
      } catch {
        // 视图已销毁：忽略。
      }
    }
  }

  /* ---------------------------------------------------------------- *
   * 消息泵
   * ---------------------------------------------------------------- */

  async _handleMessage(message, webview) {
    if (!message || typeof message !== 'object') return;
    if (message.type !== RPC_REQUEST_TYPE) return; // 未知消息一律忽略

    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    if (!requestId) return; // 没有 requestId 就无法配对，丢弃

    const method = typeof message.method === 'string' ? message.method : '';
    const params = message.params && typeof message.params === 'object' ? message.params : {};

    try {
      const result = await this._dispatch(method, params);
      this._post(webview, { type: RPC_RESULT_TYPE, requestId, ok: true, result });
    } catch (error) {
      const code = safeText(error?.code) || 'IDE_RPC_ERROR';
      const text = safeText(error?.message) || String(error);
      this._notifyError(error instanceof Error ? error : new Error(text));
      this._post(webview, { type: RPC_ERROR_TYPE, requestId, ok: false, error: { code, message: text } });
    }
  }

  /** 方法分发：与 host-adapter 的方法名严格一致。 */
  async _dispatch(method, params) {
    switch (method) {
      case 'getHostCapabilities':
        return { ...HOST_CAPABILITIES };

      case 'getHostContext':
        return { theme: this._detectTheme(), workspaceRoot: this._workspaceRoot || '' };

      case 'callServerTool':
        return this._callServerTool(params);

      case 'sendMessage':
      case 'updateModelContext':
        // 宿主不回传任何内容：消息通道只用于 UI->宿主方向的上下文提示。
        return { ok: true };

      case 'postAction':
        return this._postAction(params);

      default: {
        const error = new Error(`不支持的宿主方法: ${method || '(empty)'}`);
        error.code = 'UNSUPPORTED_METHOD';
        throw error;
      }
    }
  }

  /** `vscode.ColorThemeKind` → `'dark' | 'light'`（UI 的 applyDocumentTheme 只认这两个值）。 */
  _detectTheme() {
    const theme = this._vscode?.window?.activeColorTheme;
    const kind = theme && typeof theme.kind === 'number' ? theme.kind : null;
    // ColorThemeKind: Light=1, Dark=2, HighContrast=3, HighContrastLight=4
    if (kind === 1 || kind === 4) return 'light';
    if (kind === 2 || kind === 3) return 'dark';
    return 'dark';
  }

  async _callServerTool(params) {
    const name = safeText(params?.name);
    const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};

    switch (name) {
      case 'cli_app_usage': {
        const quota = await this._proxy.getQuota();
        return { structuredContent: quota };
      }

      case 'cli_app_stats': {
        const stats = await this._proxy.getStats(safeText(args.window) || '24h');
        return { structuredContent: stats };
      }

      case 'cli_app_list':
        return { structuredContent: await this._listSessions(args) };

      // 规格名与核心仓库 UI 实际发送的名都接住，避免面板详情空白。
      case 'cli_app_detail':
      case 'cli_app_get':
        return { structuredContent: await this._sessionDetail(args) };

      default:
        return { structuredContent: { ok: false, error: 'unsupported_in_ide' } };
    }
  }

  /** `cli_app_list`：data-roots 的会话元数据 + 桥的 warm/channels 映射。 */
  async _listSessions(args) {
    const limit = Number.isFinite(Number(args?.limit))
      ? Math.max(1, Math.min(100, Math.floor(Number(args.limit))))
      : DEFAULT_LIST_LIMIT;
    const query = safeText(args?.query).trim().toLowerCase();

    const warmPromise = this._proxy.getWarm().then(
      (value) => ({ ok: true, value }),
      () => ({ ok: false, value: null }),
    );

    const [sessions, warmResult] = await Promise.all([
      listAllRootSessions({ limit: Math.max(limit, DEFAULT_LIST_LIMIT) }),
      warmPromise,
    ]);

    const warm = warmResult.value;
    const warmIds = collectWarmIds(warm);
    const mapped = (Array.isArray(sessions) ? sessions : []).map((session) =>
      mapSessionForUi(session, warmIds),
    );

    const filtered = query
      ? mapped.filter((session) =>
          [session.conversationId, session.title, session.workspace, session.sourceApp].some((field) =>
            safeText(field).toLowerCase().includes(query),
          ),
        )
      : mapped;

    return {
      ok: true,
      bridgeOnline: Boolean(warm) && warm?.ok !== false,
      warmSessionIds: [...warmIds],
      totalCount: filtered.length,
      sessions: filtered.slice(0, limit),
    };
  }

  /** `cli_app_detail`：读取该会话 transcript，用 ledger 解析器组装详情。 */
  async _sessionDetail(args) {
    const conversationId = safeText(args?.conversationId).trim();
    if (!conversationId) {
      return { selectedSession: null, bridgeOnline: false, error: 'conversationId 必填' };
    }

    const warm = await this._proxy.getWarm().catch(() => null);
    const warmIds = collectWarmIds(warm);

    const sessions = await listAllRootSessions({ limit: 200 });
    const target = (Array.isArray(sessions) ? sessions : []).find(
      (session) => safeText(session?.conversationId) === conversationId,
    );

    if (!target || !safeText(target.transcriptPath)) {
      return { selectedSession: null, bridgeOnline: Boolean(warm), error: 'NOT_FOUND' };
    }

    let raw;
    try {
      raw = fs.readFileSync(target.transcriptPath, 'utf8');
    } catch (error) {
      return {
        selectedSession: null,
        bridgeOnline: Boolean(warm),
        error: `READ_ERROR: ${error?.message || error}`,
      };
    }

    const parsed = parseTranscriptForLedger(raw, {
      conversationId,
      sourceApp: safeText(target.sourceApp),
      workspace: safeText(target.workspace),
      workspaceRoot: this._workspaceRoot || '',
      transcriptPath: target.transcriptPath,
      title: safeText(target.title),
    });

    const totals = parsed?.totals && typeof parsed.totals === 'object' ? parsed.totals : {};
    const models = Array.isArray(totals.models) ? totals.models : [];
    const channelInfo = warm?.channels?.[conversationId];

    const detail = {
      ok: true,
      conversationId,
      shortId: safeText(parsed?.meta?.shortId) || conversationId.slice(0, 8),
      title: safeText(target.title) || safeText(parsed?.meta?.title) || conversationId.slice(0, 8),
      workspace: safeText(target.workspace),
      workspaceName: safeText(target.workspace) ? path.basename(target.workspace.replace(/[\\/]+$/, '')) : '',
      sourceApp: safeText(target.sourceApp),
      model: models.length ? safeText(models[models.length - 1]) : '',
      usage: {
        inputTokens: Number(totals.inputTokens) || 0,
        outputTokens: Number(totals.outputTokens) || 0,
        cacheReadTokens: Number(totals.cacheReadTokens) || 0,
      },
      turnCount: Number(totals.turnCount) || 0,
      stepCount: Number(totals.stepCount) || 0,
      errorCount: Number(totals.errorCount) || 0,
      updatedAt: toIso(typeof target.mtimeMs === 'number' ? target.mtimeMs : 0),
      warm: warmIds.has(conversationId),
      channel: safeText(channelInfo?.channel) || safeText(channelInfo?.label),
      quotaDowngraded: Boolean(channelInfo?.quotaDowngraded),
      bridgeOnline: Boolean(warm) && warm?.ok !== false,
      resourceUri: `cli-session://${conversationId}`,
      turns: (Array.isArray(parsed?.turns) ? parsed.turns : []).map((turn, index) => ({
        index: index + 1,
        stepIndex: typeof turn?.stepIndex === 'number' ? turn.stepIndex : index,
        createdAt: safeText(turn?.createdAt),
        userText: safeText(turn?.prompt),
        finalText: '',
        prompt: safeText(turn?.prompt),
        inputTokens: Number(turn?.inputTokens) || 0,
        outputTokens: Number(turn?.outputTokens) || 0,
        cacheReadTokens: Number(turn?.cacheReadTokens) || 0,
        toolNames: Array.isArray(turn?.toolNames) ? turn.toolNames : [],
        hasDshOffload: Boolean(turn?.hasDshOffload),
      })),
      items: buildItems(parsed).slice(-DEFAULT_MAX_STEPS),
    };
    detail.quoteSummaryMarkdown = buildQuoteSummaryMarkdown(detail);

    return { selectedSession: detail, bridgeOnline: detail.bridgeOnline };
  }

  /**
   * `postAction`：单向通知，投递即回 `{ ok: true }`，IM 侧不等 ack。
   * 实际动作异步执行，异常只上报给宿主日志，不回抛给 UI。
   */
  _postAction(params) {
    const action = safeText(params?.action);
    const payload = params?.payload && typeof params.payload === 'object' ? params.payload : {};

    const run = (fn) => {
      Promise.resolve()
        .then(fn)
        .catch((error) => this._notifyError(error instanceof Error ? error : new Error(String(error))));
    };

    switch (action) {
      case 'ide_dispatch_fix':
        run(() => this._callHandler('onDispatchFix', payload));
        return { ok: true, action };

      case 'ide_snapshot_433b':
        run(() => this._callHandler('onSnapshot433b', payload));
        return { ok: true, action };

      case 'ide_open_diff':
        run(() => this._callHandler('onOpenDiff', payload));
        return { ok: true, action };

      case 'ide_export_ledger':
        run(() => this._callHandler('onExportLedger', payload));
        return { ok: true, action };

      case 'ide_open_file':
        // 唯一会触碰文件系统的动作：必须先过工作区越界校验。
        run(() => this._openFile(payload));
        return { ok: true, action };

      default: {
        const error = new Error(`不支持的 IDE 动作: ${action || '(empty)'}`);
        error.code = 'UNSUPPORTED_ACTION';
        throw error;
      }
    }
  }

  _callHandler(name, payload) {
    const handler = this._handlers?.[name];
    if (typeof handler !== 'function') return undefined;
    return handler(payload);
  }

  /**
   * `ide_open_file`：校验路径必须落在工作区内，再打开并跳到指定行。
   * 拒绝 UNC / 跨盘符 / `..` 越界。
   */
  async _openFile(payload) {
    if (!this._workspaceRoot) {
      throw new Error('ide_open_file: 当前没有打开的工作区，无法校验路径');
    }

    const rawPath = safeText(payload?.path) || safeText(payload?.file);
    if (!rawPath) throw new Error('ide_open_file: 缺少 path');

    // 越界时 assertPathInsideWorkspace 抛错（EUNC / ECROSS_DRIVE / EOUTSIDE），这里不吞。
    const absolutePath = assertPathInsideWorkspace(this._workspaceRoot, rawPath);
    if (!fs.existsSync(absolutePath)) throw new Error(`ide_open_file: 文件不存在 ${rawPath}`);

    const UriApi = this._vscode?.Uri;
    const windowApi = this._vscode?.window;
    if (!UriApi || typeof UriApi.file !== 'function' || !windowApi) {
      throw new Error('ide_open_file: 宿主缺少 Uri/window API');
    }

    const uri = UriApi.file(absolutePath);
    const rawLine = Number(payload?.line);
    const line = Number.isFinite(rawLine) && rawLine > 0 ? Math.floor(rawLine) - 1 : 0;

    const RangeCtor = this._vscode?.Range;
    const PositionCtor = this._vscode?.Position;
    const options = { preview: false };
    if (typeof RangeCtor === 'function' && typeof PositionCtor === 'function') {
      const position = new PositionCtor(Math.max(0, line), 0);
      options.selection = new RangeCtor(position, position);
    }

    await windowApi.showTextDocument(uri, options);
  }

  /* ---------------------------------------------------------------- *
   * 推送
   * ---------------------------------------------------------------- */

  /**
   * 推送雷达更新。视图未打开时静默跳过（不缓存，避免陈旧推送）。
   * @param {object} radarState ThrashRadar 的状态对象
   * @returns {boolean} 是否真的投递
   */
  pushRadarUpdate(radarState) {
    return this.pushEvent(RADAR_EVENT, buildRadarPayload(radarState));
  }

  /**
   * 推送任意宿主事件。
   * @param {string} event
   * @param {object} payload
   * @returns {boolean}
   */
  pushEvent(event, payload) {
    const webview = this._view?.webview;
    if (!webview || typeof webview.postMessage !== 'function') return false;
    const name = safeText(event);
    if (!name) return false;
    return this._post(webview, { type: EVENT_TYPE, event: name, payload: payload ?? null });
  }

  _post(webview, message) {
    if (!webview || typeof webview.postMessage !== 'function') return false;
    try {
      // postMessage 返回 Thenable；这里不等待，也不让它产生未处理拒绝。
      Promise.resolve(webview.postMessage(message)).catch((error) =>
        this._notifyError(error instanceof Error ? error : new Error(String(error))),
      );
      return true;
    } catch (error) {
      this._notifyError(error instanceof Error ? error : new Error(String(error)));
      return false;
    }
  }

  _notifyError(error) {
    if (!this._onError) return;
    try {
      this._onError(error);
    } catch {
      // 观测钩子异常不得影响消息泵。
    }
  }

  dispose() {
    this._disposeViewSubscriptions();
    this._view = null;
  }
}

export default { WebviewProvider, VIEW_TYPE, injectCspAndNonce, buildRadarPayload, buildCspContent };
