import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_RADAR_THRESHOLDS, ThrashRadar } from '../src/thrash-radar.mjs';

const tempDirs = [];

function makeWorkspace(prefix = 'dsh-radar-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function transcriptPath(ws, name = 'transcript.jsonl') {
  const bridgeDir = path.join(ws, '.agents', 'ide-bridge');
  fs.mkdirSync(bridgeDir, { recursive: true });
  return path.join(bridgeDir, name);
}

function writeEntries(file, entries) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n', 'utf8');
}

function appendEntries(file, entries) {
  fs.appendFileSync(file, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n', 'utf8');
}

function plannerCall(name, args) {
  return { PLANNER_RESPONSE: { tool_calls: [{ function: { name, arguments: JSON.stringify(args) } }] } };
}

const read = (target) => plannerCall('read_file', { path: target });
const edit = (target) => plannerCall('edit_file', { path: target });
const usage = ({ input, cache = 0, model = 'mock-model' }) => ({
  usage: { input_tokens: input, cache_read_tokens: cache, model },
});
/** 真实用户回合：checkpoint 记录，与 AGY transcript 的 USER_INPUT 同形。 */
const userTurn = (text = '继续修') => ({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: text });

function findAlert(state, code) {
  return state.alerts.find((alert) => alert.code === code);
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test('默认阈值与状态骨架符合契约', () => {
  assert.equal(DEFAULT_RADAR_THRESHOLDS.fileReadWarn, 3);
  assert.equal(DEFAULT_RADAR_THRESHOLDS.fileEditWarn, 2);
  assert.equal(DEFAULT_RADAR_THRESHOLDS.cacheStepDeltaWarn, 15000);
  assert.equal(DEFAULT_RADAR_THRESHOLDS.cacheStreakDeltaWarn, 8000);
  assert.equal(DEFAULT_RADAR_THRESHOLDS.cacheStreakLength, 3);
  assert.equal(DEFAULT_RADAR_THRESHOLDS.contextWarnTokens, 120000);
  assert.equal(DEFAULT_RADAR_THRESHOLDS.contextCritTokens, 150000);
  assert.equal(DEFAULT_RADAR_THRESHOLDS.turnWarnCount, 4);
  assert.equal(DEFAULT_RADAR_THRESHOLDS.kvPrevContextTokens, 30000);
  assert.equal(DEFAULT_RADAR_THRESHOLDS.kvCacheHitRatioWarn, 0.25);

  const radar = new ThrashRadar();
  const state = radar.getState();
  assert.deepEqual(Object.keys(state).sort(), [
    'alerts',
    'cacheHitPct',
    'contextTokens',
    'conversationPath',
    'fileStats',
    'lastModel',
    'level',
    'stepCount',
    'turnCount',
    'updatedAt',
  ]);
  assert.equal(state.level, 'ok');
  assert.equal(state.turnCount, 0);
  assert.equal(state.stepCount, 0);
  assert.equal(state.contextTokens, 0);
  assert.deepEqual(state.alerts, []);
  assert.deepEqual(state.fileStats, {});
  assert.throws(() => radar.pollFile(''), TypeError);
  assert.throws(() => radar.pollFile(null), TypeError);
});

test('FILE_THRASH warn：同文件读 3 改 2（多路径写法归一化）', () => {
  const ws = makeWorkspace();
  const file = transcriptPath(ws);
  writeEntries(file, [
    read('src/app.mjs'),
    read('src\\app.mjs'),
    read(path.join(ws, 'src', 'app.mjs')),
    edit('src/app.mjs'),
    edit('./src/app.mjs'),
  ]);

  const radar = new ThrashRadar();
  const state = radar.pollFile(file);

  assert.equal(state.level, 'warn');
  assert.deepEqual(state.fileStats['src/app.mjs'], { reads: 3, edits: 2 });
  const alert = findAlert(state, 'FILE_THRASH');
  assert.ok(alert);
  assert.equal(alert.level, 'warn');
  assert.equal(alert.file, 'src/app.mjs');
  assert.equal(alert.stats.reads, 3);
  assert.equal(alert.stats.edits, 2);
  assert.equal(state.conversationPath, path.resolve(file));
});

test('FILE_THRASH 未达阈值时不告警', () => {
  const ws = makeWorkspace();
  const file = transcriptPath(ws);
  writeEntries(file, [read('a.ts'), read('a.ts'), edit('a.ts')]);

  const state = new ThrashRadar().pollFile(file);
  assert.equal(state.level, 'ok');
  assert.deepEqual(state.alerts, []);
  assert.deepEqual(state.fileStats['a.ts'], { reads: 2, edits: 1 });
});

test('FILE_THRASH crit：窗口内改 3 次且错误未下降', () => {
  const ws = makeWorkspace();
  const file = transcriptPath(ws);
  writeEntries(file, [read('a.ts'), read('a.ts'), read('a.ts'), edit('a.ts'), edit('a.ts'), edit('a.ts')]);
  const errorCounts = new Map([['a.ts', 2]]);
  const getFileErrorCount = (relPath) => errorCounts.get(relPath) ?? 0;

  const radar = new ThrashRadar();
  const first = radar.pollFile(file, { getFileErrorCount });
  assert.equal(first.level, 'crit');
  const crit = findAlert(first, 'FILE_THRASH');
  assert.equal(crit.level, 'crit');
  assert.equal(crit.stats.recentEdits, 3);
  assert.equal(crit.stats.errors, 2);
  assert.equal(first.alerts.some((alert) => alert.level === 'warn' && alert.code === 'FILE_THRASH'), false);

  // 错误数下降 → 降级为 warn（读 3 改 3 仍满足 warn 条件）
  errorCounts.set('a.ts', 1);
  const second = radar.pollFile(file, { getFileErrorCount });
  assert.equal(second.alerts.some((alert) => alert.code === 'FILE_THRASH' && alert.level === 'crit'), false);
  assert.equal(second.level, 'warn');

  // 错误数持平（未下降）→ 重新升级为 crit
  const third = radar.pollFile(file, { getFileErrorCount });
  assert.equal(third.level, 'crit');
});

test('FILE_THRASH crit 需要错误探测；窗外编辑与探测异常都不升级', () => {
  const ws = makeWorkspace();

  // 窗外编辑：3 次编辑后经过 9 个其它事件，编辑已滑出最近 8 步窗口
  const windowFile = transcriptPath(ws, 'window.jsonl');
  writeEntries(windowFile, [
    edit('a.ts'),
    edit('a.ts'),
    edit('a.ts'),
    ...Array.from({ length: 9 }, (_, index) => read(`other-${index}.ts`)),
    read('a.ts'),
    read('a.ts'),
    read('a.ts'),
  ]);
  const windowState = new ThrashRadar().pollFile(windowFile, { getFileErrorCount: () => 5 });
  assert.equal(windowState.level, 'warn', '编辑都在最近 8 步之外，不应 crit');
  assert.equal(findAlert(windowState, 'FILE_THRASH').level, 'warn');

  // 窗口内 3 次编辑：没有探测函数 → 最多 warn
  const probeFile = transcriptPath(ws, 'probe.jsonl');
  writeEntries(probeFile, [read('a.ts'), read('a.ts'), read('a.ts'), edit('a.ts'), edit('a.ts'), edit('a.ts')]);
  const radar = new ThrashRadar();

  const withoutProbe = radar.pollFile(probeFile);
  assert.equal(withoutProbe.level, 'warn');
  assert.equal(withoutProbe.alerts.some((alert) => alert.level === 'crit'), false);

  // 错误探测抛错时不得升级为 crit，也不得让轮询失败
  const throwing = radar.pollFile(probeFile, {
    getFileErrorCount: () => {
      throw new Error('probe failed');
    },
  });
  assert.equal(throwing.level, 'warn');
  assert.equal(throwing.alerts.some((alert) => alert.level === 'crit'), false);
});

test('CACHE_SLOPE warn：单步增量 ≥15000', () => {
  const ws = makeWorkspace();
  const file = transcriptPath(ws);
  writeEntries(file, [usage({ input: 10000 }), usage({ input: 30000 })]);

  const state = new ThrashRadar().pollFile(file);
  assert.equal(state.level, 'warn');
  assert.equal(state.turnCount, 0, '纯模型步没有真实用户回合，轮次必须为 0');
  assert.equal(state.stepCount, 2);
  assert.equal(state.contextTokens, 30000);
  assert.equal(state.cacheHitPct, 0);
  const alert = findAlert(state, 'CACHE_SLOPE');
  assert.equal(alert.level, 'warn');
  assert.equal(alert.stats.delta, 20000);
  assert.match(alert.message, /单步增长/);
});

test('CACHE_SLOPE warn：连续 3 步增量 ≥8000', () => {
  const ws = makeWorkspace();
  const file = transcriptPath(ws);
  writeEntries(file, [10000, 20000, 30000, 40000].map((input) => usage({ input })));

  const state = new ThrashRadar().pollFile(file);
  const alert = findAlert(state, 'CACHE_SLOPE');
  assert.equal(alert.level, 'warn');
  assert.equal(alert.stats.streak, 3);
  assert.match(alert.message, /连续 3 步/);
});

test('CACHE_SLOPE warn：上下文超警戒线与轮数超限', () => {
  const ws = makeWorkspace();
  const overContext = transcriptPath(ws, 'context.jsonl');
  writeEntries(overContext, [usage({ input: 130000 })]);
  const contextState = new ThrashRadar().pollFile(overContext);
  assert.equal(contextState.level, 'warn');
  assert.match(findAlert(contextState, 'CACHE_SLOPE').message, /超过警戒线/);

  const manyTurns = transcriptPath(ws, 'turns.jsonl');
  // 4 个真实用户回合 + 每轮 1 步模型调用：轮次必须是 4，而不是模型步数。
  writeEntries(
    manyTurns,
    [1000, 1000, 1000, 1000].flatMap((input, index) => [userTurn(`第 ${index + 1} 轮`), usage({ input })]),
  );
  const turnState = new ThrashRadar().pollFile(manyTurns);
  assert.equal(turnState.level, 'warn');
  const turnAlert = findAlert(turnState, 'CACHE_SLOPE');
  assert.equal(turnAlert.stats.turnCount, 4);
  assert.match(turnAlert.message, /轮仍未收敛/);
});

test('回归：多步工具调用的 2 轮真实 transcript，turnCount 不虚高成步数', () => {
  const ws = makeWorkspace();
  const file = transcriptPath(ws);

  // 真实形态：每轮 1 条用户输入 + 3 个带 token 的模型步（每个模型步都带工具调用）。
  const modelStep = (input, name, args) => ({
    type: 'PLANNER_RESPONSE',
    source: 'MODEL',
    input_tokens: input,
    cache_read_tokens: 0,
    output_tokens: 120,
    tool_calls: [{ name, args }],
  });
  const turnEntries = (turnNo) => [
    userTurn(`第 ${turnNo} 轮用户请求`),
    modelStep(10000, 'read_file', { path: 'src/app.ts' }),
    modelStep(14000, 'edit_file', { path: 'src/app.ts' }),
    modelStep(17000, 'read_file', { path: 'tests/app.test.mjs' }),
  ];

  writeEntries(file, turnEntries(1));
  const radar = new ThrashRadar();
  let state = radar.pollFile(file);
  assert.equal(state.turnCount, 1, '第一轮解析后轮次为 1');
  assert.equal(state.stepCount, 4);

  appendEntries(file, turnEntries(2));
  state = radar.pollFile(file);
  assert.equal(state.turnCount, 2, '2 轮真实对话只能是 2，不能按模型步或工具回调累加');
  assert.equal(state.stepCount, 8);
  assert.notEqual(state.turnCount, state.stepCount);
  assert.equal(state.contextTokens, 17000);
});

test('CACHE_SLOPE crit：上下文 ≥150000 时只报 crit', () => {
  const ws = makeWorkspace();
  const file = transcriptPath(ws);
  writeEntries(file, [usage({ input: 150000 })]);

  const state = new ThrashRadar().pollFile(file);
  assert.equal(state.level, 'crit');
  assert.equal(state.alerts.length, 1);
  const alert = findAlert(state, 'CACHE_SLOPE');
  assert.equal(alert.level, 'crit');
  assert.equal(alert.stats.contextTokens, 150000);
  assert.match(alert.message, /必须压缩/);
});

test('KV_CACHE_BUST：模型切换且命中率 <25% 时 warn', () => {
  const ws = makeWorkspace();
  const file = transcriptPath(ws);
  writeEntries(file, [
    usage({ input: 40000, model: 'model-a' }),
    usage({ input: 49000, cache: 1000, model: 'model-b' }),
  ]);

  const state = new ThrashRadar().pollFile(file);
  assert.equal(state.level, 'warn');
  assert.equal(state.lastModel, 'model-b');
  assert.equal(state.cacheHitPct, 2);
  const alert = findAlert(state, 'KV_CACHE_BUST');
  assert.ok(alert);
  assert.equal(alert.level, 'warn');
  assert.equal(alert.stats.previousModel, 'model-a');
  assert.equal(alert.stats.model, 'model-b');
  assert.equal(alert.stats.cacheHitPct, 2);
  assert.equal(findAlert(state, 'CACHE_SLOPE'), undefined, '单步增量 10000 不应触发 CACHE_SLOPE');

  // 同模型切换不触发
  const sameModel = transcriptPath(ws, 'same-model.jsonl');
  writeEntries(sameModel, [
    usage({ input: 40000, model: 'model-a' }),
    usage({ input: 49000, cache: 1000, model: 'model-a' }),
  ]);
  const sameState = new ThrashRadar().pollFile(sameModel);
  assert.equal(findAlert(sameState, 'KV_CACHE_BUST'), undefined);

  // 命中率不低于 25% 不触发（但增量 29000 会触发 CACHE_SLOPE）
  const warmCache = transcriptPath(ws, 'warm-cache.jsonl');
  writeEntries(warmCache, [
    usage({ input: 40000, model: 'model-a' }),
    usage({ input: 49000, cache: 20000, model: 'model-b' }),
  ]);
  const warmState = new ThrashRadar().pollFile(warmCache);
  assert.equal(findAlert(warmState, 'KV_CACHE_BUST'), undefined);
  assert.ok(findAlert(warmState, 'CACHE_SLOPE'));
});

test('增量读取：追加内容只解析新增字节，计数累计', () => {
  const ws = makeWorkspace();
  const file = transcriptPath(ws);
  writeEntries(file, [read('a.ts'), read('a.ts')]);

  const radar = new ThrashRadar();
  let state = radar.pollFile(file);
  assert.equal(state.fileStats['a.ts'].reads, 2);
  assert.equal(state.stepCount, 2);

  appendEntries(file, [read('a.ts')]);
  state = radar.pollFile(file);
  assert.equal(state.fileStats['a.ts'].reads, 3);
  assert.equal(state.stepCount, 3);
  assert.equal(state.level, 'ok', '只读不改不应告警');
});

test('半行不消费：补齐换行后才计入', () => {
  const ws = makeWorkspace();
  const file = transcriptPath(ws);
  writeEntries(file, [read('a.ts')]);

  const radar = new ThrashRadar();
  let state = radar.pollFile(file);
  assert.equal(state.stepCount, 1);

  const line = JSON.stringify(read('a.ts'));
  fs.appendFileSync(file, line.slice(0, 12), 'utf8');
  state = radar.pollFile(file);
  assert.equal(state.stepCount, 1, '半行不应被解析');
  assert.equal(state.fileStats['a.ts'].reads, 1);

  fs.appendFileSync(file, `${line.slice(12)}\n`, 'utf8');
  state = radar.pollFile(file);
  assert.equal(state.stepCount, 2);
  assert.equal(state.fileStats['a.ts'].reads, 2);
});

test('文件被截断时自动重置 offset 与计数', () => {
  const ws = makeWorkspace();
  const file = transcriptPath(ws);
  writeEntries(file, [read('a.ts'), read('a.ts'), read('a.ts')]);

  const radar = new ThrashRadar();
  let state = radar.pollFile(file);
  assert.equal(state.fileStats['a.ts'].reads, 3);
  assert.equal(state.stepCount, 3);

  writeEntries(file, [read('a.ts')]);
  state = radar.pollFile(file);
  assert.equal(state.fileStats['a.ts'].reads, 1);
  assert.equal(state.stepCount, 1);
});

test('换新文件（rename 覆盖）时自动重置', () => {
  const ws = makeWorkspace();
  const file = transcriptPath(ws);
  writeEntries(file, [read('a.ts'), read('a.ts')]);

  const radar = new ThrashRadar();
  radar.pollFile(file);

  const replacement = transcriptPath(ws, 'replacement.jsonl');
  writeEntries(replacement, [read('b.ts')]);
  fs.renameSync(replacement, file);

  const state = radar.pollFile(file);
  assert.equal(state.fileStats['a.ts'], undefined);
  assert.deepEqual(state.fileStats['b.ts'], { reads: 1, edits: 0 });
  assert.equal(state.stepCount, 1);
});

test('transcript 不存在时返回空状态且不抛错', () => {
  const ws = makeWorkspace();
  const file = transcriptPath(ws, 'missing.jsonl');
  const state = new ThrashRadar().pollFile(file);
  assert.equal(state.level, 'ok');
  assert.equal(state.stepCount, 0);
  assert.equal(state.conversationPath, path.resolve(file));
  assert.deepEqual(state.alerts, []);
});

test('reset 清空全部状态，getState 返回副本', () => {
  const ws = makeWorkspace();
  const file = transcriptPath(ws);
  writeEntries(file, [read('a.ts'), read('a.ts'), read('a.ts'), edit('a.ts'), edit('a.ts')]);

  const radar = new ThrashRadar();
  radar.pollFile(file);
  const first = radar.getState();
  const second = radar.getState();
  assert.deepEqual(first, second);
  first.alerts.push({ code: 'FAKE' });
  first.fileStats['a.ts'].reads = 999;
  assert.equal(radar.getState().alerts.length, second.alerts.length);
  assert.equal(radar.getState().fileStats['a.ts'].reads, 3);

  radar.reset();
  const cleared = radar.getState();
  assert.equal(cleared.level, 'ok');
  assert.equal(cleared.conversationPath, '');
  assert.equal(cleared.stepCount, 0);
  assert.deepEqual(cleared.fileStats, {});
  assert.deepEqual(cleared.alerts, []);
});

test('UNC 路径被忽略，apply_edits/write_file/read_slices 均被识别', () => {
  const ws = makeWorkspace();
  const uncFile = transcriptPath(ws, 'unc.jsonl');
  writeEntries(uncFile, [
    plannerCall('read_file', { path: '\\\\server\\share\\x.ts' }),
    plannerCall('read_file', { path: '//server/share/y.ts' }),
  ]);
  const uncState = new ThrashRadar().pollFile(uncFile);
  assert.deepEqual(uncState.fileStats, {});
  assert.equal(uncState.level, 'ok');

  const multiFile = transcriptPath(ws, 'multi.jsonl');
  writeEntries(multiFile, [
    plannerCall('apply_edits', {
      edits: [
        { path: 'src/x.ts', content: 'a' },
        { path: 'src/y.ts', content: 'b' },
      ],
    }),
    plannerCall('write_file', { file_path: 'src/x.ts', content: 'c' }),
    plannerCall('read_slices', { path: 'src/x.ts', start: 1, end: 2 }),
    read('src/x.ts'),
    read('src/x.ts'),
    { tool_name: 'read_file', tool_input: { path: 'src/y.ts' } },
    { function_call: { name: 'write_file', arguments: JSON.stringify({ path: 'src/x.ts' }) } },
  ]);
  const multiState = new ThrashRadar().pollFile(multiFile);
  assert.deepEqual(multiState.fileStats['src/x.ts'], { reads: 3, edits: 3 });
  assert.deepEqual(multiState.fileStats['src/y.ts'], { reads: 1, edits: 1 });
  assert.equal(multiState.level, 'warn');
});

test('usage 位置容错：PLANNER_RESPONSE.usage / tokens 容器 / 顶层 total_tokens', () => {
  const ws = makeWorkspace();
  const file = transcriptPath(ws);
  writeEntries(file, [
    { PLANNER_RESPONSE: { usage: { input: 10000, cache_read: 0, model: 'm-a' } } },
    { tokens: { input_tokens: 15000, cache_read_tokens: 5000, model: 'm-b' } },
    { usage: { total_tokens: 45000 } },
  ]);

  const state = new ThrashRadar().pollFile(file);
  assert.equal(state.turnCount, 0, '只有模型步、没有 USER_INPUT 时轮次必须为 0');
  assert.equal(state.stepCount, 3);
  assert.equal(state.contextTokens, 45000);
  assert.equal(state.lastModel, 'm-b');
  assert.equal(state.level, 'warn');
  assert.match(findAlert(state, 'CACHE_SLOPE').message, /单步增长/);
});

test('非法 JSON 行被跳过，不影响后续解析', () => {
  const ws = makeWorkspace();
  const file = transcriptPath(ws);
  fs.writeFileSync(
    file,
    ['not json at all', JSON.stringify(read('a.ts')), '{"broken": ', JSON.stringify(edit('a.ts'))].join('\n') + '\n',
    'utf8',
  );

  const state = new ThrashRadar().pollFile(file);
  assert.equal(state.stepCount, 2);
  assert.deepEqual(state.fileStats['a.ts'], { reads: 1, edits: 1 });
});

test('自定义阈值可覆盖默认值，且 thresholds 返回副本', () => {
  const ws = makeWorkspace();
  const file = transcriptPath(ws);
  writeEntries(file, [read('a.ts'), read('a.ts'), edit('a.ts')]);

  const defaultState = new ThrashRadar().pollFile(file);
  assert.equal(defaultState.level, 'ok');

  const strict = new ThrashRadar({ thresholds: { fileReadWarn: 2, fileEditWarn: 1 } });
  const strictState = strict.pollFile(file);
  assert.equal(strictState.level, 'warn');

  const copy = strict.thresholds;
  copy.fileReadWarn = 99;
  assert.equal(strict.thresholds.fileReadWarn, 2);
  assert.equal(strict.thresholds.contextCritTokens, DEFAULT_RADAR_THRESHOLDS.contextCritTokens);
});

test('空 transcript 与目录路径的边界行为', () => {
  const ws = makeWorkspace();
  const empty = transcriptPath(ws, 'empty.jsonl');
  fs.writeFileSync(empty, '', 'utf8');
  const state = new ThrashRadar().pollFile(empty);
  assert.equal(state.level, 'ok');
  assert.equal(state.stepCount, 0);
  assert.equal(state.turnCount, 0);

  const dirAsFile = transcriptPath(ws);
  fs.rmSync(dirAsFile, { force: true });
  fs.mkdirSync(dirAsFile, { recursive: true });
  assert.throws(() => new ThrashRadar().pollFile(dirAsFile), /不是普通文件/);
});
