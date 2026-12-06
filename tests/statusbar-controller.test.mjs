/**
 * tests/statusbar-controller.test.mjs — 状态栏极简胶囊离线单测
 *
 * 覆盖契约里的四条底线：
 *   1) 空闲只报 `AGY 5h xx% · 周 xx% · xxk`，且绝不出现 `82%%`；
 *   2) 纯阈值 warn 不染黄、不换文案；只有 crit 级 FILE_THRASH 才染红；
 *   3) dshActivity 的 running / done / escalated 后缀；
 *   4) tooltip 三段式：Antigravity 额度 / DeepSeek 状态 / 明确分工，
 *      底部附原位可点击的快捷菜单；有 MarkdownString 时可信可点，没有则退回纯文本；
 *   5) 状态栏默认右下角（Right），点击聚焦侧栏而不是弹中间 QuickPick。
 *
 * 生产模块静态 `import 'vscode'`，这里用同步解析钩子把它指向最小替身，
 * 再动态导入被测模块；测试始终注入 vscode-mock，不依赖真实宿主。
 */

import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { test } from 'node:test';

const STUB_URL = new URL('./vscode-api-stub.mjs', import.meta.url).href;

if (typeof nodeModule.registerHooks === 'function') {
  nodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'vscode') return { url: STUB_URL, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
} else {
  // Node 20.x 只有异步 register()：钩子注册后动态导入才会命中。
  nodeModule.register('./vscode-hooks.mjs', import.meta.url);
}

const { StatusBarController } = await import('../src/statusbar-controller.mjs');
const { createVscodeMock } = await import('./vscode-mock.mjs');

const QUOTA = Object.freeze({ fiveHourPct: 82, sevenDayPct: 40 });

const RADAR_OK = Object.freeze({
  level: 'ok',
  contextTokens: 120_000,
  cacheHitPct: 62,
  turnCount: 3,
  stepCount: 12,
  alerts: [],
});

function makeBar() {
  const mock = createVscodeMock();
  const bar = new StatusBarController({ vscodeApi: mock.vscode });
  return { mock, bar };
}

/** 可记录 createStatusBarItem 入参与产物、并可注入 MarkdownString 构造函数的极小宿主。 */
function makeRecordingBar({ markdownString = null, command } = {}) {
  const items = [];
  const vscodeApi = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    ThemeColor: class ThemeColor {
      constructor(id) {
        this.id = String(id);
      }
    },
    window: {
      createStatusBarItem(alignment, priority) {
        const item = {
          alignment,
          priority,
          text: '',
          tooltip: '',
          command: '',
          backgroundColor: undefined,
          name: '',
          show() {},
          hide() {},
          dispose() {},
        };
        items.push(item);
        return item;
      },
    },
  };
  if (typeof markdownString === 'function') vscodeApi.MarkdownString = markdownString;
  const bar = new StatusBarController({
    vscodeApi,
    ...(typeof command === 'string' && command ? { command } : {}),
  });
  return { bar, items };
}

test('空闲态只报额度与上下文，不出现双百分号 / 旧图标 / 轮次分母', () => {
  const { bar } = makeBar();
  const state = bar.update({ quota: QUOTA, radarState: RADAR_OK });

  assert.equal(state.text, 'AGY 5h 82% · 周 40% · 120k');
  assert.ok(!state.text.includes('%%'), '不能出现 82%% 这类双百分号');
  assert.ok(!state.text.includes('$(pulse)'), '不再使用脉冲图标');
  assert.ok(!state.text.includes('TX/'), '不再暴露 TX/4 轮次分母');
  assert.ok(!state.text.includes('Ctx'), '不再用英文 Ctx 缩写');
  assert.equal(state.backgroundColor, undefined, '正常态保持默认底色');
});

test('配额为 null 时三项都用 — 占位，绝不伪造成 0', () => {
  const { bar } = makeBar();
  assert.equal(bar.update({}).text, 'AGY 5h — · 周 — · —');

  const state = bar.update({ quota: { fiveHourPct: null, sevenDayPct: 40 }, radarState: RADAR_OK });
  assert.equal(state.text, 'AGY 5h — · 周 40% · 120k');
});

test('纯阈值 warn 不染黄、也不替换成英文告警', () => {
  const { bar } = makeBar();
  const radarState = {
    ...RADAR_OK,
    level: 'warn',
    alerts: [
      {
        code: 'CACHE_SLOPE',
        level: 'warn',
        message: '上下文成本快速上升：上下文 120,000 tokens 超过警戒线',
        stats: { contextTokens: 120_000, delta: 8000, turnCount: 4 },
      },
    ],
  };

  const state = bar.update({ quota: QUOTA, radarState });
  assert.equal(state.text, 'AGY 5h 82% · 周 40% · 120k');
  assert.equal(state.backgroundColor, undefined, 'warn 不得染黄');
  assert.ok(!state.text.includes('Thrash'), '不再把 warn 渲染成 Thrash 英文告警');
  assert.ok(!state.text.includes('Slope'), '不再把斜率渲染成 Slope 英文告警');
});

test('crit 但不含 FILE_THRASH（例如上下文超限）依然不染红', () => {
  const { bar } = makeBar();
  const state = bar.update({
    quota: QUOTA,
    radarState: {
      ...RADAR_OK,
      level: 'crit',
      alerts: [{ code: 'CACHE_SLOPE', level: 'crit', message: '上下文已达硬阈值' }],
    },
  });

  assert.equal(state.backgroundColor, undefined, '仅 FILE_THRASH crit 才允许染红');
  assert.equal(state.text, 'AGY 5h 82% · 周 40% · 120k');
});

test('crit 级 FILE_THRASH 才用 errorBackground 并给中文短提示', () => {
  const { bar } = makeBar();
  const state = bar.update({
    quota: QUOTA,
    radarState: {
      ...RADAR_OK,
      level: 'crit',
      alerts: [
        {
          code: 'FILE_THRASH',
          level: 'crit',
          file: 'src/a.ts',
          stats: { reads: 4, edits: 5, errors: 2 },
          message: '高频反复编辑：src/a.ts 最近 4 步内改 5 次，且仍有 2 个错误未消除',
        },
      ],
    },
  });

  assert.equal(state.backgroundColor, 'statusBarItem.errorBackground');
  assert.equal(state.text, '$(warning) 同文件反复改错: a.ts');
});

test('FILE_THRASH 只是 warn 档时不变红', () => {
  const { bar } = makeBar();
  const state = bar.update({
    quota: QUOTA,
    radarState: {
      ...RADAR_OK,
      level: 'warn',
      alerts: [{ code: 'FILE_THRASH', level: 'warn', file: 'src/b.ts', stats: { reads: 3, edits: 3 } }],
    },
  });

  assert.equal(state.backgroundColor, undefined);
  assert.equal(state.text, 'AGY 5h 82% · 周 40% · 120k');
});

test('多个死循环文件合并成一条短提示', () => {
  const { bar } = makeBar();
  const state = bar.update({
    quota: QUOTA,
    radarState: {
      ...RADAR_OK,
      level: 'crit',
      alerts: [
        { code: 'FILE_THRASH', level: 'crit', file: 'src/a.ts' },
        { code: 'FILE_THRASH', level: 'crit', file: 'lib/b.ts' },
      ],
    },
  });

  assert.equal(state.backgroundColor, 'statusBarItem.errorBackground');
  assert.equal(state.text, '$(warning) 同文件反复改错: a.ts / b.ts');
});

test('dshActivity 的 running / done / escalated 后缀', () => {
  const { bar } = makeBar();
  const base = { quota: QUOTA, radarState: RADAR_OK };
  const idleText = 'AGY 5h 82% · 周 40% · 120k';

  assert.equal(bar.update({ ...base, dshActivity: { state: 'idle' } }).text, idleText);
  assert.equal(bar.update(base).text, idleText, '未传 dshActivity 时等同于 idle');

  assert.equal(
    bar.update({ ...base, dshActivity: { state: 'running' } }).text,
    `${idleText} | $(sync~spin) DeepSeek 处理中…`,
  );
  assert.equal(
    bar.update({
      ...base,
      dshActivity: { state: 'running', label: 'DeepSeek 正在分诊/修 3 个报错', errorCount: 3 },
    }).text,
    `${idleText} | $(sync~spin) DeepSeek 正在分诊/修 3 个报错`,
  );
  assert.equal(
    bar.update({ ...base, dshActivity: { state: 'done' } }).text,
    `${idleText} | ✓ DeepSeek 已完成 (0 AGY 额度)`,
  );
  assert.equal(
    bar.update({ ...base, dshActivity: { state: 'done', label: 'DeepSeek 已修好 2 个报错' } }).text,
    `${idleText} | ✓ DeepSeek 已修好 2 个报错 (0 AGY 额度)`,
  );
  assert.equal(
    bar.update({ ...base, dshActivity: { state: 'escalated' } }).text,
    `${idleText} | $(question) DeepSeek 需你拍板`,
  );
});

test('非法 / 未知活动态按 idle 处理，不追加任何文字', () => {
  const { bar } = makeBar();
  const idleText = 'AGY 5h 82% · 周 40% · 120k';
  const base = { quota: QUOTA, radarState: RADAR_OK };

  assert.equal(bar.update({ ...base, dshActivity: { state: 'running-maybe' } }).text, idleText);
  assert.equal(bar.update({ ...base, dshActivity: { state: 'running', label: '   ' } }).text, `${idleText} | $(sync~spin) DeepSeek 处理中…`);
  assert.equal(bar.update({ ...base, dshActivity: null }).text, idleText);
  assert.equal(bar.getState().dshActivity.state, 'idle');
});

test('tooltip 分三段：Antigravity 额度 / DeepSeek 状态 / 明确分工', () => {
  const { bar } = makeBar();
  const state = bar.update({
    quota: QUOTA,
    quotaGuard: { synced: true, label: '已同步', allowDowngrade: true },
    radarState: {
      ...RADAR_OK,
      level: 'warn',
      alerts: [{ code: 'CACHE_SLOPE', level: 'warn', message: '上下文成本快速上升' }],
    },
    discovery: { online: true, port: 7777 },
    dshActivity: { state: 'running', label: 'DeepSeek 正在分诊/修 2 个报错', changedFiles: 2, errorCount: 2 },
  });

  const tooltip = state.tooltip;
  assert.ok(tooltip.includes('Antigravity 额度'));
  assert.ok(tooltip.includes('5h: 82% · 周: 40%'));
  assert.ok(tooltip.includes('上下文: 120,000 tokens · 缓存命中: 62%'));
  assert.ok(tooltip.includes('DeepSeek 后台（0 AGY 额度）'));
  assert.ok(tooltip.includes('在线 127.0.0.1:7777'));
  assert.ok(tooltip.includes('当前: DeepSeek 正在分诊/修 2 个报错'));
  assert.ok(tooltip.includes('改动: 2 个文件'));
  assert.ok(tooltip.includes('右侧对话 / Ctrl+I / Tab = Antigravity'));
  assert.ok(tooltip.includes('左侧面板 / 后台自动修错 = DeepSeek (0 AGY 额度)'));
  assert.ok(tooltip.includes('提醒档不改底色'), 'warn 只解释、不染黄');
  assert.ok(tooltip.includes('快捷菜单'), '底部应有原位快捷菜单');
  assert.ok(tooltip.includes('(command:dshBridge.fixDiagnosticsWithDsh)'));
  assert.equal(state.tooltipIsMarkdown, false, 'mock 无 MarkdownString 时优雅退回纯文本');
});

test('状态栏默认右下角（Right）对齐，点击聚焦侧栏而非弹中间 QuickPick', () => {
  const { bar, items } = makeRecordingBar();
  bar.update({ quota: QUOTA, radarState: RADAR_OK });

  assert.equal(items.length, 1);
  assert.equal(items[0].alignment, 2, '默认 StatusBarAlignment.Right（靠右下角）');
  assert.equal(items[0].command, 'workbench.view.extension.dsh-agy-bridge');
  assert.notEqual(items[0].command, 'dshBridge.openQuickActions', '点击不再弹屏幕中间 QuickPick');
});

test('tooltip 底部四个原位命令链接成排，未升级时不出现升级摘要入口', () => {
  const { bar, items } = makeRecordingBar();
  const state = bar.update({ quota: QUOTA, radarState: RADAR_OK });

  assert.equal(typeof items[0].tooltip, 'string');
  const links = [
    'command:dshBridge.fixDiagnosticsWithDsh',
    'command:dshBridge.openChangedFilesDiff',
    'command:dshBridge.handoffPureSnapshot',
    'command:dshBridge.exportSessionLedger',
  ];
  for (const link of links) assert.ok(state.tooltip.includes(`(${link})`), `缺少原位链接 ${link}`);
  assert.ok(!state.tooltip.includes('command:dshBridge.openQuickActions'), '未升级时不该出现升级摘要入口');
});

test('有 MarkdownString 时 tooltip 可信、支持主题图标；escalated 摘要置顶', () => {
  class MarkdownStringMock {
    constructor(value = '') {
      this.value = String(value);
    }
  }

  const { bar, items } = makeRecordingBar({ markdownString: MarkdownStringMock });
  const state = bar.update({ quota: QUOTA, radarState: RADAR_OK, dshActivity: { state: 'escalated' } });

  const tooltip = items[0].tooltip;
  assert.ok(tooltip instanceof MarkdownStringMock, '应使用宿主 MarkdownString');
  assert.equal(tooltip.isTrusted, true, 'command: 链接需要可信 Markdown');
  assert.equal(tooltip.supportThemeIcons, true, '$(tools) 等主题图标需要开启');
  assert.equal(state.tooltipIsMarkdown, true);
  assert.equal(state.tooltip, tooltip.value, 'getState 保留可用于断言的纯文本副本');

  const escalatedAt = tooltip.value.indexOf('(command:dshBridge.openQuickActions)');
  const fixAt = tooltip.value.indexOf('(command:dshBridge.fixDiagnosticsWithDsh)');
  assert.ok(escalatedAt >= 0, 'escalated 时应有升级摘要链接');
  assert.ok(fixAt >= 0);
  assert.ok(escalatedAt < fixAt, '升级摘要链接应置顶一行');
});

test('escalated 时 tooltip 明确说「等你拍板」，桥离线也有中文说明', () => {
  const { bar } = makeBar();
  const state = bar.update({
    quota: QUOTA,
    radarState: RADAR_OK,
    discovery: { online: false, port: null },
    dshActivity: { state: 'escalated' },
  });

  assert.ok(state.tooltip.includes('状态: 离线（独立本地模式）'));
  assert.ok(state.tooltip.includes('当前: 等你拍板'));
  assert.ok(state.tooltip.includes('escalation.md'));
  assert.ok(
    state.tooltip.includes(
      '[$(comment-discussion) 查看/复制 DeepSeek 升级摘要](command:dshBridge.openQuickActions)',
    ),
    '升级摘要入口应可在 tooltip 里原位点击',
  );
});

test('dispose 后不再更新，重复 dispose 不抛错', () => {
  const { bar } = makeBar();
  bar.update({ quota: QUOTA, radarState: RADAR_OK });
  const before = bar.getState().text;

  bar.dispose();
  bar.dispose();
  assert.equal(bar.update({ quota: { fiveHourPct: 1, sevenDayPct: 1 } }).text, before);
});
