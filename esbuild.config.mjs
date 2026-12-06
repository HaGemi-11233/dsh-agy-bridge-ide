/**
 * esbuild.config.mjs — 扩展打包配置
 *
 * 把 `src/extension.mjs`（ESM 源码）打成 `dist/extension.cjs`（CommonJS）：
 * VS Code 以 `require()` 加载扩展入口，而仓库源码统一用 ESM，故在此做一次格式转换。
 *
 * 硬约束：
 *   - `vscode` 是宿主注入的运行时模块，必须 external，绝不打进产物；
 *   - 零运行时第三方依赖：bundle 结果只应包含本仓库源码与 Node 内置模块；
 *   - 不生成 sourcemap（发布包体积与源码泄露面同时最小化）。
 *
 * 用法：
 *   node esbuild.config.mjs           # 一次性构建
 *   node esbuild.config.mjs --watch   # 监听增量构建
 */

import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const entryPoint = path.join(rootDir, 'src', 'extension.mjs');
const outfile = path.join(rootDir, 'dist', 'extension.cjs');

const watch = process.argv.includes('--watch');
const minify = process.argv.includes('--minify');

/** @type {import('esbuild').BuildOptions} */
const buildOptions = {
  entryPoints: [entryPoint],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  // 宿主在运行时注入，打包会让 require('vscode') 变成找不到的模块。
  external: ['vscode'],
  sourcemap: false,
  minify,
  // 产物是 VS Code 加载的 CommonJS 入口，无需额外 shim。
  banner: {
    js: '/* dsh-agy-bridge-ide — bundled by esbuild. Do not edit dist/ by hand. */',
  },
  legalComments: 'none',
  logLevel: 'info',
  metafile: false,
  charset: 'utf8',
  treeShaking: true,
};

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function report() {
  try {
    const { size } = fs.statSync(outfile);
    const rel = path.relative(rootDir, outfile).split(path.sep).join('/');
    console.log(`[esbuild] ${rel} → ${formatBytes(size)}`);
  } catch {
    // 构建成功但读不到产物时不必中断：esbuild 已报告结果。
  }
}

async function main() {
  if (!fs.existsSync(entryPoint)) {
    throw new Error(`[esbuild] 入口文件不存在：${path.relative(rootDir, entryPoint)}`);
  }

  if (watch) {
    const context = await esbuild.context(buildOptions);
    await context.watch();
    console.log('[esbuild] watch 模式已启动，改动 src/** 会自动重建。');
    report();
    return;
  }

  await esbuild.build(buildOptions);
  report();
}

main().catch((error) => {
  console.error('[esbuild] 构建失败：', error?.message || error);
  process.exitCode = 1;
});
