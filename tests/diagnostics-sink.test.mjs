import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DIAGNOSTICS_REL_PATH,
  DiagnosticsSink,
  buildDiagnosticsSnapshot,
  partitionDiagnosticsIntoChunks,
} from '../src/diagnostics-sink.mjs';
import { DiagnosticSeverity, Uri, createDiagnostic, createVscodeMock } from './vscode-mock.mjs';

const FIXED_TIME = '2026-01-02T03:04:05.000Z';
const tempDirs = [];

function makeWorkspace(prefix = 'dsh-sink-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function byteLength(snapshot) {
  return Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
}

function countItemsInFiles(snapshot) {
  const counts = { errors: 0, warnings: 0 };
  const errorFiles = new Set();
  for (const file of snapshot.files) {
    for (const item of file.items) {
      if (item.s === 'E') {
        counts.errors += 1;
        errorFiles.add(file.path);
      } else if (item.s === 'W') {
        counts.warnings += 1;
      }
    }
  }
  return { ...counts, errorFiles: errorFiles.size };
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test('buildDiagnosticsSnapshot 输出紧凑 Schema，且只保留 Error/Warning', () => {
  const ws = makeWorkspace();
  const fileA = path.join(ws, 'src', 'a.ts');
  const fileB = path.join(ws, 'lib', 'b.ts');

  const snapshot = buildDiagnosticsSnapshot({
    workspaceRoot: ws,
    updatedAt: FIXED_TIME,
    entries: [
      [
        Uri.file(fileA),
        [
          createDiagnostic({ message: 'cannot find name X', severity: 0, line: 2, character: 4, source: 'ts', code: 2304 }),
          createDiagnostic({ message: 'unused variable', severity: 1, line: 9, character: 0 }),
          createDiagnostic({ message: 'information only', severity: DiagnosticSeverity.Information, line: 1 }),
          createDiagnostic({ message: 'hint only', severity: DiagnosticSeverity.Hint, line: 1 }),
        ],
      ],
      [Uri.file(fileB), [createDiagnostic({ message: 'type mismatch', severity: 0, line: 0, character: 7, source: 'tsserver' })]],
    ],
  });

  assert.equal(snapshot.schemaVersion, 1);
  assert.equal(snapshot.workspace, path.resolve(ws));
  assert.equal(snapshot.updatedAt, FIXED_TIME);
  assert.deepEqual(snapshot.counts, { errors: 2, warnings: 1, errorFiles: 2 });

  assert.deepEqual(snapshot.files.map((file) => file.path), ['lib/b.ts', 'src/a.ts']);

  const srcItems = snapshot.files[1].items;
  assert.deepEqual(srcItems[0], {
    s: 'E',
    l: 3,
    c: 5,
    src: 'ts',
    code: '2304',
    msg: 'cannot find name X',
  });
  assert.deepEqual(srcItems[1], { s: 'W', l: 10, c: 1, src: 'mock', code: '', msg: 'unused variable' });
  assert.deepEqual(countItemsInFiles(snapshot), snapshot.counts);
});

test('buildDiagnosticsSnapshot 过滤工作区外文件与固定排除目录', () => {
  const ws = makeWorkspace();
  const excluded = [
    'node_modules/pkg/index.ts',
    'dist/bundle.js',
    'build/out.js',
    '.git/hooks/script.sh',
    '.agents/ide-bridge/diagnostics.json',
    'src/node_modules/nested.ts',
  ].map((rel) => path.join(ws, rel));

  const entries = excluded.map((file) => [
    Uri.file(file),
    [createDiagnostic({ message: 'should be excluded' })],
  ]);
  entries.push([Uri.file(path.join(ws, 'src', 'buildinfo.ts')), [createDiagnostic({ message: 'kept' })]]);
  entries.push([Uri.file(path.join(ws, '..', 'outside.ts')), [createDiagnostic({ message: 'outside' })]]);

  const snapshot = buildDiagnosticsSnapshot({ workspaceRoot: ws, entries, updatedAt: FIXED_TIME });
  assert.deepEqual(snapshot.files.map((file) => file.path), ['src/buildinfo.ts']);
  assert.deepEqual(snapshot.counts, { errors: 1, warnings: 0, errorFiles: 1 });
});

test('buildDiagnosticsSnapshot 截断超长消息并支持扁平诊断条目', () => {
  const ws = makeWorkspace();
  const file = path.join(ws, 'src', 'long.ts');
  const maxMsgLen = 12;

  const snapshot = buildDiagnosticsSnapshot({
    workspaceRoot: ws,
    updatedAt: FIXED_TIME,
    maxMsgLen,
    entries: [
      {
        uri: Uri.file(file),
        message: 'a very long diagnostic message that must be truncated',
        severity: DiagnosticSeverity.Warning,
        range: { start: { line: 0, character: 0 } },
      },
    ],
  });

  const item = snapshot.files[0].items[0];
  assert.ok(item.msg.length <= maxMsgLen);
  assert.ok(item.msg.endsWith('…'));
  assert.equal(item.s, 'W');
});

test('buildDiagnosticsSnapshot 支持字符串 / file URL 形式的路径并输出 POSIX 相对路径', () => {
  const ws = makeWorkspace();
  const abs = path.join(ws, 'src', 'sub', 'a.ts');
  const fileUrl = `file:///${abs.replace(/\\/g, '/')}`;

  const snapshot = buildDiagnosticsSnapshot({
    workspaceRoot: ws,
    updatedAt: FIXED_TIME,
    entries: [
      [fileUrl, [createDiagnostic({ message: 'from url' })]],
      ['src/sub/plain.ts', [createDiagnostic({ message: 'from string' })]],
      [{ scheme: 'git', path: '/virtual/x', toString: () => 'git://virtual/x' }, [createDiagnostic()]],
    ],
  });

  assert.deepEqual(snapshot.files.map((file) => file.path), ['src/sub/a.ts', 'src/sub/plain.ts']);
  assert.ok(snapshot.files.every((file) => !file.path.includes('\\')));
});

test('buildDiagnosticsSnapshot 按 maxErrors / maxWarnings 裁剪条数', () => {
  const ws = makeWorkspace();
  const entries = [];
  for (const name of ['a', 'b', 'c']) {
    const errors = [];
    const warnings = [];
    for (let i = 0; i < 10; i += 1) {
      errors.push(createDiagnostic({ message: `err ${name}${i}`, severity: 0, line: i }));
      warnings.push(createDiagnostic({ message: `warn ${name}${i}`, severity: 1, line: i }));
    }
    entries.push([Uri.file(path.join(ws, `${name}.ts`)), [...errors, ...warnings]]);
  }

  const snapshot = buildDiagnosticsSnapshot({
    workspaceRoot: ws,
    entries,
    updatedAt: FIXED_TIME,
    maxErrors: 5,
    maxWarnings: 2,
  });

  assert.equal(snapshot.counts.errors, 5);
  assert.equal(snapshot.counts.warnings, 2);
  assert.deepEqual(countItemsInFiles(snapshot), snapshot.counts);
});

test('buildDiagnosticsSnapshot 字节超限时先裁 Warning 再裁尾部 Error', () => {
  const ws = makeWorkspace();
  const entries = [];
  for (let i = 0; i < 12; i += 1) {
    entries.push([Uri.file(path.join(ws, `err-${i}.ts`)), [createDiagnostic({ message: 'E'.repeat(160), severity: 0 })]]);
    entries.push([Uri.file(path.join(ws, `warn-${i}.ts`)), [createDiagnostic({ message: 'W'.repeat(160), severity: 1 })]]);
  }

  const maxBytes = 1500;
  const snapshot = buildDiagnosticsSnapshot({ workspaceRoot: ws, entries, updatedAt: FIXED_TIME, maxBytes });
  const bytes = byteLength(snapshot);

  assert.ok(bytes < maxBytes, `序列化 ${bytes} 字节应严格小于 ${maxBytes}`);
  assert.equal(snapshot.counts.warnings, 0, 'Warning 应被优先裁掉');
  assert.ok(snapshot.counts.errors > 0, '至少应保留一条 Error');
  assert.ok(snapshot.counts.errors < 12, 'Error 也应被裁剪');
  assert.deepEqual(countItemsInFiles(snapshot), snapshot.counts);
  for (const file of snapshot.files) {
    for (const item of file.items) assert.equal(item.s, 'E');
  }
});

test('buildDiagnosticsSnapshot 无诊断与非法输入时给出空快照', () => {
  const ws = makeWorkspace();
  for (const entries of [undefined, null, [], 'nonsense', 42]) {
    const snapshot = buildDiagnosticsSnapshot({ workspaceRoot: ws, entries, updatedAt: FIXED_TIME });
    assert.deepEqual(snapshot.files, []);
    assert.deepEqual(snapshot.counts, { errors: 0, warnings: 0, errorFiles: 0 });
    assert.equal(snapshot.schemaVersion, 1);
  }
  assert.throws(() => buildDiagnosticsSnapshot({ workspaceRoot: '' }), TypeError);
  assert.throws(() => buildDiagnosticsSnapshot({ updatedAt: FIXED_TIME }), TypeError);
});

test('DiagnosticsSink 构造校验与 diagnosticsPath/limits 暴露', () => {
  const ws = makeWorkspace();
  assert.throws(() => new DiagnosticsSink({ workspaceRoot: ws }), TypeError);
  assert.throws(
    () => new DiagnosticsSink({ vscodeApi: {}, workspaceRoot: ws }),
    TypeError,
  );
  assert.throws(
    () => new DiagnosticsSink({ vscodeApi: { languages: { getDiagnostics() {}, onDidChangeDiagnostics() {} } }, workspaceRoot: '' }),
    TypeError,
  );

  const mock = createVscodeMock();
  const sink = new DiagnosticsSink({ vscodeApi: mock.vscode, workspaceRoot: ws });
  assert.equal(sink.workspaceRoot, path.resolve(ws));
  assert.equal(sink.diagnosticsPath, path.join(ws, '.agents', 'ide-bridge', 'diagnostics.json'));
  assert.equal(sink.diagnosticsPath.endsWith(path.join('.agents', 'ide-bridge', 'diagnostics.json')), true);
  assert.equal(DIAGNOSTICS_REL_PATH, '.agents/ide-bridge/diagnostics.json');
  assert.deepEqual(sink.limits, { maxErrors: 50, maxWarnings: 30, maxMsgLen: 240, maxBytes: 16384 });
  assert.equal(sink.enabled, true);
  assert.equal(sink.getLatestSnapshot(), null);
  sink.dispose();
});

test('DiagnosticsSink.flushNow 立即采集并原子写入 diagnostics.json', () => {
  const ws = makeWorkspace();
  const mock = createVscodeMock();
  const sink = new DiagnosticsSink({ vscodeApi: mock.vscode, workspaceRoot: ws, debounceMs: 1000 });
  try {
    mock.setFileDiagnostics(path.join(ws, 'src', 'a.ts'), [
      createDiagnostic({ message: 'boom', severity: 0, line: 1, character: 2 }),
    ]);
    assert.equal(fs.existsSync(sink.diagnosticsPath), false);

    const snapshot = sink.flushNow();
    assert.equal(snapshot.counts.errors, 1);
    assert.equal(sink.getLatestSnapshot(), snapshot);

    assert.equal(fs.existsSync(sink.diagnosticsPath), true);
    const written = JSON.parse(fs.readFileSync(sink.diagnosticsPath, 'utf8'));
    assert.deepEqual(written, snapshot);
    const dirNames = fs.readdirSync(path.dirname(sink.diagnosticsPath));
    assert.ok(!dirNames.some((name) => name.includes('.tmp.')), '不应残留临时文件');
  } finally {
    sink.dispose();
  }
});

test('DiagnosticsSink.start 走防抖，多次触发合并为一次更新', async () => {
  const ws = makeWorkspace();
  const mock = createVscodeMock();
  const updates = [];
  const sink = new DiagnosticsSink({
    vscodeApi: mock.vscode,
    workspaceRoot: ws,
    debounceMs: 15,
    onUpdate: (snapshot) => updates.push(snapshot),
  });
  try {
    sink.start();
    sink.start(); // 幂等
    assert.equal(mock.changeListenerCount(), 1);

    mock.setFileDiagnostics(path.join(ws, 'a.ts'), [createDiagnostic({ message: 'x' })]);
    mock.fireChange();
    mock.fireChange();
    mock.fireChange();
    await delay(300);

    assert.equal(updates.length, 1);
    assert.equal(updates[0].counts.errors, 1);
    assert.equal(fs.existsSync(sink.diagnosticsPath), true);
  } finally {
    sink.dispose();
  }
});

test('DiagnosticsSink.setOptions 可关闭/开启采集并更新上限', async () => {
  const ws = makeWorkspace();
  const mock = createVscodeMock();
  const updates = [];
  const sink = new DiagnosticsSink({
    vscodeApi: mock.vscode,
    workspaceRoot: ws,
    debounceMs: 15,
    enabled: false,
    onUpdate: (snapshot) => updates.push(snapshot),
  });
  try {
    sink.start();
    mock.setFileDiagnostics(path.join(ws, 'a.ts'), [createDiagnostic()]);
    mock.fireChange();
    await delay(150);
    assert.equal(updates.length, 0);
    assert.equal(fs.existsSync(sink.diagnosticsPath), false);

    const merged = sink.setOptions({ enabled: true, maxBytes: 800, maxMsgLen: 100 });
    assert.equal(merged.enabled, true);
    assert.equal(merged.maxBytes, 800);
    assert.equal(merged.maxMsgLen, 100);
    assert.equal(sink.enabled, true);

    mock.fireChange();
    await delay(300);
    assert.equal(updates.length, 1);
    assert.ok(byteLength(updates[0]) < 800);

    sink.setOptions({ enabled: false });
    const before = updates.length;
    mock.fireChange();
    await delay(150);
    assert.equal(updates.length, before);
  } finally {
    sink.dispose();
  }
});

test('DiagnosticsSink.dispose 取消定时器、退订监听且幂等', async () => {
  const ws = makeWorkspace();
  const mock = createVscodeMock();
  const updates = [];
  const sink = new DiagnosticsSink({
    vscodeApi: mock.vscode,
    workspaceRoot: ws,
    debounceMs: 20,
    onUpdate: (snapshot) => updates.push(snapshot),
  });
  sink.start();
  mock.fireChange();
  sink.dispose();
  await delay(150);

  assert.equal(updates.length, 0);
  assert.equal(fs.existsSync(sink.diagnosticsPath), false);
  assert.equal(mock.changeListenerCount(), 0);
  assert.equal(sink.getLatestSnapshot(), null);

  sink.dispose(); // 幂等
  assert.equal(sink.flushNow(), null); // dispose 后不写盘
  assert.equal(fs.existsSync(sink.diagnosticsPath), false);
  assert.throws(() => sink.start(), /dispose/);
});

test('DiagnosticsSink 把采集异常交给 onError 而不打断宿主', async () => {
  const ws = makeWorkspace();

  const brokenApi = {
    languages: {
      getDiagnostics() {
        throw new Error('boom');
      },
      onDidChangeDiagnostics() {
        return { dispose() {} };
      },
    },
  };
  const syncErrors = [];
  const syncSink = new DiagnosticsSink({
    vscodeApi: brokenApi,
    workspaceRoot: ws,
    onError: (error) => syncErrors.push(error),
  });
  assert.throws(() => syncSink.flushNow(), /boom/);
  syncSink.dispose();
  assert.equal(syncErrors.length, 0, '显式 flushNow 的错误应由调用方捕获');

  const mock = createVscodeMock();
  mock.vscode.languages.getDiagnostics = () => {
    throw new Error('boom in debounce');
  };
  const asyncErrors = [];
  const sink = new DiagnosticsSink({
    vscodeApi: mock.vscode,
    workspaceRoot: ws,
    debounceMs: 10,
    onError: (error) => asyncErrors.push(error),
  });
  try {
    sink.start();
    mock.fireChange();
    await delay(250);
    assert.equal(asyncErrors.length, 1);
    assert.match(asyncErrors[0].message, /boom in debounce/);
    assert.match(sink.getLastError().message, /boom in debounce/);
  } finally {
    sink.dispose();
  }
});

test('DiagnosticsSink onUpdate 抛错不破坏落盘', () => {
  const ws = makeWorkspace();
  const mock = createVscodeMock();
  mock.setFileDiagnostics(path.join(ws, 'a.ts'), [createDiagnostic()]);
  const sink = new DiagnosticsSink({
    vscodeApi: mock.vscode,
    workspaceRoot: ws,
    onUpdate: () => {
      throw new Error('consumer crashed');
    },
  });
  try {
    const snapshot = sink.flushNow();
    assert.equal(snapshot.counts.errors, 1);
    assert.ok(fs.existsSync(sink.diagnosticsPath));
    assert.match(sink.getLastError().message, /consumer crashed/);
  } finally {
    sink.dispose();
  }
});

/* ------------------------------------------------------------------ *
 * partitionDiagnosticsIntoChunks：路由时多文件域自动强制分块
 * ------------------------------------------------------------------ */

function snapshotOfFiles(files) {
  return {
    schemaVersion: 1,
    workspace: 'C:/ws',
    updatedAt: FIXED_TIME,
    counts: { errors: 0, warnings: 0, errorFiles: 0 },
    files: files.map(({ path: filePath, errors = 0, warnings = 0 }) => ({
      path: filePath,
      items: [
        ...Array.from({ length: errors }, (_, index) => ({ s: 'E', l: index + 1, c: 1, src: 'ts', code: '1', msg: 'e' })),
        ...Array.from({ length: warnings }, (_, index) => ({ s: 'W', l: index + 1, c: 1, src: 'ts', code: '2', msg: 'w' })),
      ],
    })),
  };
}

function ownedFilesOf(chunks) {
  return chunks.flatMap((chunk) => chunk.ownedFiles);
}

test('partitionDiagnosticsIntoChunks：单文件不分块', () => {
  const chunks = partitionDiagnosticsIntoChunks(snapshotOfFiles([{ path: 'src/a.ts', errors: 3 }]));
  assert.equal(chunks.length, 1);
  assert.deepEqual(chunks[0].ownedFiles, ['src/a.ts']);
  assert.equal(chunks[0].errors, 3);
  assert.equal(chunks[0].chunkId, 'chunk-1');
  assert.equal(chunks[0].label, 'src/');
});

test('partitionDiagnosticsIntoChunks：无 Error 时退化为只统计 Warning 文件', () => {
  const chunks = partitionDiagnosticsIntoChunks(
    snapshotOfFiles([
      { path: 'src/a.ts', warnings: 2 },
      { path: 'src/b.ts' },
    ]),
  );
  assert.equal(chunks.length, 1);
  assert.deepEqual(chunks[0].ownedFiles, ['src/a.ts']);
  assert.equal(chunks[0].warnings, 2);
  assert.equal(chunks[0].errors, 0);
});

test('partitionDiagnosticsIntoChunks：多目录自动分块（2–3 块）且 ownedFiles 无重叠', () => {
  const chunks = partitionDiagnosticsIntoChunks(
    snapshotOfFiles([
      { path: 'src/a.ts', errors: 2, warnings: 1 },
      { path: 'src/b.ts', errors: 1 },
      { path: 'tests/c.test.mjs', errors: 2 },
      { path: 'scripts/d.mjs', errors: 1 },
    ]),
  );
  assert.ok(chunks.length >= 2 && chunks.length <= 3, `应分 2–3 块，实际 ${chunks.length}`);

  const owned = ownedFilesOf(chunks);
  assert.deepEqual(
    owned.slice().sort(),
    ['scripts/d.mjs', 'src/a.ts', 'src/b.ts', 'tests/c.test.mjs'].sort(),
  );
  assert.equal(new Set(owned).size, 4, 'ownedFiles 严格互不重叠');
  assert.equal(chunks.reduce((total, chunk) => total + chunk.errors, 0), 6);
  assert.equal(chunks.reduce((total, chunk) => total + chunk.warnings, 0), 1);

  for (const chunk of chunks) {
    assert.ok(chunk.ownedFiles.length > 0);
    assert.match(chunk.chunkId, /^chunk-\d+$/);
    assert.ok(chunk.label.length > 0);
  }
});

test('partitionDiagnosticsIntoChunks：单目录 ≥4 文件均衡分块', () => {
  const chunks = partitionDiagnosticsIntoChunks(
    snapshotOfFiles([
      { path: 'src/a.ts', errors: 4 },
      { path: 'src/b.ts', errors: 3 },
      { path: 'src/c.ts', errors: 2 },
      { path: 'src/d.ts', errors: 1 },
      { path: 'src/e.ts', errors: 1 },
    ]),
    { maxChunks: 3 },
  );

  assert.equal(chunks.length, 3);
  const owned = ownedFilesOf(chunks);
  assert.equal(new Set(owned).size, 5, '每个文件只出现在一个块里');
  assert.equal(chunks.reduce((total, chunk) => total + chunk.errors, 0), 11);
  assert.ok(Math.max(...chunks.map((chunk) => chunk.errors)) <= 6, '按错误数均衡，不把全部文件塞进一块');
  for (const chunk of chunks) {
    assert.equal(chunk.label, 'src/');
    assert.ok(chunk.ownedFiles.length > 0);
  }
});

test('partitionDiagnosticsIntoChunks：maxChunks 限制与空输入兜底', () => {
  const capped = partitionDiagnosticsIntoChunks(
    snapshotOfFiles([
      { path: 'src/a.ts', errors: 1 },
      { path: 'tests/b.test.mjs', errors: 1 },
      { path: 'scripts/c.mjs', errors: 1 },
      { path: 'docs/d.md', errors: 1 },
    ]),
    { maxChunks: 2 },
  );
  assert.equal(capped.length, 2);
  assert.equal(new Set(ownedFilesOf(capped)).size, 4);

  const empty = partitionDiagnosticsIntoChunks({ files: [] });
  assert.equal(empty.length, 1);
  assert.deepEqual(empty[0].ownedFiles, []);
  assert.equal(empty[0].errors, 0);
});
