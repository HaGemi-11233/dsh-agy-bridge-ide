/**
 * workspace-hygiene.mjs
 * 工作区卫生与安全落盘工具（零第三方运行时依赖）。
 *
 * 仅使用 Node.js 内置模块：node:fs / node:path / node:crypto。
 *
 * 设计红线：
 * 1) 桥目录固定在 <workspace>/.agents/ide-bridge/，绝不落盘 ~/.dsh/。
 * 2) 拒绝 UNC 路径（\\server\share、//server/share）与跨盘符路径。
 * 3) 一切写盘走「同目录临时文件 + rename」原子替换，避免读到半截文件。
 *
 * 额外导出（契约之外、供调用方复用）：
 * - resolveWorkspaceRoot(root)：校验并归一化工作区根。
 * - CODING_RULES_REL_PATH：编码规范相对路径。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/** 工作区内桥目录（POSIX 相对写法，拼接时用 path.join 兼容各平台）。 */
export const IDE_BRIDGE_REL_DIR = '.agents/ide-bridge';

/** 写入 .git/info/exclude 的忽略条目。 */
export const EXCLUDE_ENTRY = '.agents/ide-bridge/';

/** 四阶分层编码协作规范在工作区内的相对路径。 */
export const CODING_RULES_REL_PATH = '.agents/rules/dsh-ide-coding.md';

/**
 * DeepSeek 遇到 Critical 报错时写下的《升级摘要》路径。
 * 只给 Main Agent 读这 10 行，避免把整段报错塞进上层上下文。
 */
export const ESCALATION_REL_PATH = '.agents/ide-bridge/escalation.md';

/** 《升级摘要》行数上限：够说清现象/根因/接口/两个方案，又不污染上下文。 */
export const ESCALATION_SUMMARY_MAX_LINES = 10;

const SEPARATOR_RE = /^[\\/]$/;
const WINDOWS_DRIVE_RE = /^([a-zA-Z]):(?:[\\/]|$)/;

function pathError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function asTrimmedString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/**
 * 识别 UNC 路径：以两个反斜杠或两个正斜杠开头（含 \\?\ 与 //?/ 扩展前缀）。
 * 这类路径可能指向另一台机器，一律视为越界。
 */
export function isUncPath(p) {
  if (typeof p !== 'string') return false;
  const s = p.trim();
  if (s.length < 2) return false;
  return SEPARATOR_RE.test(s[0]) && SEPARATOR_RE.test(s[1]);
}

/**
 * Windows 下盘符是否不同（大小写不敏感）。
 * 任一侧不是带盘符的 Windows 路径时返回 false。
 */
export function isCrossDrivePath(basePath, targetPath) {
  const a = WINDOWS_DRIVE_RE.exec(typeof basePath === 'string' ? basePath.trim() : '');
  const b = WINDOWS_DRIVE_RE.exec(typeof targetPath === 'string' ? targetPath.trim() : '');
  if (!a || !b) return false;
  return a[1].toLowerCase() !== b[1].toLowerCase();
}

/**
 * 校验并归一化工作区根目录。
 * @param {string} workspaceRoot
 * @returns {string} 归一化后的绝对路径
 */
export function resolveWorkspaceRoot(workspaceRoot) {
  const raw = asTrimmedString(workspaceRoot);
  if (!raw) throw new TypeError('workspaceRoot 必须是非空字符串');
  if (isUncPath(raw)) throw pathError('EUNC', `拒绝 UNC 工作区路径: ${raw}`);
  const resolved = path.resolve(raw);
  if (isUncPath(resolved)) throw pathError('EUNC', `拒绝 UNC 工作区路径: ${resolved}`);
  return resolved;
}

/**
 * 断言 targetPath 解析后位于 workspaceRoot 内部，返回归一化绝对路径。
 *
 * 拒绝：UNC、跨盘符、`..` 越界（含用绝对路径直接指向工作区外）。
 * 说明：workspaceRoot 本身视为「内部」；符号链接逃逸不在本函数校验范围。
 *
 * @param {string} workspaceRoot
 * @param {string} targetPath 相对路径按 workspaceRoot 解析
 * @returns {string}
 * @throws {Error} code 为 EUNC / ECROSS_DRIVE / EOUTSIDE
 */
export function assertPathInsideWorkspace(workspaceRoot, targetPath) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const target = asTrimmedString(targetPath);
  if (!target) throw new TypeError('targetPath 必须是非空字符串');
  if (isUncPath(target)) throw pathError('EUNC', `拒绝 UNC 目标路径: ${target}`);
  if (isCrossDrivePath(root, target)) {
    throw pathError('ECROSS_DRIVE', `拒绝跨盘符目标路径: ${root} -> ${target}`);
  }

  const resolved = path.resolve(root, target);
  if (isUncPath(resolved)) throw pathError('EUNC', `拒绝 UNC 目标路径: ${resolved}`);

  const rel = path.relative(root, resolved);
  const escapes =
    rel !== '' && (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel));
  if (escapes) {
    throw pathError('EOUTSIDE', `目标路径越出工作区: ${resolved}（工作区 ${root}）`);
  }
  return resolved;
}

/**
 * 原子写文件：同目录写 `.<basename>.tmp.<pid>.<random>`，再 renameSync 替换。
 * 失败时清理临时文件并抛出原错误。
 *
 * @param {string} filePath
 * @param {string|Buffer} content
 * @returns {string} 写入后的绝对路径
 */
export function atomicWriteFile(filePath, content) {
  const raw = asTrimmedString(filePath);
  if (!raw) throw new TypeError('atomicWriteFile: filePath 必须是非空字符串');
  const abs = path.resolve(raw);
  const dir = path.dirname(abs);
  fs.mkdirSync(dir, { recursive: true });

  const tmpName = `.${path.basename(abs)}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(dir, tmpName);
  const data = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ''), 'utf8');

  let fd;
  try {
    fd = fs.openSync(tmpPath, 'wx');
    fs.writeFileSync(fd, data);
    try {
      fs.fsyncSync(fd);
    } catch {
      // fsync 在部分文件系统上不可用；不影响原子替换语义。
    }
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, abs);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      /* ignore */
    }
    throw err;
  }
  return abs;
}

/**
 * 解析 .git 目录。兼容：
 * - 普通仓库：<root>/.git 是目录
 * - worktree / submodule：<root>/.git 是文件，内容形如 `gitdir: <path>`
 * @returns {string|null}
 */
function resolveGitDir(workspaceRoot) {
  const dotGit = path.join(workspaceRoot, '.git');
  let stat;
  try {
    stat = fs.statSync(dotGit);
  } catch {
    return null;
  }
  if (stat.isDirectory()) return dotGit;
  if (!stat.isFile()) return null;

  try {
    const raw = fs.readFileSync(dotGit, 'utf8');
    const match = /^\s*gitdir:\s*(.+?)\s*$/im.exec(raw);
    if (!match) return null;
    const candidate = match[1].replace(/^"|"$/g, '');
    const abs = path.isAbsolute(candidate) ? candidate : path.resolve(workspaceRoot, candidate);
    return fs.statSync(abs).isDirectory() ? abs : null;
  } catch {
    return null;
  }
}

/**
 * 幂等地把 entry 追加进 <workspaceRoot>/.git/info/exclude。
 *
 * - `.git` 不存在（非 git 工作区）时不做任何写入。
 * - 已有该行（忽略首尾空白比较）则不重复追加。
 * - 保留原有内容；原文件末尾缺换行时先补换行。
 *
 * @param {string} workspaceRoot
 * @param {string} entry
 * @returns {{ updated: boolean, excludePath: string }}
 */
export function ensureGitInfoExclude(workspaceRoot, entry = EXCLUDE_ENTRY) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const line = asTrimmedString(entry);
  if (!line) throw new TypeError('exclude entry 必须是非空字符串');
  if (/[\r\n]/.test(line)) throw new TypeError('exclude entry 不能包含换行');

  const gitDir = resolveGitDir(root);
  const excludePath = gitDir
    ? path.join(gitDir, 'info', 'exclude')
    : path.join(root, '.git', 'info', 'exclude');
  if (!gitDir) return { updated: false, excludePath };

  fs.mkdirSync(path.dirname(excludePath), { recursive: true });

  let existing = '';
  try {
    existing = fs.readFileSync(excludePath, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  const present = existing
    .split(/\r?\n/)
    .map((s) => s.trim())
    .includes(line);
  if (present) return { updated: false, excludePath };

  let next = existing;
  if (next.length > 0 && !next.endsWith('\n')) next += '\n';
  next += `${line}\n`;
  atomicWriteFile(excludePath, next);
  return { updated: true, excludePath };
}

/**
 * 创建 <workspaceRoot>/.agents/ide-bridge/ 与 handoffs/，并确保 git exclude。
 *
 * @param {string} workspaceRoot
 * @returns {{ bridgeDir: string, diagnosticsPath: string, handoffsDir: string }}
 */
export function ensureIdeBridgeDir(workspaceRoot) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const bridgeDir = path.join(root, '.agents', 'ide-bridge');
  const handoffsDir = path.join(bridgeDir, 'handoffs');
  fs.mkdirSync(handoffsDir, { recursive: true });
  ensureGitInfoExclude(root);
  return {
    bridgeDir,
    diagnosticsPath: path.join(bridgeDir, 'diagnostics.json'),
    handoffsDir,
  };
}

/**
 * 「报错先分诊、遇 Critical 停手升级」的通用规则文本。
 *
 * 同时被两处引用：
 * - `.agents/rules/dsh-ide-coding.md`（本文件模板，约束 IDE 侧 Agent）；
 * - 「让 DeepSeek 修当前报错」派发 prompt（后台修复会话的当场指令）。
 * 单一文本源，避免两处措辞漂移。
 */
export const TRIAGE_RULES_MARKDOWN = `### 先分诊，再动手（Triage & Escalate）

- **Trivial**（缺导入、拼写、局部类型错、Lint、单测小修）：直接最小改动修好并验证，Main Agent 零感知。
- **Critical**（需要改公共接口 / 跨模块契约、涉及需求或架构取舍、或连续改 2 次报错仍未消除）：立刻停手，不要瞎改。

遇到 Critical 时：

1. 把结论压缩成不超过 ${ESCALATION_SUMMARY_MAX_LINES} 行的《升级摘要》，只写这五项：
   1) 现象：一句话，贴报错要点；
   2) 根因：一句话；
   3) 涉及接口：文件与符号；
   4) 方案 A：一句话 + 代价；
   5) 方案 B：一句话 + 代价。
2. 覆写写入 ${ESCALATION_REL_PATH}（不要追加历史、不要夹带大段日志）。
3. 回复只说明「已升级 + 一句话摘要」，等待 Main Agent 拍板；拍板前不要继续改代码。`;

/**
 * 读取 DeepSeek 写下的《升级摘要》。
 *
 * 只读、不创建目录；返回 signature（内容哈希）用于判断「派发后是否新写入」。
 * 文件不存在（含桥目录不存在）时返回 exists:false，绝不抛 ENOENT 打断心跳。
 *
 * @param {string} workspaceRoot
 * @returns {{ path: string, exists: boolean, text: string, signature: string, mtimeMs: number, size: number }}
 */
export function readEscalationSummary(workspaceRoot) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const filePath = path.join(root, '.agents', 'ide-bridge', 'escalation.md');
  const absent = { path: filePath, exists: false, text: '', signature: '', mtimeMs: 0, size: 0 };

  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return absent;
    throw err;
  }
  if (!stat.isFile()) return absent;

  const text = fs.readFileSync(filePath, 'utf8');
  return {
    path: filePath,
    exists: true,
    text,
    signature: crypto.createHash('sha1').update(text).digest('hex'),
    mtimeMs: stat.mtimeMs,
    size: stat.size,
  };
}

/**
 * 判断《升级摘要》是否在 baseline 之后有新写入（内容哈希变化）。
 *
 * @param {string|null|undefined} baselineSignature 派发时记录的 signature（文件不存在时为空串）
 * @param {{ exists?: boolean, signature?: string }|null|undefined} current readEscalationSummary 的返回
 * @returns {boolean}
 */
export function hasNewEscalation(baselineSignature, current) {
  if (!current || current.exists !== true) return false;
  const signature = typeof current.signature === 'string' ? current.signature : '';
  if (!signature) return false;
  const baseline = typeof baselineSignature === 'string' ? baselineSignature : '';
  return signature !== baseline;
}

/**
 * 四阶分层编码协作规范模板。内容确定性（不含时间戳），便于幂等比较。
 */
export const CODING_RULES_TEMPLATE = `# DSH IDE 编码协作规范（四阶分层）

> 本文件由 DeepSeek Harness 自动生成，用于约束 IDE 侧 Agent 的编码协作方式。
> 需要项目私有约定时，请只在文末「项目附加约定」追加，不要改写前四阶。

## 总则

- 单次会话只推进一个可验证的目标；跨目标请拆分成多个 handoff。
- 落盘一律走 \`.agents/ide-bridge/\`，禁止写入 \`~/.dsh/\` 或工作区外路径。
- 任何写操作都必须落在本次任务的独占文件清单内；清单外文件只读。
- 路径必须位于工作区内：拒绝 UNC（\`\\\\server\\share\`）与跨盘符路径。

## 第一阶：意图对齐（Intent）

1. 用一句话写清「谁在什么场景下需要什么」，并给出验收标准。
2. 列出明确的非目标（Out of scope），避免顺手改造。
3. 列出已知约束：运行时、依赖白名单、性能预算、平台差异。
4. 存在歧义且猜错代价高时，先提问，不要先改代码。

## 第二阶：结构与契约（Design）

1. 先定对外接口（导出名、参数、返回值、错误语义），再写实现。
2. 依赖方向单一：纯引擎不反向依赖 UI / 宿主；宿主能力通过参数注入。
3. 数据结构先定字段与顺序；对外 JSON 视为契约，变更需升 \`schemaVersion\`。
4. 一个模块一个职责；跨模块共享的逻辑抽到独立工具模块，不复制粘贴。

## 第三阶：增量实现（Implement）

1. 小步推进：每一步都应能通过静态检查与单元测试。
2. 落盘用「临时文件 + 原子改名」，避免读者读到半截文件。
3. 只读代码先读再改；改动范围最小化，不做无关格式化。
4. 失败要显式：不吞异常、不用空 catch 掩盖问题；错误信息要含定位信息。
5. 长任务按步骤通报：做了什么、结论、下一步。

## 第四阶：验证与收敛（Verify）

1. 静态检查：逐个文件 \`node --check\` 通过。
2. 离线单元测试：覆盖正常路径、边界值、以及至少一个异常路径。
3. 手工核对最终 diff：只改动了清单内文件。
4. 收敛标准：测试全绿 + 无未处理告警 + 交付说明包含「改了什么 / 怎么验的 / 已知限制」。
5. 未达标项写进交接说明，不留在代码里的 TODO 里。

${TRIAGE_RULES_MARKDOWN}

## 项目附加约定

（以下由项目维护者填写；本文件已存在时 DSH 不会覆盖，也不会重复创建。）
`;

/**
 * 安装四阶分层编码规范到 <workspaceRoot>/.agents/rules/dsh-ide-coding.md。
 * 已存在则保持原样（尊重项目私有修改），仅返回 created:false。
 *
 * @param {string} workspaceRoot
 * @returns {{ path: string, created: boolean }}
 */
export function installWorkspaceCodingRules(workspaceRoot) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const rulesPath = path.join(root, '.agents', 'rules', 'dsh-ide-coding.md');
  let created = false;
  try {
    fs.accessSync(rulesPath);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    created = true;
  }
  if (created) atomicWriteFile(rulesPath, CODING_RULES_TEMPLATE);
  return { path: rulesPath, created };
}
