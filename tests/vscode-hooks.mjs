/**
 * tests/vscode-hooks.mjs
 *
 * 旧版 Node（没有 module.registerHooks）走 `module.register()` 时的解析钩子：
 * 把无法在单测环境解析的 `vscode` 指向最小替身。
 */

const STUB_URL = new URL('./vscode-api-stub.mjs', import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'vscode') {
    return { url: STUB_URL, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}

export default { resolve };
