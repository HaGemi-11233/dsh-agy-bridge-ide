/**
 * scripts/sync-ui-from-core.mjs — 从核心仓库同步 CLI 会话 UI 到本扩展的 media/
 *
 * 单一事实来源：`dsh-agy-bridge/agy-plugin/ui/cli-sessions.html`（同机同级的核心工程）。
 * 本扩展不手改 UI，只做「复制 + 结构校验」，避免两份 HTML 漂移。
 *
 * 校验（任一不通过即失败退出，绝不半截落盘）：
 *   1) 源文件存在且是普通文件；
 *   2) 体积 > 5 KB（防止拿到占位页 / 0 字节文件）；
 *   3) `</script` 恰好出现 1 次 —— 扩展侧 WebviewProvider 依赖「单内联脚本」这一前提
 *      注入 nonce 与 CSP；多于 1 个说明 UI 结构变了，必须先更新注入逻辑再同步。
 *
 * 写入走「同目录临时文件 + rename」，读者不会读到半截 HTML。
 *
 * 用法：
 *   node scripts/sync-ui-from-core.mjs
 *   node scripts/sync-ui-from-core.mjs --src ../dsh-agy-bridge/agy-plugin/ui/cli-sessions.html
 *   node scripts/sync-ui-from-core.mjs --out media/cli-sessions.html
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 体积下限：UI 是一个自包含的单页应用，正常应远大于此值。 */
const MIN_BYTES = 5 * 1024;

/** 默认源：同机的核心仓库（与本仓库同级）。 */
const DEFAULT_SRC = path.join('..', 'dsh-agy-bridge', 'agy-plugin', 'ui', 'cli-sessions.html');

/** 默认目标。 */
const DEFAULT_OUT = path.join('media', 'cli-sessions.html');

function parseArgs(argv) {
  const options = { src: '', out: DEFAULT_OUT, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--src' || arg === '--out') {
      const value = argv[i + 1];
      if (typeof value !== 'string' || value.trim() === '') {
        throw new Error(`${arg} 需要一个非空路径参数`);
      }
      options[arg.slice(2)] = value.trim();
      i += 1;
      continue;
    }
    if (arg.startsWith('--src=')) {
      options.src = arg.slice('--src='.length).trim();
      continue;
    }
    if (arg.startsWith('--out=')) {
      options.out = arg.slice('--out='.length).trim();
      continue;
    }
    throw new Error(`未知参数：${arg}（可用 --src <path> / --out <path> / --help）`);
  }
  return options;
}

function printHelp() {
  console.log(
    [
      '用法: node scripts/sync-ui-from-core.mjs [--src <path>] [--out <path>]',
      '',
      '  --src   源 HTML 路径（默认同机核心仓库的 agy-plugin/ui/cli-sessions.html）',
      '  --out   目标路径（默认 media/cli-sessions.html）',
      '',
      `校验: 体积 > ${MIN_BYTES} B，且 "</script" 恰好出现 1 次。`,
    ].join('\n'),
  );
}

/** 解析为绝对路径；相对路径按本仓库根解析，便于在不同 cwd 下调用。 */
function resolveFromRoot(input) {
  return path.isAbsolute(input) ? path.resolve(input) : path.resolve(rootDir, input);
}

function relativeForLog(absPath) {
  const rel = path.relative(rootDir, absPath);
  return rel === '' ? '.' : rel.split(path.sep).join('/');
}

function countOccurrences(haystack, needle) {
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

/** 同目录临时文件 + rename：崩溃也不会留下半截 UI。 */
function atomicWrite(outPath, buffer) {
  const dir = path.dirname(outPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(outPath)}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`,
  );
  try {
    fs.writeFileSync(tmpPath, buffer);
    fs.renameSync(tmpPath, outPath);
  } catch (error) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // 清理失败不掩盖原始错误。
    }
    throw error;
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }

  const sourcePath = resolveFromRoot(options.src || DEFAULT_SRC);
  const outPath = resolveFromRoot(options.out);

  let stat;
  try {
    stat = fs.statSync(sourcePath);
  } catch (error) {
    throw new Error(
      `找不到源 UI 文件：${relativeForLog(sourcePath)}（${error?.code || error?.message || error}）`,
    );
  }
  if (!stat.isFile()) {
    throw new Error(`源 UI 不是普通文件：${relativeForLog(sourcePath)}`);
  }
  if (stat.size <= MIN_BYTES) {
    throw new Error(
      `源 UI 体积异常：${stat.size} B ≤ ${MIN_BYTES} B，疑似占位页或截断文件：${relativeForLog(sourcePath)}`,
    );
  }

  const raw = fs.readFileSync(sourcePath);
  const html = raw.toString('utf8');

  const scriptTags = countOccurrences(html, '</script');
  if (scriptTags !== 1) {
    throw new Error(
      `源 UI 的 "</script" 出现 ${scriptTags} 次（要求恰好 1 次）。` +
        '扩展侧 nonce/CSP 注入依赖「单内联脚本」前提，请先更新注入逻辑再同步。',
    );
  }
  if (countOccurrences(html, '<script') < 1) {
    throw new Error(`源 UI 未检测到 <script> 标签，结构不符合预期：${relativeForLog(sourcePath)}`);
  }

  atomicWrite(outPath, raw);

  const sha = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12);
  console.log('[sync-ui] 同步完成');
  console.log(`  来源: ${relativeForLog(sourcePath)}`);
  console.log(`  目标: ${relativeForLog(outPath)}`);
  console.log(`  体积: ${raw.length} B (${(raw.length / 1024).toFixed(1)} KB)`);
  console.log(`  校验: </script x1, sha256=${sha}`);
}

try {
  main();
} catch (error) {
  console.error(`[sync-ui] 失败：${error?.message || error}`);
  process.exitCode = 1;
}
