/**
 * src/bridge-proxy.mjs — DSH–AGY 桥的只读/低频控制客户端
 *
 * 职责：
 *   把 `<用户目录>/.dsh/dsh-agy-bridge.json`（discovery 文件）里的 `port` 与 `secret`
 *   变成一次 `http.request`，供扩展侧调用桥的 REST 端点。
 *
 * 安全红线（改动前请先读）：
 *   1) `secret` 只在本模块私有的 `#readDiscovery()` → 请求头这一条路径上流动，不进入任何
 *      返回值、日志、错误消息、序列化结果与 Webview。对外只暴露 `getDiscoveryStatus()`
 *      的三元组 `{ online, port, discoveryPath }`。
 *   2) 只允许回环地址（127.0.0.1 / ::1 / localhost）。discovery 被篡改成外网主机时直接拒绝，
 *      避免把桥密钥发到局域网。
 *   3) 拒绝 UNC 形式的 discovery 路径：读 `\\server\share` 会向对方泄漏 NTLM 凭据。
 *   4) 响应体有硬上限，避免异常服务端把扩展宿主内存打爆。
 *
 * 零第三方运行时依赖：仅 node:fs / node:os / node:path / node:http 与同仓库工作区卫生模块。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { isUncPath } from './workspace-hygiene.mjs';

/** discovery 文件的默认用户级相对路径。 */
export const DEFAULT_DISCOVERY_REL = path.join('.dsh', 'dsh-agy-bridge.json');

/** 环境变量覆盖（与核心仓库 agy-plugin 的 `DSH_AGY_BRIDGE_FILE` 保持一致）。 */
export const DISCOVERY_ENV_VAR = 'DSH_AGY_BRIDGE_FILE';

/** 默认单次请求超时。 */
export const DEFAULT_TIMEOUT_MS = 8000;

/** 健康探测（getDiscoveryStatus）用的短超时。 */
const PROBE_TIMEOUT_MS = 1500;

/** 健康探测结果缓存时长：避免状态栏每轮轮询都多打一次 HTTP。 */
const STATUS_TTL_MS = 4000;

/** 响应体硬上限（4 MB）：桥的端点只回结构化 JSON。 */
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

/** 允许的主机集合（回环）。 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost', '[::1]']);

function bridgeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function asTrimmedString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/**
 * 解析默认 discovery 文件路径。导出以便单测与文档复述同一事实。
 * @param {string} [homeDir]
 * @returns {string}
 */
export function resolveDefaultDiscoveryPath(homeDir = os.homedir()) {
  return path.join(homeDir, DEFAULT_DISCOVERY_REL);
}

/** 从 discovery JSON 里安全提取 host/port/secret（不外泄 secret）。 */
function normalizeDiscovery(data) {
  if (!data || typeof data !== 'object') return null;
  const rawPort = data.port;
  const port = typeof rawPort === 'number' ? rawPort : Number(rawPort);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  const secret = asTrimmedString(data.secret);
  if (!secret) return null;
  const host = asTrimmedString(data.host) || '127.0.0.1';
  return { host, port, secret };
}

/**
 * 桥客户端。
 *
 * 用法：
 *   const proxy = new BridgeProxy();
 *   const quota = await proxy.getQuota();          // 桥离线时抛出 DSH_BRIDGE_OFFLINE
 *   const status = await proxy.getDiscoveryStatus(); // 永不抛错，{ online, port, discoveryPath }
 */
export class BridgeProxy {
  /**
   * @param {object} [options]
   * @param {string} [options.discoveryFile] 显式 discovery 路径；留空则走环境变量与默认路径
   * @param {number} [options.timeoutMs=8000] 单次请求超时
   * @param {string} [options.homeDir] 覆盖用户目录（单测用）
   * @param {(error: Error) => void} [options.onError] 观测钩子，不改变控制流
   */
  constructor(options = {}) {
    const opts = options ?? {};
    this._discoveryFile = asTrimmedString(opts.discoveryFile) || '';
    this._timeoutMs =
      typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
        ? Math.min(opts.timeoutMs, 120_000)
        : DEFAULT_TIMEOUT_MS;
    this._homeDir = asTrimmedString(opts.homeDir) || '';
    this._onError = typeof opts.onError === 'function' ? opts.onError : null;
    this._statusCache = null;
    this._lastOnline = false;
  }

  /** 当前生效的 discovery 文件绝对路径。 */
  get discoveryPath() {
    return this.#resolveDiscoveryPath();
  }

  /** 当前单次请求超时。 */
  get timeoutMs() {
    return this._timeoutMs;
  }

  /** 热更新配置（onDidChangeConfiguration 调用）。 */
  updateOptions(options = {}) {
    const opts = options ?? {};
    if (opts.discoveryFile !== undefined) {
      this._discoveryFile = asTrimmedString(opts.discoveryFile) || '';
    }
    if (typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0) {
      this._timeoutMs = Math.min(opts.timeoutMs, 120_000);
    }
    // 发现文件可能指向另一个桥实例：清掉在线状态缓存。
    this._statusCache = null;
    return this;
  }

  /* ---------------------------------------------------------------- *
   * discovery 读取
   * ---------------------------------------------------------------- */

  #resolveDiscoveryPath() {
    const explicit = this._discoveryFile;
    if (explicit) return path.resolve(explicit);
    const fromEnv = asTrimmedString(process.env[DISCOVERY_ENV_VAR]);
    if (fromEnv) return path.resolve(fromEnv);
    return path.resolve(resolveDefaultDiscoveryPath(this._homeDir || os.homedir()));
  }

  /**
   * 动态读取 discovery 文件（每次调用都读，桥重启换端口能立刻跟上）。
   * @returns {{ok: true, host: string, port: number, secret: string, file: string}
   *          |{ok: false, code: string, message: string, file: string}}
   */
  #readDiscovery() {
    const file = this.#resolveDiscoveryPath();

    // UNC 路径读取会向远端泄漏 NTLM 凭据，直接拒绝。
    if (isUncPath(file)) {
      return { ok: false, code: 'EUNC', message: '拒绝 UNC 形式的 discovery 路径', file };
    }

    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (error) {
      const code = error?.code === 'ENOENT' ? 'DSH_BRIDGE_OFFLINE' : 'DISCOVERY_READ_ERROR';
      return {
        ok: false,
        code,
        message:
          code === 'DSH_BRIDGE_OFFLINE'
            ? '未找到桥 discovery 文件（DSH 桥未运行？）'
            : `无法读取桥 discovery 文件（${error?.code || error?.message || error}）`,
        file,
      };
    }

    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return { ok: false, code: 'INVALID_DISCOVERY', message: 'discovery 文件不是合法 JSON', file };
    }

    const normalized = normalizeDiscovery(data);
    if (!normalized) {
      return {
        ok: false,
        code: 'INVALID_DISCOVERY',
        message: 'discovery 文件缺少合法的 port 或 secret',
        file,
      };
    }

    if (!LOOPBACK_HOSTS.has(normalized.host.toLowerCase())) {
      return {
        ok: false,
        code: 'ENOT_LOOPBACK',
        message: `拒绝非回环桥地址：${normalized.host}`,
        file,
      };
    }

    // secret 只在此处进入进程内的局部返回值，由 #request 直接放进请求头。
    return { ok: true, host: normalized.host, port: normalized.port, secret: normalized.secret, file };
  }
  /* ---------------------------------------------------------------- *
   * HTTP 基座
   * ---------------------------------------------------------------- */

  /**
   * 发一次请求并把响应体解析成 JSON。
   * @param {string} pathname 形如 `/bridge/cli/quota`
   * @param {{method?: string, body?: object|undefined, timeoutMs?: number}} [options]
   * @returns {Promise<object>}
   */
  #request(pathname, options = {}) {
    const method = asTrimmedString(options.method)?.toUpperCase() || 'GET';
    const timeoutMs =
      typeof options.timeoutMs === 'number' && options.timeoutMs > 0 ? options.timeoutMs : this._timeoutMs;
    const urlPath = pathname.startsWith('/') ? pathname : `/${pathname}`;

    const discovery = this.#readDiscovery();
    if (!discovery.ok) {
      const error = bridgeError(discovery.code, discovery.message);
      error.discoveryPath = discovery.file;
      this._lastOnline = false;
      this.#notifyError(error);
      return Promise.reject(error);
    }

    let payload = null;
    if (options.body !== undefined && options.body !== null) {
      try {
        payload = Buffer.from(JSON.stringify(options.body), 'utf8');
      } catch (error) {
        return Promise.reject(bridgeError('EBAD_BODY', `请求体无法序列化：${error?.message || error}`));
      }
    }

    const headers = {
      // 桥端按小写名读取（HTTP 头大小写不敏感）。
      'X-Bridge-Secret': discovery.secret,
      accept: 'application/json',
    };
    if (payload) {
      headers['content-type'] = 'application/json; charset=utf-8';
      headers['content-length'] = String(payload.length);
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (error) => {
        if (settled) return;
        settled = true;
        this.#notifyError(error);
        reject(error);
      };

      let req;
      try {
        req = http.request(
          {
            host: discovery.host === 'localhost' ? '127.0.0.1' : discovery.host,
            port: discovery.port,
            path: urlPath,
            method,
            headers,
            // 桥只在本机：禁掉 keep-alive 复用，避免端口复用后连到旧实例。
            agent: false,
          },
          (res) => {
            const status = Number(res.statusCode) || 0;
            const chunks = [];
            let total = 0;

            res.on('data', (chunk) => {
              total += chunk.length;
              if (total > MAX_RESPONSE_BYTES) {
                res.destroy();
                fail(
                  bridgeError(
                    'ERESPONSE_TOO_LARGE',
                    `桥响应超过 ${MAX_RESPONSE_BYTES} B 上限，已中止：${urlPath}`,
                  ),
                );
                return;
              }
              chunks.push(chunk);
            });

            res.on('error', (error) => {
              fail(bridgeError('BRIDGE_NETWORK_ERROR', `读取桥响应失败：${error?.message || error}`));
            });

            res.on('end', () => {
              if (settled) return;
              const text = Buffer.concat(chunks).toString('utf8');
              let parsed = {};
              if (text.trim() !== '') {
                try {
                  parsed = JSON.parse(text);
                } catch {
                  fail(bridgeError('INVALID_JSON', `桥返回非 JSON 内容（HTTP ${status}）：${urlPath}`));
                  return;
                }
              }

              if (status < 200 || status >= 300) {
                const detail =
                  (parsed && typeof parsed === 'object' && (parsed.error || parsed.message)) || `HTTP ${status}`;
                const error = bridgeError(
                  `BRIDGE_HTTP_${status}`,
                  `${String(detail)}（${method} ${urlPath}）`,
                );
                error.status = status;
                fail(error);
                return;
              }

              settled = true;
              this._lastOnline = true;
              resolve(parsed);
            });
          },
        );
      } catch (error) {
        fail(bridgeError('BRIDGE_REQUEST_ERROR', `无法发起请求：${error?.message || error}`));
        return;
      }

      req.setTimeout(timeoutMs, () => {
        req.destroy();
        const error = bridgeError('BRIDGE_TIMEOUT', `桥请求超时（${timeoutMs}ms）：${method} ${urlPath}`);
        error.timeoutMs = timeoutMs;
        fail(error);
      });

      req.on('error', (error) => {
        if (settled) return;
        const code =
          error?.code === 'ECONNREFUSED' || error?.code === 'ENOTFOUND' || error?.code === 'EHOSTUNREACH'
            ? 'DSH_BRIDGE_OFFLINE'
            : 'BRIDGE_NETWORK_ERROR';
        this._lastOnline = false;
        fail(bridgeError(code, `桥连接失败（${method} ${urlPath}）：${error?.message || error}`));
      });

      if (payload) req.write(payload);
      req.end();
    });
  }

  #notifyError(error) {
    this._lastOnline = false;
    if (this._onError) {
      try {
        this._onError(error);
      } catch {
        // 观测钩子自身异常不得影响控制流。
      }
    }
  }

  /* ---------------------------------------------------------------- *
   * 健康探测（getDiscoveryStatus 专用）
   * ---------------------------------------------------------------- */

  /** 轻量探测：2xx 即视为在线，永不抛错。 */
  #probe(discovery) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };

      let req;
      try {
        req = http.request(
          {
            host: discovery.host === 'localhost' ? '127.0.0.1' : discovery.host,
            port: discovery.port,
            path: '/bridge/health',
            method: 'GET',
            headers: { 'X-Bridge-Secret': discovery.secret, accept: 'application/json' },
            agent: false,
          },
          (res) => {
            res.resume(); // 丢弃响应体，只要状态码。
            const status = Number(res.statusCode) || 0;
            res.on('end', () => done(status >= 200 && status < 300));
            res.on('error', () => done(false));
          },
        );
      } catch {
        done(false);
        return;
      }

      req.setTimeout(PROBE_TIMEOUT_MS, () => {
        req.destroy();
        done(false);
      });
      req.on('error', () => done(false));
      req.end();
    });
  }

  /* ---------------------------------------------------------------- *
   * 对外端点
   * ---------------------------------------------------------------- */

  /**
   * 桥发现状态。**绝不包含 secret**。
   * @param {{force?: boolean}} [options] force=true 跳过多秒缓存
   * @returns {Promise<{online: boolean, port: number|null, discoveryPath: string}>}
   */
  async getDiscoveryStatus(options = {}) {
    const force = Boolean(options?.force);
    const discoveryPath = this.#resolveDiscoveryPath();
    const now = Date.now();

    if (!force && this._statusCache && now - this._statusCache.at < STATUS_TTL_MS) {
      const cached = this._statusCache;
      const fresh = this.#readDiscovery();
      return {
        online: cached.online,
        port: fresh.ok ? fresh.port : cached.port,
        discoveryPath,
      };
    }

    const discovery = this.#readDiscovery();
    if (!discovery.ok) {
      const value = { online: false, port: null, discoveryPath };
      this._statusCache = { at: now, online: false, port: null };
      return value;
    }

    const online = await this.#probe(discovery);
    this._lastOnline = online;
    this._statusCache = { at: now, online, port: discovery.port };
    return { online, port: discovery.port, discoveryPath };
  }

  /** `GET /bridge/cli/quota` → 配额视图（fiveHourPct / sevenDayPct / downgradeActive / stale ...）。 */
  getQuota() {
    return this.#request('/bridge/cli/quota');
  }

  /**
   * `GET /bridge/stats?window=...` → 近 24h 桥接经济性聚合（不含对话原文）。
   * @param {string} [window='24h']
   */
  getStats(window = '24h') {
    const label = asTrimmedString(window) || '24h';
    return this.#request(`/bridge/stats?window=${encodeURIComponent(label)}`);
  }

  /** `GET /bridge/cli/warm` → 热池与来源映射。 */
  getWarm() {
    return this.#request('/bridge/cli/warm');
  }

  /**
   * `POST /bridge/create-session` → 让 DSH 侧按 cwd 新建会话并接收 prompt。
   * @param {{cwd?: string, title?: string, prompt?: string}} [input]
   */
  createSession(input = {}) {
    const body = {};
    const cwd = asTrimmedString(input?.cwd);
    const title = asTrimmedString(input?.title);
    const prompt = typeof input?.prompt === 'string' && input.prompt.trim() !== '' ? input.prompt : null;
    if (cwd) body.cwd = cwd;
    if (title) body.title = title;
    if (prompt) body.prompt = prompt;
    if (!body.prompt) {
      return Promise.reject(bridgeError('EBAD_REQUEST', 'createSession: prompt 必填'));
    }
    return this.#request('/bridge/create-session', { method: 'POST', body });
  }

  /** 最近一次请求/探测得到的在线状态（同步快照，供状态栏首帧使用）。 */
  get isOnline() {
    return this._lastOnline;
  }
}

export default { BridgeProxy, resolveDefaultDiscoveryPath, DEFAULT_DISCOVERY_REL, DEFAULT_TIMEOUT_MS };
