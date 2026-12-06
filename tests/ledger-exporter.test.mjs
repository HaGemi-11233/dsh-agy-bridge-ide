/**
 * tests/ledger-exporter.test.mjs — 三根发现 + 火焰账单 + 433B 换仓快照 离线单测
 *
 * 纯临时目录、纯 Node 内置模块；**不使用 child_process**。
 * 运行：node --test --test-isolation=none tests/ledger-exporter.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  discoverAntigravityRoots,
  readSummariesFromRoot,
  findLatestActiveTranscript,
  listAllRootSessions,
  evaluateQuotaSyncGuard,
  parseSqliteDatetime,
  fileUriToPath,
} from '../src/data-roots.mjs';

import {
  parseTranscriptForLedger,
  renderLedgerMarkdown,
  exportLedgerToFile,
  buildPureHandoffSnapshot,
  truncateUtf8,
  stripSystemShells,
  toolKey,
} from '../src/ledger-exporter.mjs';

/* ------------------------------------------------------------------ *
 * 临时目录设施
 * ------------------------------------------------------------------ */

function makeTempDir(t) {
  let base;
  try {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ledger-test-'));
  } catch {
    base = fs.mkdtempSync(path.join(process.cwd(), '.agy-ledger-test-'));
  }
  t.after(() => {
    try {
      fs.rmSync(base, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });
  return base;
}

/** 在 homeDir 下造 `<root>/brain/<cid>/.system_generated/logs/transcript.jsonl`。 */
function writeTranscript(homeDir, sourceAppDir, conversationId, records, mtimeMs) {
  const logDir = path.join(
    homeDir,
    '.gemini',
    sourceAppDir,
    'brain',
    conversationId,
    '.system_generated',
    'logs',
  );
  fs.mkdirSync(logDir, { recursive: true });
  const file = path.join(logDir, 'transcript.jsonl');
  const body = records.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n');
  fs.writeFileSync(file, `${body}\n`, 'utf8');
  if (typeof mtimeMs === 'number') {
    const when = new Date(mtimeMs);
    fs.utimesSync(file, when, when);
  }
  return file;
}

function jsonlOf(records) {
  return records.map((r) => JSON.stringify(r)).join('\n');
}

/** 用 node:sqlite 造一个最小 conversation_summaries 表；不可用时返回 false。 */
async function createSummaryDb(dbPath, rows) {
  try {
    const { DatabaseSync } = await import('node:sqlite');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id text PRIMARY KEY,
          title text NOT NULL DEFAULT '',
          preview text NOT NULL DEFAULT '',
          step_count integer NOT NULL DEFAULT 0,
          last_modified_time datetime NOT NULL,
          workspace_uris text NOT NULL,
          status text NOT NULL DEFAULT '',
          source text NOT NULL DEFAULT '',
          project_id text NOT NULL DEFAULT '',
          agent_name text NOT NULL DEFAULT '',
          parent_conversation_id text NOT NULL DEFAULT '',
          nesting_depth integer NOT NULL DEFAULT 0,
          not_fully_idle numeric NOT NULL DEFAULT false,
          killed numeric NOT NULL DEFAULT false,
          last_user_input_time datetime NOT NULL,
          last_user_input_step_index integer NOT NULL DEFAULT -1,
          app_data_dir text NOT NULL DEFAULT '',
          group_id text NOT NULL DEFAULT ''
        )`);
      const stmt = db.prepare(`
        INSERT INTO conversation_summaries (
          conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
          status, source, project_id, agent_name, parent_conversation_id, nesting_depth,
          not_fully_idle, killed, last_user_input_time, last_user_input_step_index,
          app_data_dir, group_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const row of rows) {
        stmt.run(
          row.conversationId,
          row.title ?? '',
          row.preview ?? '',
          row.stepCount ?? 0,
          row.lastModifiedTime ?? '2026-12-01 00:00:00.0000000+00:00',
          row.workspaceUris ?? '[]',
          row.status ?? 'CASCADE_RUN_STATUS_IDLE',
          row.source ?? '',
          row.projectId ?? '',
          row.agentName ?? '',
          row.parentConversationId ?? '',
          row.nestingDepth ?? 0,
          row.notFullyIdle ? 1 : 0,
          row.killed ? 1 : 0,
          row.lastUserInputTime ?? row.lastModifiedTime ?? '2026-12-01 00:00:00.0000000+00:00',
          row.lastUserInputStepIndex ?? -1,
          row.appDataDir ?? path.basename(path.dirname(dbPath)),
          row.groupId ?? '',
        );
      }
    } finally {
      db.close();
    }
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ *
 * 合成 transcript 夹具
 * ------------------------------------------------------------------ */

const WS_ROOT = 'E:/proj';

const userContent = [
  '<USER_REQUEST>',
  '需求原文 line1',
  '需求原文 line2',
  '</USER_REQUEST>',
  '<ADDITIONAL_METADATA>',
  'The current local time is: 2026-12-01T00:00:00+08:00.',
  '</ADDITIONAL_METADATA>',
  '<USER_SETTINGS_CHANGE>',
  'The user changed setting `Model Selection` to Gemini 4 Carbon (Medium).',
  '</USER_SETTINGS_CHANGE>',
  '<CONTEXT_SUMMARY>',
  '此前做了很多事。',
  '</CONTEXT_SUMMARY>',
].join('\n');

function tokenStep({ stepIndex, input, cache, output = 10, model = 'gemini-4-carbon-medium', tools = [] }) {
  return {
    step_index: stepIndex,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-12-01T00:00:00Z',
    model,
    input_tokens: input,
    cache_read_tokens: cache,
    output_tokens: output,
    thinking: '',
    tool_calls: tools,
  };
}

/** 双编码路径（模拟 AGY 真实 args 形态）。 */
const enc = (p) => JSON.stringify(p);

function buildFixtureRecords() {
  return [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-01T00:00:00Z',
      content: userContent,
    },
    {
      step_index: 1,
      source: 'SYSTEM_SDK',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-12-01T00:00:01Z',
      content: 'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n[snapshot] Workspace: E:/proj',
    },
    // A: total 100, delta 100；首工具是元工具，应被跳过
    tokenStep({
      stepIndex: 2,
      input: 100,
      cache: 0,
      tools: [
        { name: 'update_focus', args: { focus: '"分析"' } },
        { name: 'read_file', args: { Path: enc('E:/proj/src/a.mjs'), StartLine: '1', EndLine: '20' } },
      ],
    }),
    {
      step_index: 3,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-01T00:00:03Z',
      content: 'OK',
    },
    // B: total 1000, delta 900
    tokenStep({
      stepIndex: 4,
      input: 200,
      cache: 800,
      tools: [{ name: 'read_file', args: { Path: enc('E:/proj/src/a.mjs') } }],
    }),
    // C: total 1300, delta 300
    tokenStep({
      stepIndex: 5,
      input: 300,
      cache: 1000,
      tools: [{ name: 'read_file', args: { Path: enc('E:/proj/src/a.mjs') } }],
    }),
    // D: total 2400, delta 1100
    tokenStep({
      stepIndex: 6,
      input: 400,
      cache: 2000,
      tools: [{ name: 'edit_file', args: { Path: enc('E:/proj/src/a.mjs'), Replacement: '"x"' } }],
    }),
    {
      step_index: 7,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'ERROR',
      error: 'file does not exist',
      created_at: '2026-12-01T00:00:07Z',
      content: 'Encountered error in step execution: file does not exist',
    },
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-01T00:01:00Z',
      content: '<USER_REQUEST>\n第二轮需求\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>',
    },
    // E: total 800, delta -1600（压缩回流）；含 MCP 前缀的 apply_edits
    tokenStep({
      stepIndex: 1,
      input: 500,
      cache: 300,
      tools: [
        { name: 'write_file', args: { Path: enc('E:/proj/src/c.mjs'), Content: '"# c"' } },
        {
          name: 'mcp_agy-fast_fast_apply_edits',
          args: { Edits: [{ Path: enc('E:/proj/src/b.mjs'), Replacement: '"y"' }] },
        },
      ],
    }),
    // F: total 3600, delta 2800（最大尖峰）
    tokenStep({
      stepIndex: 2,
      input: 600,
      cache: 3000,
      tools: [{ name: 'run_command', args: { CommandLine: enc('npm test'), WaitMsBeforeAsync: '5000' } }],
    }),
  ];
}

/* ================================================================== *
 * 一、三根目录发现
 * ================================================================== */

test('discoverAntigravityRoots 映射三根官方目录与 sourceApp', (t) => {
  const home = makeTempDir(t);
  for (const dir of ['antigravity', 'antigravity-ide']) {
    fs.mkdirSync(path.join(home, '.gemini', dir, 'brain'), { recursive: true });
  }

  const roots = discoverAntigravityRoots({ homeDir: home });

  assert.equal(roots.length, 3);
  const byApp = new Map(roots.map((r) => [r.sourceApp, r]));
  assert.deepEqual([...byApp.keys()], ['desktop', 'ide', 'cli']);

  assert.equal(byApp.get('desktop').exists, true);
  assert.equal(byApp.get('ide').exists, true);
  assert.equal(byApp.get('cli').exists, false, '缺失目录应标 exists=false');

  for (const root of roots) {
    assert.ok(path.isAbsolute(root.path));
    assert.equal(root.brainDir, path.join(root.path, 'brain'));
    assert.equal(root.dbPath, path.join(root.path, 'conversation_summaries.db'));
    // 三根路径互不相同
    assert.ok(root.path.includes('.gemini'));
  }

  const paths = new Set(roots.map((r) => path.resolve(r.path)));
  assert.equal(paths.size, 3, '三根路径不应重复');
});

test('discoverAntigravityRoots 支持 customRoots 并去重', (t) => {
  const home = makeTempDir(t);
  const roots = discoverAntigravityRoots({
    homeDir: home,
    customRoots: [
      path.join(home, 'custom-root'),
      { path: path.join(home, '.gemini', 'antigravity'), sourceApp: 'desktop-override' },
    ],
  });

  assert.equal(roots.length, 4, '一个自定义 + 覆盖后的三根');
  const overridden = roots.find((r) => path.resolve(r.path) === path.resolve(home, '.gemini', 'antigravity'));
  assert.equal(overridden.sourceApp, 'desktop-override');
  const custom = roots.find((r) => path.basename(r.path) === 'custom-root');
  assert.ok(custom);
  assert.equal(custom.exists, false);
});

/* ================================================================== *
 * 二、只读摘要表
 * ================================================================== */

test('readSummariesFromRoot 缺失数据库时静默返回空 Map', async (t) => {
  const home = makeTempDir(t);
  const root = path.join(home, '.gemini', 'antigravity');
  fs.mkdirSync(root, { recursive: true });

  const summaries = await readSummariesFromRoot(root);
  assert.ok(summaries instanceof Map);
  assert.equal(summaries.size, 0);

  const bogus = await readSummariesFromRoot(path.join(home, 'nope', 'nothing'));
  assert.ok(bogus instanceof Map);
  assert.equal(bogus.size, 0);
});

test('readSummariesFromRoot 只读解析 workspace_uris 与时间', async (t) => {
  const home = makeTempDir(t);
  const root = path.join(home, '.gemini', 'antigravity');
  const dbPath = path.join(root, 'conversation_summaries.db');

  const created = await createSummaryDb(dbPath, [
    {
      conversationId: 'aaaaaaaa-1111-2222-3333-444444444444',
      title: '样例会话',
      stepCount: 42,
      lastModifiedTime: '2026-12-06 05:07:12.6788947+00:00',
      workspaceUris: JSON.stringify(['file:///e%3A/proj/alpha', 'file:///e%3A/proj/beta']),
      appDataDir: 'antigravity',
    },
  ]);
  if (!created) {
    t.skip('node:sqlite 不可用，跳过真实数据库用例');
    return;
  }

  const summaries = await readSummariesFromRoot(root);
  assert.equal(summaries.size, 1);

  const row = summaries.get('aaaaaaaa-1111-2222-3333-444444444444');
  assert.equal(row.title, '样例会话');
  assert.equal(row.stepCount, 42);
  assert.deepEqual(row.workspaceUris, ['e:/proj/alpha', 'e:/proj/beta']);
  assert.equal(row.workspace, 'e:/proj/alpha');
  assert.equal(row.appDataDir, 'antigravity');
  assert.equal(row.lastModifiedMs, Date.parse('2026-12-06T05:07:12.678Z'));
});

test('fileUriToPath / parseSqliteDatetime 处理官方格式', () => {
  assert.equal(fileUriToPath('file:///e%3A/AGY_Box/dsh-agy-bridge'), 'e:/AGY_Box/dsh-agy-bridge');
  assert.equal(fileUriToPath('file:///c%3A/x'), 'c:/x');
  assert.equal(fileUriToPath(''), '');
  assert.equal(parseSqliteDatetime('2026-12-06 05:07:12.6788947+00:00'), Date.parse('2026-12-06T05:07:12.678Z'));
  assert.equal(parseSqliteDatetime('2026-12-06 05:07:12+00:00'), Date.parse('2026-12-06T05:07:12Z'));
  assert.ok(Number.isNaN(parseSqliteDatetime('not-a-date')));
  assert.ok(Number.isNaN(parseSqliteDatetime(null)));
});

/* ================================================================== *
 * 三、最新活跃会话定位
 * ================================================================== */

test('findLatestActiveTranscript 默认返回全局最新', async (t) => {
  const home = makeTempDir(t);
  const now = Date.now();

  writeTranscript(home, 'antigravity', 'aaaaaaaa-0000-0000-0000-000000000000', buildFixtureRecords(), now - 120000);
  writeTranscript(home, 'antigravity-cli', 'bbbbbbbb-0000-0000-0000-000000000000', buildFixtureRecords(), now);

  const roots = discoverAntigravityRoots({ homeDir: home });
  const latest = await findLatestActiveTranscript({ roots });

  assert.ok(latest);
  assert.equal(latest.conversationId, 'bbbbbbbb-0000-0000-0000-000000000000');
  assert.equal(latest.shortId, 'bbbbbbbb');
  assert.equal(latest.sourceApp, 'cli');
  assert.ok(fs.existsSync(latest.transcriptPath));
  assert.equal(typeof latest.mtimeMs, 'number');
  assert.equal(typeof latest.rootPath, 'string');
  assert.equal(typeof latest.workspace, 'string');
});

test('findLatestActiveTranscript 优先工作区匹配（即使不是最新）', async (t) => {
  const home = makeTempDir(t);
  const now = Date.now();

  // 旧的会话提到 E:/proj/alpha；新的会话只提 E:/other/beta
  writeTranscript(
    home,
    'antigravity',
    'aaaaaaaa-0000-0000-0000-000000000000',
    [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-01T00:00:00Z',
        content: '<USER_REQUEST>\n在 E:\\proj\\alpha 里干活\n</USER_REQUEST>',
      },
    ],
    now - 300000,
  );
  writeTranscript(
    home,
    'antigravity',
    'bbbbbbbb-0000-0000-0000-000000000000',
    [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-01T00:00:00Z',
        content: '<USER_REQUEST>\n在 E:\\other\\beta 里干活\n</USER_REQUEST>',
      },
    ],
    now,
  );

  const roots = discoverAntigravityRoots({ homeDir: home });

  const matched = await findLatestActiveTranscript({ roots, workspaceRoot: 'E:/proj/alpha' });
  assert.equal(matched.conversationId, 'aaaaaaaa-0000-0000-0000-000000000000', '应命中提到该工作区的旧会话');

  const global = await findLatestActiveTranscript({ roots });
  assert.equal(global.conversationId, 'bbbbbbbb-0000-0000-0000-000000000000', '无匹配时回落到全局最新');

  const noMatch = await findLatestActiveTranscript({ roots, workspaceRoot: 'E:/nowhere/at-all' });
  assert.equal(noMatch.conversationId, 'bbbbbbbb-0000-0000-0000-000000000000');
});

test('findLatestActiveTranscript 可通过 conversation_summaries 的 workspace_uris 匹配', async (t) => {
  const home = makeTempDir(t);
  const now = Date.now();
  const rootDir = path.join(home, '.gemini', 'antigravity');

  // transcript 内故意不含工作区路径，只能靠 DB 匹配
  const bare = [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-01T00:00:00Z',
      content: '<USER_REQUEST>\n只是一个问题\n</USER_REQUEST>',
    },
  ];

  writeTranscript(home, 'antigravity', 'aaaaaaaa-0000-0000-0000-000000000000', bare, now - 600000);
  writeTranscript(home, 'antigravity', 'bbbbbbbb-0000-0000-0000-000000000000', bare, now);

  const created = await createSummaryDb(path.join(rootDir, 'conversation_summaries.db'), [
    {
      conversationId: 'aaaaaaaa-0000-0000-0000-000000000000',
      title: 'alpha',
      lastModifiedTime: '2026-12-06 05:07:12.6788947+00:00',
      workspaceUris: JSON.stringify(['file:///e%3A/proj/alpha']),
    },
    {
      conversationId: 'bbbbbbbb-0000-0000-0000-000000000000',
      title: 'beta',
      lastModifiedTime: '2026-12-06 05:07:12.6788947+00:00',
      workspaceUris: JSON.stringify(['file:///e%3A/proj/beta']),
    },
  ]);
  if (!created) {
    t.skip('node:sqlite 不可用，跳过 DB 匹配用例');
    return;
  }

  const roots = discoverAntigravityRoots({ homeDir: home });
  const picked = await findLatestActiveTranscript({ roots, workspaceRoot: 'E:/proj/alpha' });
  assert.equal(picked.conversationId, 'aaaaaaaa-0000-0000-0000-000000000000');
  assert.equal(picked.workspace, 'e:/proj/alpha');
});

test('findLatestActiveTranscript 无任何会话时返回 null', async (t) => {
  const home = makeTempDir(t);
  fs.mkdirSync(path.join(home, '.gemini', 'antigravity', 'brain'), { recursive: true });
  const roots = discoverAntigravityRoots({ homeDir: home });
  assert.equal(await findLatestActiveTranscript({ roots }), null);
});

/* ================================================================== *
 * 四、全部会话聚合
 * ================================================================== */

test('listAllRootSessions 按 mtime 降序、同会话去重保留最新、支持 limit', async (t) => {
  const home = makeTempDir(t);
  const now = Date.now();
  const shared = 'cccccccc-0000-0000-0000-000000000000';

  writeTranscript(home, 'antigravity', 'aaaaaaaa-0000-0000-0000-000000000000', buildFixtureRecords(), now - 30000);
  writeTranscript(home, 'antigravity-cli', 'bbbbbbbb-0000-0000-0000-000000000000', buildFixtureRecords(), now);
  // 同一 conversationId 出现在两个根：旧的 desktop、新的 cli
  writeTranscript(home, 'antigravity', shared, buildFixtureRecords(), now - 900000);
  writeTranscript(home, 'antigravity-cli', shared, buildFixtureRecords(), now - 60000);

  const roots = discoverAntigravityRoots({ homeDir: home });
  const sessions = await listAllRootSessions({ roots, limit: 50 });

  assert.equal(sessions.length, 3, '同 conversationId 应去重');

  const ids = sessions.map((s) => s.conversationId);
  assert.equal(new Set(ids).size, ids.length, '不应有重复 conversationId');

  for (let i = 1; i < sessions.length; i += 1) {
    assert.ok(sessions[i - 1].mtimeMs >= sessions[i].mtimeMs, '必须按 mtimeMs 降序');
  }

  const deduped = sessions.find((s) => s.conversationId === shared);
  assert.equal(deduped.sourceApp, 'cli', '同会话应保留最新的那份');
  assert.equal(deduped.mtimeMs, now - 60000);

  const limited = await listAllRootSessions({ roots, limit: 1 });
  assert.equal(limited.length, 1);
  assert.equal(limited[0].conversationId, 'bbbbbbbb-0000-0000-0000-000000000000');
});

/* ================================================================== *
 * 五、配额同源性守卫
 * ================================================================== */

test('evaluateQuotaSyncGuard：CLI 配额离线 + IDE 近期活跃 → 未同步', () => {
  const now = Date.now();
  const guard = evaluateQuotaSyncGuard({
    quotaStatus: { online: false, loggedIn: true },
    activeSession: { sourceApp: 'ide', mtimeMs: now - 60 * 1000 },
    now,
  });

  assert.deepEqual(guard, {
    synced: false,
    label: '配额源未同步',
    sourceLabel: '配额采样源: agy CLI',
    allowDowngrade: false,
  });
});

test('evaluateQuotaSyncGuard：配额正常 → 已同步', () => {
  const now = Date.now();
  for (const quotaStatus of [
    { online: true },
    'ok',
    'synced',
    { synced: true },
    { status: 'online' },
  ]) {
    const guard = evaluateQuotaSyncGuard({
      quotaStatus,
      activeSession: { sourceApp: 'desktop', mtimeMs: now },
      now,
    });
    assert.equal(guard.synced, true, `quotaStatus=${JSON.stringify(quotaStatus)} 应视为已同步`);
    assert.equal(guard.label, '已同步');
    assert.equal(guard.sourceLabel, '配额采样源: agy CLI');
    assert.equal(guard.allowDowngrade, true);
  }
});

test('evaluateQuotaSyncGuard：stale / 未登录 / 字符串离线 均触发守卫', () => {
  const now = Date.now();
  for (const quotaStatus of ['stale', 'offline', 'unauthenticated', { stale: true }, { loggedIn: false }]) {
    const guard = evaluateQuotaSyncGuard({
      quotaStatus,
      activeSession: { sourceApp: 'desktop', mtimeMs: now - 1000 },
      now,
    });
    assert.equal(guard.synced, false, `quotaStatus=${JSON.stringify(quotaStatus)} 应判未同步`);
    assert.equal(guard.allowDowngrade, false);
  }
});

test('evaluateQuotaSyncGuard：本地会话超过 10 分钟或为 CLI 会话则不触发', () => {
  const now = Date.now();
  const elevenMinutesAgo = now - 11 * 60 * 1000;

  const staleLocal = evaluateQuotaSyncGuard({
    quotaStatus: { online: false },
    activeSession: { sourceApp: 'ide', mtimeMs: elevenMinutesAgo },
    now,
  });
  assert.equal(staleLocal.synced, true, '超过 10 分钟窗口 → 不视为活跃写入');

  const cliSession = evaluateQuotaSyncGuard({
    quotaStatus: { online: false },
    activeSession: { sourceApp: 'cli', mtimeMs: now },
    now,
  });
  assert.equal(cliSession.synced, true, 'CLI 会话不算本地 IDE/Desktop 活跃写入');

  const noSession = evaluateQuotaSyncGuard({ quotaStatus: { online: false }, activeSession: null, now });
  assert.equal(noSession.synced, true);
});

/* ================================================================== *
 * 六、火焰账单解析
 * ================================================================== */

test('parseTranscriptForLedger：总量、增量、尖峰 Top5、重复文件、修改清单', () => {
  const raw = `${jsonlOf(buildFixtureRecords())}\n{"broken":`;
  const parsed = parseTranscriptForLedger(raw, {
    conversationId: 'ffffffff-1111-2222-3333-444444444444',
    sourceApp: 'desktop',
    workspace: 'E:/proj',
    workspaceRoot: WS_ROOT,
  });

  // 汇总
  assert.equal(parsed.totals.turnCount, 2, '两条 USER_INPUT = 2 轮');
  assert.equal(parsed.totals.stepCount, 11, '11 条合法记录');
  assert.equal(parsed.totals.modelStepCount, 6, '6 个 token 步');
  assert.equal(parsed.totals.inputTokens, 2100);
  assert.equal(parsed.totals.cacheReadTokens, 7100);
  assert.equal(parsed.totals.outputTokens, 60);
  assert.equal(parsed.totals.totalInput, 9200);
  assert.equal(parsed.totals.cacheHitPct, 77.2);
  assert.deepEqual(parsed.totals.models, ['gemini-4-carbon-medium']);
  assert.equal(parsed.totals.errorCount, 1);
  assert.equal(parsed.totals.invalidLines, 1, '坏行应被计为 invalidLines 而不是抛错');

  // 增量：A100 B900 C300 D1100 E-1600 F2800
  const tokenSteps = parsed.steps.filter((s) => s.hasTokens);
  assert.deepEqual(
    tokenSteps.map((s) => s.totalInput),
    [100, 1000, 1300, 2400, 800, 3600],
  );
  assert.deepEqual(
    tokenSteps.map((s) => s.deltaInput),
    [100, 900, 300, 1100, -1600, 2800],
  );

  // 尖峰：仅正向 delta，降序取前 5
  assert.equal(parsed.topSpikes.length, 5);
  assert.deepEqual(
    parsed.topSpikes.map((s) => s.deltaInput),
    [2800, 1100, 900, 300, 100],
  );
  assert.equal(parsed.topSpikes[0].summary, 'run_command: npm test');
  assert.equal(parsed.topSpikes[0].toolName, 'run_command');
  // 元工具 update_focus 应被跳过，落到 read_file
  assert.equal(parsed.topSpikes[4].toolName, 'read_file');
  assert.equal(parsed.topSpikes[4].summary, 'read_file: E:/proj/src/a.mjs');

  // 重复文件：只有 src/a.mjs 读写合计 >= 3（3 读 + 1 改 = 4）
  assert.equal(parsed.repeatedFiles.length, 1);
  assert.deepEqual(parsed.repeatedFiles[0], { path: 'src/a.mjs', reads: 3, edits: 1, total: 4 });

  // 修改清单：edit_file + write_file + MCP 前缀 apply_edits 的嵌套 Edits
  assert.deepEqual(parsed.modifiedFiles, ['src/a.mjs', 'src/c.mjs', 'src/b.mjs']);
});

test('stripSystemShells 只保留 USER_REQUEST 原文', () => {
  const cleaned = stripSystemShells(userContent);
  assert.equal(cleaned, '需求原文 line1\n需求原文 line2');
  assert.ok(!cleaned.includes('ADDITIONAL_METADATA'));
  assert.ok(!cleaned.includes('USER_SETTINGS_CHANGE'));
  assert.ok(!cleaned.includes('CONTEXT_SUMMARY'));
  assert.ok(!cleaned.includes('<USER_REQUEST>'));
});

test('firstUserPrompt 为首轮清洗后的纯用户原文', () => {
  const parsed = parseTranscriptForLedger(jsonlOf(buildFixtureRecords()));
  assert.equal(parsed.firstUserPrompt, '需求原文 line1\n需求原文 line2');
});

test('toolKey 剥离 MCP 前缀', () => {
  assert.equal(toolKey('mcp_agy-fast_fast_apply_edits'), 'apply_edits');
  assert.equal(toolKey('mcp_agy-fast_fast_batch_search'), 'fast_batch_search');
  assert.equal(toolKey('edit_file'), 'edit_file');
  assert.equal(toolKey(''), '');
});

/* ================================================================== *
 * 七、Markdown 渲染与落盘
 * ================================================================== */

test('renderLedgerMarkdown 三段结构完整', () => {
  const parsed = parseTranscriptForLedger(jsonlOf(buildFixtureRecords()), {
    conversationId: 'ffffffff-1111-2222-3333-444444444444',
    sourceApp: 'desktop',
    workspace: 'E:/proj',
    workspaceRoot: WS_ROOT,
  });
  const md = renderLedgerMarkdown(parsed);

  // 1) 总览卡片
  assert.match(md, /# 🔥 Token 火焰账单/);
  assert.match(md, /## 1\. 总览/);
  assert.match(md, /会话/);
  assert.match(md, /ffffffff-1111-2222-3333-444444444444/);
  assert.match(md, /desktop/);
  assert.match(md, /gemini-4-carbon-medium/);
  assert.match(md, /2 \/ 11/, '轮次/步数');
  assert.match(md, /2,100 \/ 7,100 \/ 60/, 'Input / Cache Read / Output');
  assert.match(md, /77\.2%/, '缓存命中率');

  // 2) 尖峰火焰榜
  assert.match(md, /## 2\. 高耗尖峰火焰榜/);
  assert.match(md, /Top 5 Cost Spikes/);
  assert.match(md, /🔥 Step \d+ \[\+\d[\d,]* tok\] — run_command: npm test/);

  // 重复文件清单
  assert.match(md, /### 重复操作（>= 3 次）/);
  assert.match(md, /src\/a\.mjs/);

  // 3) 时间线（折叠 details）
  assert.match(md, /## 3\. 纯净对话与工具时间线/);
  assert.match(md, /### 轮次 1/);
  assert.match(md, /<details>/);
  assert.match(md, /<\/details>/);
  assert.match(md, /> 需求原文 line1/, '时间线里应出现纯净用户原文');

  // 闭合标签配平
  const opens = (md.match(/<details>/g) || []).length;
  const closes = (md.match(/<\/details>/g) || []).length;
  assert.equal(opens, closes, '<details> 标签必须配平');
});

test('exportLedgerToFile 落盘并返回 parsed', (t) => {
  const tmp = makeTempDir(t);
  const transcriptPath = path.join(tmp, 'transcript.jsonl');
  fs.writeFileSync(transcriptPath, `${jsonlOf(buildFixtureRecords())}\n`, 'utf8');
  const outputPath = path.join(tmp, 'out', 'ledger.md');

  const result = exportLedgerToFile({
    transcriptPath,
    outputPath,
    meta: { conversationId: 'ffffffff-1111-2222-3333-444444444444', sourceApp: 'desktop', workspaceRoot: WS_ROOT },
  });

  assert.equal(result.outputPath, outputPath);
  assert.ok(fs.existsSync(outputPath));
  const written = fs.readFileSync(outputPath, 'utf8');
  assert.match(written, /## 1\. 总览/);
  assert.equal(result.parsed.totals.stepCount, 11);
  assert.ok(written.includes(renderLedgerMarkdown(result.parsed).trim().slice(0, 40)));
});

/* ================================================================== *
 * 八、433B 纯原文换仓快照
 * ================================================================== */

/** 造一个首轮需求为 `prompt` 的最小 transcript。 */
function writePromptTranscript(tmp, prompt, tools = []) {
  const transcriptPath = path.join(tmp, 'brain', 'eeeeeeee-1111-2222-3333-444444444444', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  const records = [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-01T00:00:00Z',
      content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>`,
    },
    tokenStep({ stepIndex: 1, input: 10, cache: 0, tools }),
  ];
  fs.writeFileSync(transcriptPath, `${jsonlOf(records)}\n`, 'utf8');
  return transcriptPath;
}

test('truncateUtf8 严格按字节截断且不切坏多字节字符', () => {
  const chinese = '这是一个用来测试多字节字符截断的中文句子用于验证边界安全';
  for (const limit of [1, 2, 3, 4, 5, 10, 17, 64]) {
    const out = truncateUtf8(chinese, limit);
    assert.ok(Buffer.byteLength(out, 'utf8') <= limit, `limit=${limit} 时不得超过字节上限`);
    assert.ok(!out.includes('\uFFFD'), `limit=${limit} 时不得出现替换字符（乱码）`);
    assert.ok(chinese.startsWith(out), `limit=${limit} 时应为原文纯前缀（零改写）`);
  }

  // 4 字节 emoji 边界
  const emoji = '😀😀😀😀😀😀😀😀';
  for (let limit = 1; limit <= 16; limit += 1) {
    const out = truncateUtf8(emoji, limit);
    assert.ok(Buffer.byteLength(out, 'utf8') <= limit);
    assert.ok(!out.includes('\uFFFD'));
    assert.ok(emoji.startsWith(out));
  }

  // 未超限时原样返回
  assert.equal(truncateUtf8('短', 220), '短');
});

test('buildPureHandoffSnapshot：中文首轮原文 220B 安全截断、零改写', (t) => {
  const tmp = makeTempDir(t);
  const longPrompt =
    '请把 IDE 会话发现改成三根聚合（desktop/ide/cli），并且把账单按逐步 token 增量排序输出成火焰榜，' +
    '同时给出重复读写文件清单与首轮需求原文的 220 字节切片用于换仓交接。' +
    '必须保证中文多字节字符不被截断成乱码，并且整个过程零模型改写、只做机械切片。';
  assert.ok(Buffer.byteLength(longPrompt, 'utf8') > 220, '夹具本身需超过 220B');

  const transcriptPath = writePromptTranscript(tmp, longPrompt);
  const snap = buildPureHandoffSnapshot({ transcriptPath, workspaceRoot: WS_ROOT });

  assert.equal(snap.shortId, 'eeeeeeee');
  assert.equal(snap.filename, 'handoff-eeeeeeee.md');
  assert.equal(typeof snap.markdown, 'string');

  // 从 markdown 里取出写入的需求原文块
  const match = /需求原文\((\d+)B\):\n([\s\S]*?)\n\n已改文件/.exec(snap.markdown);
  assert.ok(match, '快照必须包含「需求原文(NB):」块');
  const declaredBytes = Number(match[1]);
  const embedded = match[2];

  assert.ok(declaredBytes <= 220, `声明的提示字节 ${declaredBytes} 必须 <= 220`);
  assert.equal(Buffer.byteLength(embedded, 'utf8'), declaredBytes, '声明字节数必须与实际一致');
  assert.ok(embedded.length > 0);
  assert.ok(!embedded.includes('\uFFFD'), '不得出现乱码');
  assert.ok(longPrompt.startsWith(embedded), '必须是原文的纯前缀（0 模型改写）');
});

test('buildPureHandoffSnapshot：短文原样保留 + 诊断计数 + 剪贴板口令', (t) => {
  const tmp = makeTempDir(t);
  const prompt = '修一下 data-roots 的三根发现';
  const transcriptPath = writePromptTranscript(tmp, prompt);

  const snap = buildPureHandoffSnapshot({
    transcriptPath,
    workspaceRoot: WS_ROOT,
    diagnosticsSnapshot: { errors: 2, warnings: 5 },
  });

  // 零改写：原文原样出现
  assert.ok(snap.markdown.includes(prompt), '未超限时原文必须逐字保留');

  // 诊断计数 + 指针
  assert.match(snap.markdown, /诊断: E2 W5 -> \.agents\/ide-bridge\/diagnostics\.json/);

  // 剪贴板口令格式
  assert.equal(
    snap.clipboardPrompt,
    '请先用 read_file 读取 .agents/ide-bridge/handoffs/handoff-eeeeeeee.md 与相关源码继续执行',
  );

  // 硬上限
  assert.ok(snap.byteLength <= 900, `byteLength=${snap.byteLength} 必须 <= 900`);
  assert.equal(snap.byteLength, Buffer.byteLength(snap.markdown, 'utf8'));
});

test('buildPureHandoffSnapshot：诊断快照兼容数组与 severity 形态', (t) => {
  const tmp = makeTempDir(t);
  const transcriptPath = writePromptTranscript(tmp, '检查诊断');

  const fromArrays = buildPureHandoffSnapshot({
    transcriptPath,
    diagnosticsSnapshot: { errors: [{ message: 'a' }], warnings: [{ message: 'b' }, { message: 'c' }] },
  });
  assert.match(fromArrays.markdown, /E1 W2/);

  const fromSeverity = buildPureHandoffSnapshot({
    transcriptPath,
    diagnosticsSnapshot: {
      diagnostics: [
        { severity: 'error' },
        { severity: 'error' },
        { severity: 'warning' },
        { severity: 'hint' },
      ],
    },
  });
  assert.match(fromSeverity.markdown, /E2 W1/);

  const empty = buildPureHandoffSnapshot({ transcriptPath, diagnosticsSnapshot: null });
  assert.match(empty.markdown, /E0 W0/);
});

test('buildPureHandoffSnapshot：超长输入仍守 900B 硬上限', (t) => {
  const tmp = makeTempDir(t);
  const hugePrompt = '超长需求'.repeat(400);
  const manyFiles = Array.from({ length: 12 }, (_, i) => ({
    name: 'write_file',
    args: { Path: enc(`E:/proj/src/deeply/nested/directory/file-${i}.mjs`), Content: '"x"' },
  }));
  const transcriptPath = writePromptTranscript(tmp, hugePrompt, manyFiles);

  const snap = buildPureHandoffSnapshot({
    transcriptPath,
    workspaceRoot: WS_ROOT,
    maxPromptBytes: 4000,
  });

  assert.ok(snap.byteLength <= 900, `硬上限 900B，实际 ${snap.byteLength}`);
  assert.equal(snap.byteLength, Buffer.byteLength(snap.markdown, 'utf8'));
  assert.ok(!snap.markdown.includes('\uFFFD'));
  assert.match(snap.markdown, /\.agents\/ide-bridge\/diagnostics\.json/);
});

test('buildPureHandoffSnapshot：从 transcriptPath 推断 conversationId', (t) => {
  const tmp = makeTempDir(t);
  const transcriptPath = writePromptTranscript(tmp, '推断一下 id');
  const snap = buildPureHandoffSnapshot({ transcriptPath });
  assert.equal(snap.shortId, 'eeeeeeee');
  assert.equal(snap.filename, 'handoff-eeeeeeee.md');
});
