import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CODING_RULES_REL_PATH,
  ESCALATION_REL_PATH,
  ESCALATION_SUMMARY_MAX_LINES,
  EXCLUDE_ENTRY,
  IDE_BRIDGE_REL_DIR,
  TRIAGE_RULES_MARKDOWN,
  assertPathInsideWorkspace,
  atomicWriteFile,
  ensureGitInfoExclude,
  ensureIdeBridgeDir,
  hasNewEscalation,
  installWorkspaceCodingRules,
  isCrossDrivePath,
  isUncPath,
  readEscalationSummary,
  resolveWorkspaceRoot,
} from '../src/workspace-hygiene.mjs';

const tempDirs = [];

function makeWorkspace(prefix = 'dsh-hyg-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTempDir(prefix = 'dsh-hyg-aux-') {
  return makeWorkspace(prefix);
}

function countOccurrences(haystack, needle) {
  if (needle === '') return 0;
  return haystack.split(needle).length - 1;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test('常量与契约值固定', () => {
  assert.equal(IDE_BRIDGE_REL_DIR, '.agents/ide-bridge');
  assert.equal(EXCLUDE_ENTRY, '.agents/ide-bridge/');
  assert.equal(CODING_RULES_REL_PATH, '.agents/rules/dsh-ide-coding.md');
});

test('isUncPath 识别双分隔符开头的 UNC 路径', () => {
  assert.equal(isUncPath('\\\\server\\share\\file.txt'), true);
  assert.equal(isUncPath('//server/share/file.txt'), true);
  assert.equal(isUncPath('\\\\?\\C:\\long\\path'), true);
  assert.equal(isUncPath('  //server/share  '), true);
  assert.equal(isUncPath('\\\\'), true);
  assert.equal(isUncPath('//'), true);

  assert.equal(isUncPath('C:\\repo\\file.txt'), false);
  assert.equal(isUncPath('c:/repo/file.txt'), false);
  assert.equal(isUncPath('/home/user/file.txt'), false);
  assert.equal(isUncPath('\\\\'.slice(0, 1)), false);
  assert.equal(isUncPath(''), false);
  assert.equal(isUncPath('   '), false);
  assert.equal(isUncPath(null), false);
  assert.equal(isUncPath(undefined), false);
  assert.equal(isUncPath(42), false);
});

test('isCrossDrivePath 仅在两侧都是 Windows 盘符路径时比较', () => {
  assert.equal(isCrossDrivePath('C:\\repo', 'D:\\other\\file.ts'), true);
  assert.equal(isCrossDrivePath('C:\\repo', 'E:/other/file.ts'), true);
  assert.equal(isCrossDrivePath('c:\\repo', 'C:\\repo\\file.ts'), false);
  assert.equal(isCrossDrivePath('C:\\repo', 'src/a.ts'), false);
  assert.equal(isCrossDrivePath('relative/a', 'relative/b'), false);
  assert.equal(isCrossDrivePath('\\\\server\\share', 'C:\\repo'), false);
  assert.equal(isCrossDrivePath(null, 'C:\\repo'), false);
});

test('resolveWorkspaceRoot 拒绝空值与 UNC', () => {
  const ws = makeWorkspace();
  assert.equal(resolveWorkspaceRoot(ws), path.resolve(ws));

  assert.throws(() => resolveWorkspaceRoot(''), TypeError);
  assert.throws(() => resolveWorkspaceRoot('   '), TypeError);
  assert.throws(() => resolveWorkspaceRoot(null), TypeError);
  assert.throws(
    () => resolveWorkspaceRoot('\\\\server\\share'),
    (err) => err instanceof Error && err.code === 'EUNC',
  );
});

test('assertPathInsideWorkspace 接受工作区内路径并归一化', () => {
  const ws = makeWorkspace();
  assert.equal(assertPathInsideWorkspace(ws, 'src/a.ts'), path.join(ws, 'src', 'a.ts'));
  assert.equal(assertPathInsideWorkspace(ws, 'src/../b.ts'), path.join(ws, 'b.ts'));
  assert.equal(assertPathInsideWorkspace(ws, './nested/deep/c.ts'), path.join(ws, 'nested', 'deep', 'c.ts'));
  assert.equal(assertPathInsideWorkspace(ws, '.'), path.resolve(ws));
  assert.equal(assertPathInsideWorkspace(ws, path.join(ws, 'abs.ts')), path.join(ws, 'abs.ts'));
});

test('assertPathInsideWorkspace 拒绝 .. 越界', () => {
  const ws = makeWorkspace();
  for (const target of ['..', '..\\escape.ts', '../escape.ts', 'src/../../escape.ts']) {
    assert.throws(
      () => assertPathInsideWorkspace(ws, target),
      (err) => err.code === 'EOUTSIDE',
      `应拒绝越界路径: ${target}`,
    );
  }
  assert.throws(
    () => assertPathInsideWorkspace(ws, path.join(ws, '..', 'outside.ts')),
    (err) => err.code === 'EOUTSIDE',
  );
});

test('assertPathInsideWorkspace 拒绝 UNC 与跨盘符', () => {
  const ws = makeWorkspace();
  assert.throws(
    () => assertPathInsideWorkspace(ws, '\\\\server\\share\\x.ts'),
    (err) => err.code === 'EUNC',
  );
  assert.throws(
    () => assertPathInsideWorkspace('\\\\server\\share', 'x.ts'),
    (err) => err.code === 'EUNC',
  );

  if (process.platform === 'win32') {
    const root = path.parse(path.resolve(ws)).root;
    const otherDrive = `${root[0].toLowerCase() === 'z' ? 'Y' : 'Z'}:\\elsewhere\\x.ts`;
    assert.equal(isCrossDrivePath(ws, otherDrive), true);
    assert.throws(
      () => assertPathInsideWorkspace(ws, otherDrive),
      (err) => err.code === 'ECROSS_DRIVE',
    );
  }

  assert.throws(() => assertPathInsideWorkspace('', 'a.ts'), TypeError);
  assert.throws(() => assertPathInsideWorkspace(ws, ''), TypeError);
});

test('ensureGitInfoExclude 在非 git 工作区不写盘', () => {
  const ws = makeWorkspace();
  const result = ensureGitInfoExclude(ws);
  assert.equal(result.updated, false);
  assert.equal(result.excludePath, path.join(ws, '.git', 'info', 'exclude'));
  assert.equal(fs.existsSync(path.join(ws, '.git')), false);
});

test('ensureGitInfoExclude 幂等追加并保留原内容', () => {
  const ws = makeWorkspace();
  fs.mkdirSync(path.join(ws, '.git'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.git', 'info'), { recursive: true });
  const excludePath = path.join(ws, '.git', 'info', 'exclude');
  fs.writeFileSync(excludePath, '# 保留注释\nnode_modules\n', 'utf8');

  const first = ensureGitInfoExclude(ws);
  assert.equal(first.updated, true);
  assert.equal(first.excludePath, excludePath);
  let text = fs.readFileSync(excludePath, 'utf8');
  assert.ok(text.startsWith('# 保留注释\nnode_modules\n'));
  assert.equal(countOccurrences(text, EXCLUDE_ENTRY), 1);
  assert.ok(text.endsWith('\n'));

  const second = ensureGitInfoExclude(ws);
  assert.equal(second.updated, false);
  text = fs.readFileSync(excludePath, 'utf8');
  assert.equal(countOccurrences(text, EXCLUDE_ENTRY), 1);

  // 已有缩进/空格形式的同一行不重复追加。
  fs.writeFileSync(excludePath, `  ${EXCLUDE_ENTRY}  \n`, 'utf8');
  const third = ensureGitInfoExclude(ws);
  assert.equal(third.updated, false);
});

test('ensureGitInfoExclude 处理缺尾换行、缺失 info 目录与自定义条目', () => {
  const ws = makeWorkspace();
  fs.mkdirSync(path.join(ws, '.git'), { recursive: true });
  const excludePath = path.join(ws, '.git', 'info', 'exclude');
  // 目录不存在，文件也不存在 → 自动创建 info/
  const result = ensureGitInfoExclude(ws, '.agents/');
  assert.equal(result.updated, true);
  assert.equal(fs.readFileSync(excludePath, 'utf8'), '.agents/\n');

  const ws2 = makeWorkspace();
  fs.mkdirSync(path.join(ws2, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(ws2, '.git', 'info', 'exclude'), 'node_modules', 'utf8');
  ensureGitInfoExclude(ws2);
  assert.equal(fs.readFileSync(path.join(ws2, '.git', 'info', 'exclude'), 'utf8'), `node_modules\n${EXCLUDE_ENTRY}\n`);

  assert.throws(() => ensureGitInfoExclude(ws, ''), TypeError);
  assert.throws(() => ensureGitInfoExclude(ws, 'a\nb'), TypeError);
});

test('ensureGitInfoExclude 兼容 .git 为文件（worktree / submodule）', () => {
  const parent = makeTempDir('dsh-worktree-');
  const ws = path.join(parent, 'worktree');
  const gitDir = path.join(parent, 'real-git-dir');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(path.join(ws, '.git'), 'gitdir: ../real-git-dir\n', 'utf8');

  const result = ensureGitInfoExclude(ws);
  assert.equal(result.updated, true);
  assert.equal(result.excludePath, path.join(gitDir, 'info', 'exclude'));
  assert.ok(fs.readFileSync(result.excludePath, 'utf8').includes(EXCLUDE_ENTRY));
});

test('ensureIdeBridgeDir 创建桥目录、handoffs 与 git exclude', () => {
  const ws = makeWorkspace();
  fs.mkdirSync(path.join(ws, '.git'), { recursive: true });

  const info = ensureIdeBridgeDir(ws);
  assert.deepEqual(info, {
    bridgeDir: path.join(ws, '.agents', 'ide-bridge'),
    diagnosticsPath: path.join(ws, '.agents', 'ide-bridge', 'diagnostics.json'),
    handoffsDir: path.join(ws, '.agents', 'ide-bridge', 'handoffs'),
  });
  assert.ok(fs.statSync(info.bridgeDir).isDirectory());
  assert.ok(fs.statSync(info.handoffsDir).isDirectory());

  const exclude = fs.readFileSync(path.join(ws, '.git', 'info', 'exclude'), 'utf8');
  assert.equal(countOccurrences(exclude, EXCLUDE_ENTRY), 1);

  // 幂等：重复调用不再追加。
  ensureIdeBridgeDir(ws);
  const excludeAgain = fs.readFileSync(path.join(ws, '.git', 'info', 'exclude'), 'utf8');
  assert.equal(countOccurrences(excludeAgain, EXCLUDE_ENTRY), 1);
});

test('atomicWriteFile 创建父目录、覆盖旧内容且不残留临时文件', () => {
  const ws = makeWorkspace();
  const filePath = path.join(ws, 'nested', 'deep', 'a.txt');

  assert.equal(atomicWriteFile(filePath, 'hello'), path.resolve(filePath));
  assert.equal(fs.readFileSync(filePath, 'utf8'), 'hello');

  atomicWriteFile(filePath, Buffer.from('world', 'utf8'));
  assert.equal(fs.readFileSync(filePath, 'utf8'), 'world');

  const names = fs.readdirSync(path.dirname(filePath));
  assert.deepEqual(names, ['a.txt']);
  assert.ok(!names.some((name) => name.includes('.tmp.')));

  assert.throws(() => atomicWriteFile('   ', 'x'), TypeError);
});

test('installWorkspaceCodingRules 首次创建四阶规范，之后不覆盖用户修改', () => {
  const ws = makeWorkspace();

  const first = installWorkspaceCodingRules(ws);
  assert.equal(first.created, true);
  assert.equal(first.path, path.join(ws, '.agents', 'rules', 'dsh-ide-coding.md'));

  const content = fs.readFileSync(first.path, 'utf8');
  assert.match(content, /四阶分层/);
  for (const tier of ['第一阶', '第二阶', '第三阶', '第四阶']) {
    assert.ok(content.includes(tier), `模板应包含 ${tier}`);
  }
  assert.ok(content.includes('项目附加约定'));

  fs.writeFileSync(first.path, '# 项目自定义\n', 'utf8');
  const second = installWorkspaceCodingRules(ws);
  assert.equal(second.created, false);
  assert.equal(second.path, first.path);
  assert.equal(fs.readFileSync(first.path, 'utf8'), '# 项目自定义\n');
});

test('CODING_RULES_TEMPLATE 内置 Triage & Escalate 分诊规则', () => {
  const ws = makeWorkspace();
  const content = fs.readFileSync(installWorkspaceCodingRules(ws).path, 'utf8');

  assert.ok(content.includes('Triage & Escalate'), '应包含 Triage & Escalate 标题');
  assert.ok(content.includes('**Trivial**'), '应说明 Trivial 直接修');
  assert.ok(content.includes('**Critical**'), '应说明 Critical 停手升级');
  assert.ok(content.includes(ESCALATION_REL_PATH), '应指向 escalation.md');
  assert.ok(content.includes(`不超过 ${ESCALATION_SUMMARY_MAX_LINES} 行`), '应写清 ≤10 行上限');

  for (const field of ['现象', '根因', '涉及接口', '方案 A', '方案 B']) {
    assert.ok(content.includes(field), `升级摘要应包含「${field}」`);
  }

  // 四阶结构仍然保留：这次改动是在其后追加分诊章节，不打断旧契约。
  for (const tier of ['第一阶', '第二阶', '第三阶', '第四阶', '项目附加约定']) {
    assert.ok(content.includes(tier), `模板应仍包含 ${tier}`);
  }
});

test('TRIAGE_RULES_MARKDOWN 与 escalation 常量同源', () => {
  assert.ok(TRIAGE_RULES_MARKDOWN.includes(ESCALATION_REL_PATH));
  assert.ok(TRIAGE_RULES_MARKDOWN.includes(String(ESCALATION_SUMMARY_MAX_LINES)));
  assert.ok(TRIAGE_RULES_MARKDOWN.includes('连续改 2 次报错仍未消除'));
  assert.ok(TRIAGE_RULES_MARKDOWN.includes('不要瞎改'));
});

test('readEscalationSummary 只读、缺失不抛错、内容变化换签名', () => {
  const ws = makeWorkspace();
  const missing = readEscalationSummary(ws);
  assert.equal(missing.exists, false);
  assert.equal(missing.signature, '');
  assert.equal(missing.text, '');
  assert.equal(missing.path, path.join(ws, '.agents', 'ide-bridge', 'escalation.md'));
  assert.equal(fs.existsSync(path.join(ws, '.agents')), false, '只读不应创建工作区目录');

  fs.mkdirSync(path.join(ws, '.agents', 'ide-bridge'), { recursive: true });
  const escalationPath = path.join(ws, '.agents', 'ide-bridge', 'escalation.md');
  fs.writeFileSync(escalationPath, '# 升级摘要\n1) 现象：a\n', 'utf8');

  const first = readEscalationSummary(ws);
  assert.equal(first.exists, true);
  assert.match(first.signature, /^[0-9a-f]{40}$/);
  assert.ok(first.text.includes('现象'));
  assert.ok(first.size > 0);

  // 同内容覆写：签名不变，不应被误判成「新的升级」。
  fs.writeFileSync(escalationPath, '# 升级摘要\n1) 现象：a\n', 'utf8');
  const same = readEscalationSummary(ws);
  assert.equal(same.signature, first.signature);

  // 真正改写：签名变化。
  fs.writeFileSync(escalationPath, '# 升级摘要\n2) 根因：b\n', 'utf8');
  const changed = readEscalationSummary(ws);
  assert.notEqual(changed.signature, first.signature);
  assert.ok(changed.text.includes('根因'));

  // 缺失时再次静默降级（派发后被人工删掉也不应打断心跳）。
  fs.rmSync(escalationPath);
  assert.equal(readEscalationSummary(ws).exists, false);
});

test('hasNewEscalation 只在派发后出现新内容时为真', () => {
  assert.equal(hasNewEscalation('', null), false);
  assert.equal(hasNewEscalation(undefined, undefined), false);
  assert.equal(hasNewEscalation('abc', { exists: false, signature: '' }), false);
  assert.equal(hasNewEscalation('', { exists: true, signature: 'aaa' }), true, '派发前没有、派发后有 → 升级');
  assert.equal(hasNewEscalation('aaa', { exists: true, signature: 'aaa' }), false, '内容没变 → 不算升级');
  assert.equal(hasNewEscalation('aaa', { exists: true, signature: 'bbb' }), true, '内容变了 → 升级');
  assert.equal(hasNewEscalation(null, { exists: true, signature: '' }), false, '空签名不算升级');
});
