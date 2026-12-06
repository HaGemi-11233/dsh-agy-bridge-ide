/**
 * vscode-mock.mjs
 * 零依赖的 VS Code API 轻量替身，供离线单测使用。
 *
 * 覆盖本仓库引擎真正用到的表面：
 * - DiagnosticSeverity / Uri / EventEmitter
 * - languages.onDidChangeDiagnostics / getDiagnostics
 * - workspace / window / commands 的最小可用桩
 *
 * 用法：
 *   import { createVscodeMock, createDiagnostic, Uri } from './vscode-mock.mjs';
 *   const mock = createVscodeMock();
 *   mock.setDiagnostics([[Uri.file('/ws/a.ts'), [createDiagnostic()]]]);
 *   mock.fireChange();
 */

/** 与 VS Code 一致的枚举值。 */
export const DiagnosticSeverity = Object.freeze({
  Error: 0,
  Warning: 1,
  Information: 2,
  Hint: 3,
});

function createEmitter() {
  const listeners = new Set();
  return {
    event(listener) {
      if (typeof listener !== 'function') throw new TypeError('EventEmitter.event 需要函数');
      listeners.add(listener);
      return {
        dispose() {
          listeners.delete(listener);
        },
      };
    },
    fire(payload) {
      for (const listener of [...listeners]) listener(payload);
    },
    clear() {
      listeners.clear();
    },
    get size() {
      return listeners.size;
    },
  };
}

/** 与 vscode.EventEmitter 形状兼容的最小实现。 */
export class EventEmitter {
  constructor() {
    this._emitter = createEmitter();
  }

  get event() {
    return this._emitter.event;
  }

  fire(payload) {
    this._emitter.fire(payload);
  }

  dispose() {
    this._emitter.clear();
  }

  get listenerCount() {
    return this._emitter.size;
  }
}

function encodeFileUri(fsPath) {
  const normalized = String(fsPath).replace(/\\/g, '/');
  return `file:///${encodeURI(normalized)}`;
}

/** 最小 Uri 实现：file()、parse()、joinPath()。 */
export const Uri = {
  file(fsPath) {
    const value = String(fsPath);
    return {
      scheme: 'file',
      fsPath: value,
      path: value.replace(/\\/g, '/'),
      toString() {
        return encodeFileUri(value);
      },
    };
  },
  joinPath(base, ...segments) {
    const basePath = base && typeof base === 'object' ? base.fsPath : String(base);
    const joined = [basePath, ...segments]
      .join('/')
      .replace(/\/+/g, '/')
      .replace(/^([a-zA-Z]):\//, '$1:/');
    return Uri.file(joined);
  },
  parse(value) {
    const raw = String(value);
    if (raw.startsWith('file:')) {
      const decoded = decodeURIComponent(raw.replace(/^file:\/\/\/?/, ''));
      return Uri.file(decoded);
    }
    return { scheme: 'unknown', fsPath: raw, path: raw, toString: () => raw };
  },
};

/** 构造一条诊断。line / character 为 0 基（与 VS Code 一致）。 */
export function createDiagnostic(overrides = {}) {
  const {
    message = 'mock diagnostic',
    severity = DiagnosticSeverity.Error,
    line = 0,
    character = 0,
    source = 'mock',
    code,
  } = overrides;
  const diagnostic = {
    message,
    severity,
    range: {
      start: { line, character },
      end: { line, character: character + 1 },
    },
    source,
  };
  if (code !== undefined) diagnostic.code = code;
  return diagnostic;
}

function uriKey(uriLike) {
  if (uriLike && typeof uriLike === 'object') {
    if (typeof uriLike.fsPath === 'string') return uriLike.fsPath.toLowerCase();
    if (typeof uriLike.path === 'string') return uriLike.path.toLowerCase();
    if (typeof uriLike.toString === 'function') return uriLike.toString().toLowerCase();
  }
  return String(uriLike).toLowerCase();
}

/**
 * 创建一个 mock 环境。
 * @param {Array} [initial] 初始诊断，形如 [[Uri|string, Diagnostic[]], ...]
 */
export function createVscodeMock(initial = []) {
  const diagnostics = new Map();
  const changeEmitter = createEmitter();
  const folderEmitter = createEmitter();
  const closedEmitter = createEmitter();
  const commandRegistry = new Map();
  const outputChannels = [];

  const languages = {
    onDidChangeDiagnostics: changeEmitter.event,
    getDiagnostics(uriLike) {
      if (uriLike === undefined || uriLike === null) {
        return [...diagnostics.values()].map((entry) => [entry.uri, entry.diagnostics]);
      }
      const entry = diagnostics.get(uriKey(uriLike));
      return entry ? entry.diagnostics : [];
    },
    createDiagnosticCollection(name = 'mock') {
      const store = new Map();
      return {
        name,
        set(uriLike, diags) {
          store.set(uriKey(uriLike), Array.isArray(diags) ? diags : []);
        },
        get(uriLike) {
          return store.get(uriKey(uriLike)) ?? [];
        },
        delete(uriLike) {
          store.delete(uriKey(uriLike));
        },
        clear() {
          store.clear();
        },
        dispose() {
          store.clear();
        },
        forEach(callback) {
          for (const [key, value] of store) callback(value, key);
        },
      };
    },
  };

  const workspace = {
    workspaceFolders: [],
    name: 'mock-workspace',
    getConfiguration() {
      return {
        get(_key, fallback) {
          return fallback;
        },
        has() {
          return false;
        },
        update: async () => undefined,
        inspect: () => undefined,
      };
    },
    onDidChangeWorkspaceFolders: folderEmitter.event,
    onDidCloseTextDocument: closedEmitter.event,
    createFileSystemWatcher() {
      const noop = () => ({ dispose() {} });
      return {
        onDidChange: noop,
        onDidCreate: noop,
        onDidDelete: noop,
        dispose() {},
      };
    },
    fs: {
      writeFile: async () => undefined,
      readFile: async () => new Uint8Array(),
    },
  };

  const window = {
    showInformationMessage: async () => undefined,
    showWarningMessage: async () => undefined,
    showErrorMessage: async () => undefined,
    createOutputChannel(name = 'mock') {
      const channel = {
        name,
        lines: [],
        append(value) {
          channel.lines.push(String(value));
        },
        appendLine(value) {
          channel.lines.push(`${String(value)}\n`);
        },
        replace(value) {
          channel.lines = [String(value)];
        },
        clear() {
          channel.lines = [];
        },
        show() {},
        hide() {},
        dispose() {},
      };
      outputChannels.push(channel);
      return channel;
    },
    createStatusBarItem() {
      return { text: '', tooltip: '', command: '', show() {}, hide() {}, dispose() {} };
    },
  };

  const commands = {
    registerCommand(id, callback) {
      commandRegistry.set(id, callback);
      return {
        dispose() {
          commandRegistry.delete(id);
        },
      };
    },
    executeCommand(id, ...args) {
      const callback = commandRegistry.get(id);
      return Promise.resolve(typeof callback === 'function' ? callback(...args) : undefined);
    },
    getCommands: async () => [...commandRegistry.keys()],
  };

  const api = {
    DiagnosticSeverity,
    Uri,
    EventEmitter,
    languages,
    workspace,
    window,
    commands,
  };

  const mock = {
    vscode: api,
    api,
    /** 覆盖式设置全部诊断。 */
    setDiagnostics(pairs) {
      diagnostics.clear();
      if (Array.isArray(pairs)) {
        for (const pair of pairs) {
          if (!Array.isArray(pair) || pair.length < 2) continue;
          const [uriLike, diags] = pair;
          const uri = typeof uriLike === 'string' ? Uri.file(uriLike) : uriLike;
          diagnostics.set(uriKey(uri), {
            uri,
            diagnostics: Array.isArray(diags) ? [...diags] : [],
          });
        }
      }
      return mock;
    },
    /** 设置/替换单个文件的诊断。 */
    setFileDiagnostics(filePath, diags) {
      const uri = typeof filePath === 'string' ? Uri.file(filePath) : filePath;
      diagnostics.set(uriKey(uri), {
        uri,
        diagnostics: Array.isArray(diags) ? [...diags] : [],
      });
      return mock;
    },
    clearDiagnostics() {
      diagnostics.clear();
      return mock;
    },
    /** 触发 onDidChangeDiagnostics。 */
    fireChange(uris = []) {
      changeEmitter.fire({ uris: Array.isArray(uris) ? uris : [uris] });
      return mock;
    },
    /** 当前 onDidChangeDiagnostics 订阅数。 */
    changeListenerCount() {
      return changeEmitter.size;
    },
    changeListenerCount_() {
      return changeEmitter.size;
    },
    getDiagnosticsCount() {
      return diagnostics.size;
    },
    getOutputChannels() {
      return [...outputChannels];
    },
    reset() {
      diagnostics.clear();
      changeEmitter.clear();
      folderEmitter.clear();
      closedEmitter.clear();
      commandRegistry.clear();
      outputChannels.length = 0;
      return mock;
    },
  };

  mock.setDiagnostics(initial);
  return mock;
}

export default { DiagnosticSeverity, Uri, EventEmitter, createDiagnostic, createVscodeMock };
