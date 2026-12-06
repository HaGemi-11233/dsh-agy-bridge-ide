/**
 * tests/vscode-api-stub.mjs
 *
 * 单测环境下 `import * as vscode from 'vscode'` 的最小替身。
 * 生产模块（statusbar-controller / webview-provider / extension）都靠构造参数注入
 * 真实 API，所以这里只需要「能解析」，不需要完整行为。
 */

/** 与 VS Code 一致的枚举值。 */
export const StatusBarAlignment = Object.freeze({ Left: 1, Right: 2 });

/** 构造 ThemeColor 的最小实现，便于断言颜色 id。 */
export class ThemeColor {
  constructor(id) {
    this.id = String(id);
  }
}

/** 最小 window 替身：能创建状态栏项即可。 */
export const window = {
  createStatusBarItem() {
    return {
      text: '',
      tooltip: '',
      command: '',
      backgroundColor: undefined,
      name: '',
      show() {},
      hide() {},
      dispose() {},
    };
  },
  showInformationMessage: async () => undefined,
  showWarningMessage: async () => undefined,
  showQuickPick: async () => undefined,
};

export const env = { clipboard: { writeText: async () => undefined } };

export default { StatusBarAlignment, ThemeColor, window, env };
