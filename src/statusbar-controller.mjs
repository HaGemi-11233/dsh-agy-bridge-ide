/**
 * src/statusbar-controller.mjs — 状态栏「安静胶囊」
 *
 * 设计取向：状态栏是常驻信息位，绝不能变成打断源。因此这里只做三件事：
 *   1) 空闲时只报一行关键数字：`AGY 5h 62% · 周 40% · 120k`；
 *   2) 只有「同一文件反复改错」这种死循环才染红；纯阈值（上下文到 120k、4 轮、斜率）
 *      一律不改底色、不替换文案——天天亮黄灯只会让人对告警脱敏；
 *   3) 用 `dshActivity` 明确标出 DeepSeek 是否在后台干活（0 AGY 额度），
 *      完整明细（额度 / DeepSeek 状态 / 分工）全部收进 tooltip。
 *
 * 交互：胶囊常驻右下角；鼠标悬停即在原位向上展开 MarkdownString tooltip，
 * 底部一排 `command:` 链接可直接点击（不弹屏幕中间的 QuickPick）。
 * 点击胶囊本身则聚焦左侧 DSH Bridge 侧栏。
 *
 * 依赖注入：`vscodeApi` 默认就是真实 `vscode` 模块，单测可换成轻量替身。
 * 零第三方运行时依赖。
 */

import * as vscode from 'vscode';

/** 点击状态栏默认聚焦的侧栏容器命令（对应 package.json 的 viewsContainers id）。 */
const DEFAULT_COMMAND = 'workbench.view.extension.dsh-agy-bridge';

/** 未知值占位符。 */
const DASH = '—';

/** `dshActivity.state` 的合法取值。 */
const ACTIVITY_STATES = new Set(['idle', 'running', 'done', 'escalated']);

/** DeepSeek 活动态的默认文案（调用方没给 label 时使用）。 */
const DEFAULT_RUNNING_LABEL = 'DeepSeek 处理中…';
const DEFAULT_DONE_LABEL = 'DeepSeek 已完成';

/** 仅当该告警码 + crit 同时成立时才染红。 */
const CRITICAL_ALERT_CODE = 'FILE_THRASH';

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/** 120000 → `120k`；未知 → `—`。 */
function formatTokensShort(value) {
  if (!isFiniteNumber(value) || value < 0) return DASH;
  if (value < 1000) return String(Math.round(value));
  return `${Math.round(value / 1000)}k`;
}

/** 120000 → `120,000`。 */
function formatTokensFull(value) {
  if (!isFiniteNumber(value) || value < 0) return DASH;
  return Math.round(value).toLocaleString('en-US');
}

/** 0.621 → `62%`。 */
function formatPercent(value) {
  if (!isFiniteNumber(value)) return DASH;
  const clamped = Math.max(0, Math.min(100, value));
  return `${Math.round(clamped)}%`;
}

/** 取路径最后一段（`src/a.ts` → `a.ts`），POSIX / Windows 分隔符都认。 */
function baseNameOf(filePath) {
  return String(filePath ?? '')
    .split(/[\\/]/)
    .filter((part) => part !== '')
    .pop() ?? '';
}

/**
 * 状态栏控制器。
 *
 * 用法：
 *   const bar = new StatusBarController({ vscodeApi: vscode });
 *   bar.update({ quota, quotaGuard, radarState, discovery, dshActivity });
 *   bar.dispose();
 */
export class StatusBarController {
  /**
   * @param {object} [options]
   * @param {object} [options.vscodeApi] 注入的 vscode 模块（默认真实模块）
   * @param {string} [options.command] 点击执行命令（默认聚焦左侧 DSH Bridge 侧栏）
   * @param {number} [options.priority=100] 状态栏优先级（越大越靠左）
   * @param {number} [options.alignment] StatusBarAlignment；默认右侧（靠右下角）
   * @param {string} [options.name='DSH Bridge'] 无障碍名称
   */
  constructor(options = {}) {
    const opts = options ?? {};
    this._vscode = opts.vscodeApi ?? vscode;
    this._command = typeof opts.command === 'string' && opts.command ? opts.command : DEFAULT_COMMAND;
    this._priority = isFiniteNumber(opts.priority) ? opts.priority : 100;
    this._alignment =
      isFiniteNumber(opts.alignment) ? opts.alignment : this._vscode?.StatusBarAlignment?.Right ?? 2;
    this._name = typeof opts.name === 'string' && opts.name ? opts.name : 'DSH Bridge';

    this._item = this._createItem();
    this._state = {
      level: 'ok',
      text: '',
      tooltip: '',
      tooltipIsMarkdown: false,
      backgroundColor: undefined,
      dshActivity: { state: 'idle' },
    };
    this._disposed = false;
  }

  /** 当前渲染状态副本（供单测与调试；不含任何密钥）。 */
  getState() {
    return { ...this._state };
  }

  /** 创建状态栏项；宿主缺少该 API 时退化为无副作用替身，保证纯逻辑仍可测。 */
  _createItem() {
    const windowApi = this._vscode?.window;
    let item = null;

    if (windowApi && typeof windowApi.createStatusBarItem === 'function') {
      try {
        item = windowApi.createStatusBarItem(this._alignment, this._priority);
      } catch {
        item = null;
      }
    }

    if (!item) {
      item = {
        text: '',
        tooltip: '',
        command: '',
        backgroundColor: undefined,
        name: '',
        show() {},
        hide() {},
        dispose() {},
      };
    }

    item.name = this._name;
    item.command = this._command;
    return item;
  }

  /** 构造 ThemeColor；宿主没有该类时退回颜色 id 字符串（仍可被断言/降级）。 */
  _themeColor(id) {
    const ThemeColorCtor = this._vscode?.ThemeColor;
    if (typeof ThemeColorCtor === 'function') {
      try {
        return new ThemeColorCtor(id);
      } catch {
        return id;
      }
    }
    return id;
  }

  /**
   * 把 tooltip 文本包装成 `MarkdownString`（可信、支持主题图标），
   * 这样 `command:` 链接能在悬停气泡里原位点击。
   * 宿主（含单测 mock）没有 `MarkdownString` 构造函数时优雅退回纯文本字符串。
   *
   * @param {string} markdown
   * @returns {{ value: string|object, isMarkdown: boolean }}
   */
  _createTooltip(markdown) {
    const text = String(markdown ?? '');
    const MarkdownStringCtor = this._vscode?.MarkdownString;
    if (typeof MarkdownStringCtor !== 'function') return { value: text, isMarkdown: false };

    try {
      const tooltip = new MarkdownStringCtor(text);
      tooltip.isTrusted = true;
      tooltip.supportThemeIcons = true;
      return { value: tooltip, isMarkdown: true };
    } catch {
      return { value: text, isMarkdown: false };
    }
  }

  /**
   * 依据最新配额 / 同源性守卫 / 雷达状态 / DeepSeek 活动态刷新胶囊。
   *
   * @param {object} [input]
   * @param {object|null} [input.quota] `GET /bridge/cli/quota` 的返回
   * @param {{synced?: boolean, label?: string}|null} [input.quotaGuard] evaluateQuotaSyncGuard 的返回
   * @param {object|null} [input.radarState] ThrashRadar.getState() / pollFile() 的返回
   * @param {object|null} [input.activeSession] findLatestActiveTranscript 的返回
   * @param {{online?: boolean, port?: number|null}|null} [input.discovery] getDiscoveryStatus 的返回
   * @param {{state?: 'idle'|'running'|'done'|'escalated', label?: string, changedFiles?: number, errorCount?: number}|null} [input.dshActivity]
   *   DeepSeek 后台活动态；idle / 未传时不追加任何文字。
   */
  update(input = {}) {
    if (this._disposed) return this.getState();
    const payload = input ?? {};

    const radarState = payload.radarState && typeof payload.radarState === 'object' ? payload.radarState : null;
    const quota = payload.quota && typeof payload.quota === 'object' ? payload.quota : null;
    const guard = payload.quotaGuard && typeof payload.quotaGuard === 'object' ? payload.quotaGuard : null;
    const discovery = payload.discovery && typeof payload.discovery === 'object' ? payload.discovery : null;
    const activity = this._normalizeActivity(payload.dshActivity);

    const level = this._normalizeLevel(radarState?.level);
    const synced = guard ? guard.synced !== false : this._quotaLooksSynced(quota);
    const contextTokens = isFiniteNumber(radarState?.contextTokens) ? radarState.contextTokens : null;
    const cacheHitPct = isFiniteNumber(radarState?.cacheHitPct) ? radarState.cacheHitPct : null;
    const turnCount = isFiniteNumber(radarState?.turnCount) ? radarState.turnCount : null;

    // 只有「同一文件反复改错且改动确实没让错误下降」才升级为红色短提示；
    // warn（上下文到 120k / 4 轮 / 斜率）一律保持默认底色。
    const criticalThrash = this._criticalFileThrash(radarState);

    let text;
    let backgroundColor;
    if (criticalThrash.length > 0) {
      text = `${this._renderCriticalThrash(criticalThrash)}${this._renderActivitySuffix(activity)}`;
      backgroundColor = this._themeColor('statusBarItem.errorBackground');
    } else {
      text = `${this._renderQuotaLine({ quota, contextTokens })}${this._renderActivitySuffix(activity)}`;
      backgroundColor = undefined;
    }

    const tooltipText = this._renderTooltip({
      level,
      quota,
      guard,
      synced,
      radarState,
      contextTokens,
      cacheHitPct,
      turnCount,
      discovery,
      activity,
      criticalThrash,
    });
    // 有 MarkdownString 时用可信 Markdown（command: 链接可点、主题图标可用）；
    // 宿主 mock 没有该构造函数时退回纯文本，保证纯逻辑与离线单测仍可跑。
    const tooltip = this._createTooltip(tooltipText);

    this._item.text = text;
    this._item.tooltip = tooltip.value;
    this._item.backgroundColor = backgroundColor;
    this._item.command = this._command;
    if (typeof this._item.name !== 'string' || this._item.name === '') this._item.name = this._name;

    this._state = {
      level,
      text,
      tooltip: tooltipText,
      tooltipIsMarkdown: tooltip.isMarkdown,
      backgroundColor,
      dshActivity: activity,
    };
    this._show();
    return this.getState();
  }

  /** 空闲态主行：`AGY 5h 62% · 周 40% · 120k`。 */
  _renderQuotaLine({ quota, contextTokens }) {
    const five = this._quotaPct(quota, 'fiveHourPct');
    const seven = this._quotaPct(quota, 'sevenDayPct');
    return `AGY 5h ${this._pct(five)} · 周 ${this._pct(seven)} · ${formatTokensShort(contextTokens)}`;
  }

  /** 死循环态：只报最短的中文线索，不再堆英文告警码。 */
  _renderCriticalThrash(alerts) {
    const names = [];
    for (const alert of alerts) {
      const name = baseNameOf(alert?.file);
      if (name && !names.includes(name)) names.push(name);
    }

    if (names.length === 0) return '$(warning) 同文件反复改错';
    const shown = names.slice(0, 2).join(' / ');
    const more = names.length > 2 ? ` 等 ${names.length} 个文件` : '';
    return `$(warning) 同文件反复改错: ${shown}${more}`;
  }

  /** DeepSeek 活动后缀：idle / 未传时完全不追加。 */
  _renderActivitySuffix(activity) {
    const state = activity?.state;
    if (state === 'running') return ` | $(sync~spin) ${activity.label || DEFAULT_RUNNING_LABEL}`;
    if (state === 'done') return ` | ✓ ${activity.label || DEFAULT_DONE_LABEL} (0 AGY 额度)`;
    if (state === 'escalated') return ' | $(question) DeepSeek 需你拍板';
    return '';
  }

  /**
   * tooltip 底部的原位快捷菜单：Markdown `command:` 链接，悬停即展开、直接可点。
   * escalated 时把「查看/复制升级摘要」置顶一行，提醒先拍板再继续。
   */
  _renderQuickLinks(activity) {
    const lines = [];
    if (activity?.state === 'escalated') {
      lines.push('[$(comment-discussion) 查看/复制 DeepSeek 升级摘要](command:dshBridge.openQuickActions)');
      lines.push('');
    }
    lines.push(
      [
        '[$(tools) 让 DeepSeek 修当前报错](command:dshBridge.fixDiagnosticsWithDsh)',
        '[$(diff) 查看 DeepSeek 的代码改动](command:dshBridge.openChangedFilesDiff)',
        '[$(archive) 复制精简交接摘要](command:dshBridge.handoffPureSnapshot)',
        '[$(flame) 导出本次消耗明细](command:dshBridge.exportSessionLedger)',
      ].join(' · '),
    );
    return lines;
  }

  /** 把外部传入的 dshActivity 收敛成可渲染的安全形状（丢弃未知字段与非法状态）。 */
  _normalizeActivity(activity) {
    if (!activity || typeof activity !== 'object') return { state: 'idle' };
    const state = ACTIVITY_STATES.has(activity.state) ? activity.state : 'idle';
    if (state === 'idle') return { state };

    const normalized = { state };
    if (typeof activity.label === 'string' && activity.label.trim() !== '') {
      normalized.label = activity.label.trim();
    }
    if (isFiniteNumber(activity.changedFiles)) {
      normalized.changedFiles = Math.max(0, Math.round(activity.changedFiles));
    }
    if (isFiniteNumber(activity.errorCount)) {
      normalized.errorCount = Math.max(0, Math.round(activity.errorCount));
    }
    return normalized;
  }

  /** 收集 crit 级的 FILE_THRASH 告警（唯一允许染红的情形）。 */
  _criticalFileThrash(radarState) {
    const alerts = Array.isArray(radarState?.alerts) ? radarState.alerts : [];
    return alerts.filter(
      (alert) => alert && String(alert.code || '').toUpperCase() === CRITICAL_ALERT_CODE && alert.level === 'crit',
    );
  }

  /** 三段式 tooltip：Antigravity 额度 / DeepSeek 状态 / 明确分工。 */
  _renderTooltip({
    level,
    quota,
    guard,
    synced,
    radarState,
    contextTokens,
    cacheHitPct,
    turnCount,
    discovery,
    activity,
    criticalThrash,
  }) {
    const five = this._quotaPct(quota, 'fiveHourPct');
    const seven = this._quotaPct(quota, 'sevenDayPct');
    const lines = ['DSH ⇄ AGY Bridge', ''];

    // —— 第一段：Antigravity 额度 ——
    lines.push('Antigravity 额度');
    lines.push(`5h: ${this._pct(five)} · 周: ${this._pct(seven)}`);
    lines.push(`上下文: ${formatTokensFull(contextTokens)} tokens · 缓存命中: ${formatPercent(cacheHitPct)}`);
    lines.push(
      `轮次: ${turnCount === null ? DASH : turnCount} · 步数: ${
        isFiniteNumber(radarState?.stepCount) ? radarState.stepCount : DASH
      }`,
    );

    const model = typeof radarState?.lastModel === 'string' ? radarState.lastModel.trim() : '';
    if (model) lines.push(`最近模型: ${model}`);

    const syncLabel = guard?.label || (synced ? '已同步' : '未同步（数字可能滞后）');
    const quotaNotes = [syncLabel];
    if (quota?.downgradeActive) quotaNotes.push('已降档');
    if (quota?.stale) quotaNotes.push('快照过期');
    lines.push(`配额源: ${quotaNotes.join(' · ')}`);
    if (guard && guard.allowDowngrade === false) lines.push('降档: 已冻结（本地 IDE 活跃，样本可能滞后）');

    const alerts = Array.isArray(radarState?.alerts) ? radarState.alerts : [];
    if (alerts.length === 0) {
      lines.push('告警: 无');
    } else {
      lines.push(`告警: ${alerts.length} 条${criticalThrash.length > 0 ? '（含死循环）' : ''}`);
      for (const alert of alerts.slice(0, 5)) {
        const tag = alert?.level === 'crit' ? '严重' : '提醒';
        lines.push(`- [${tag}] ${String(alert?.message || alert?.code || '').trim()}`);
      }
      if (alerts.length > 5) lines.push(`- …还有 ${alerts.length - 5} 条`);
    }
    if (level === 'warn') lines.push('（提醒档不改底色，避免告警脱敏）');

    // —— 第二段：DeepSeek 后台 ——
    lines.push('');
    lines.push('DeepSeek 后台（0 AGY 额度）');
    if (discovery) {
      const online = discovery.online === true;
      const port = isFiniteNumber(discovery.port) ? `:${discovery.port}` : '';
      lines.push(`状态: ${online ? `在线 127.0.0.1${port}` : '离线（独立本地模式）'}`);
    } else {
      lines.push('状态: 未探测');
    }
    lines.push(`当前: ${this._activityDescription(activity)}`);
    if (isFiniteNumber(activity.changedFiles)) lines.push(`改动: ${activity.changedFiles} 个文件`);
    if (isFiniteNumber(activity.errorCount)) lines.push(`待处理报错: ${activity.errorCount} 个`);

    // —— 第三段：分工 ——
    lines.push('');
    lines.push('分工');
    lines.push('右侧对话 / Ctrl+I / Tab = Antigravity');
    lines.push('左侧面板 / 后台自动修错 = DeepSeek (0 AGY 额度)');

    if (criticalThrash.length > 0) {
      lines.push('');
      lines.push('注意: 检测到同一文件反复改错，建议先收口再继续。');
    }

    // —— 底部：原位可点击的快捷菜单（不再弹屏幕中间的 QuickPick）——
    lines.push('');
    lines.push('---');
    lines.push('**快捷菜单**（鼠标停在这里，原地点击；不会弹中间窗）');
    lines.push(...this._renderQuickLinks(activity));
    return lines.join('\n');
  }

  /** 活动态的完整中文描述（tooltip 用），与状态栏后缀保持同一语义。 */
  _activityDescription(activity) {
    switch (activity?.state) {
      case 'running':
        return activity.label || DEFAULT_RUNNING_LABEL;
      case 'done':
        return `${activity.label || DEFAULT_DONE_LABEL}（15 秒后回到空闲）`;
      case 'escalated':
        return '等你拍板（已写下 escalation.md 升级摘要）';
      default:
        return '空闲（不消耗模型）';
    }
  }

  /** 百分比渲染：未知 → `—`；已知 → `62%`（只拼一个百分号）。 */
  _pct(value) {
    return value === null ? DASH : `${Math.round(Math.max(0, Math.min(100, value)))}%`;
  }

  /** 读取配额百分比；非有限值（含 null）一律返回 null，绝不把 null 当 0。 */
  _quotaPct(quota, key) {
    if (!quota || typeof quota !== 'object') return null;
    const value = quota[key];
    return isFiniteNumber(value) ? value : null;
  }

  /** 没有 guard 时的降级判定：stale / 明确不可用都算「未同步」。 */
  _quotaLooksSynced(quota) {
    if (!quota || typeof quota !== 'object') return false;
    if (quota.stale === true) return false;
    if (quota.available === false) return false;
    if (quota.ok === false) return false;
    return true;
  }

  _normalizeLevel(level) {
    const value = String(level || '').toLowerCase();
    if (value === 'crit' || value === 'critical' || value === 'error') return 'crit';
    if (value === 'warn' || value === 'warning') return 'warn';
    return 'ok';
  }

  _show() {
    try {
      this._item.show?.();
    } catch {
      // 窗口关闭中调用 show 可能抛错，不影响后续状态更新。
    }
  }

  /** 隐藏（不销毁），用于配置关闭状态栏展示的场景。 */
  hide() {
    try {
      this._item.hide?.();
    } catch {
      // 同上：窗口销毁期忽略。
    }
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    try {
      this._item.dispose?.();
    } catch {
      // dispose 期异常不向外抛，避免拖垮 deactivate。
    }
  }
}

export default { StatusBarController };
