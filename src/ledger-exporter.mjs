/**
 * src/ledger-exporter.mjs — 逐步 Token 火焰账单 + 433B 纯原文换仓快照导出器
 *
 * 输入：AGY 官方明文 `brain/<cid>/.system_generated/logs/transcript.jsonl`
 * 输出：结构化 Markdown 账单 / 零改写机械切片交接快照
 *
 * 硬约束：
 *   - 零第三方依赖，仅 node:fs / node:path；
 *   - 不逆向 .pb，不碰凭据文件；
 *   - `buildPureHandoffSnapshot` 为 0 模型改写的纯机械切片（只做剥壳、截断、拼装）。
 */

import fs from 'node:fs';
import path from 'node:path';

/* ------------------------------------------------------------------ *
 * 常量
 * ------------------------------------------------------------------ */

/** 需要剥离的系统壳标签。 */
export const SYSTEM_SHELL_TAGS = Object.freeze([
  'USER_REQUEST',
  'SYSTEM_MESSAGE',
  'ADDITIONAL_METADATA',
  'USER_SETTINGS_CHANGE',
  'CONTEXT_SUMMARY',
  'EPHEMERAL_MESSAGE',
]);

const SYSTEM_MESSAGE_LEAD_RE =
  /The following is a\s*<SYSTEM_MESSAGE>[\s\S]*?pay attention to\./gi;

const DSH_OFFLOAD_TOOL_HINTS = ['dsh_create_session', 'dsh_exec', 'dsh_wait', 'dsh_send_message'];

const READ_TOOL_KEYS = new Set([
  'read_file',
  'read_slices',
  'read_multiple_files',
  'view_file',
  'open_file',
  'cat',
]);

const WRITE_TOOL_KEYS = new Set([
  'edit_file',
  'apply_edits',
  'write_file',
  'create_file',
  'replace_file_content',
  'multi_replace_file_content',
  'apply_patch',
]);

const KNOWN_TOOL_KEYS = new Set([
  ...READ_TOOL_KEYS,
  ...WRITE_TOOL_KEYS,
  'run_command',
  'run_terminal_cmd',
  'search_web',
  'batch_search',
  'fast_batch_search',
  'update_focus',
  'update_steps',
  'ask_question',
  'invoke_subagent',
  'generate_image',
  'call_mcp_tool',
]);

/** 元工具：不产生实际工作，尖峰归属时优先跳过。 */
const META_TOOL_KEYS = new Set(['update_focus', 'update_steps', 'exit_plan_mode', 'ask_question']);

const PATH_ARG_KEYS = ['Path', 'path', 'FilePath', 'file_path', 'TargetFile', 'AbsolutePath', 'file'];
const NESTED_PATH_CONTAINERS = ['Edits', 'edits', 'Changes', 'changes', 'Files', 'files'];

/** 账单正文硬上限（点单为 ~433B）。 */
const HANDOFF_HARD_CAP_BYTES = 900;
const HANDOFF_TARGET_BYTES = 433;
const HANDOFF_MAX_PROMPT_BYTES = 220;
const HANDOFF_MAX_FILES = 8;

const HANDOFF_DIR = '.agents/ide-bridge/handoffs';
const DIAGNOSTICS_POINTER = '.agents/ide-bridge/diagnostics.json';

/* ------------------------------------------------------------------ *
 * 基础工具
 * ------------------------------------------------------------------ */

function toPosix(p) {
  return String(p == null ? '' : p).replace(/\\/g, '/');
}

function trimPosix(p) {
  const s = toPosix(p);
  return s.length > 1 ? s.replace(/\/+$/, '') : s;
}

function toInt(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : 0;
}

function asText(value) {
  if (value == null) return '';
  return typeof value === 'string' ? value : String(value);
}

/** 千分位格式化（不依赖 locale）。 */
function fmtNum(value) {
  const n = Math.round(Number(value) || 0);
  const sign = n < 0 ? '-' : '';
  return sign + Math.abs(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** 单行压缩：把换行/连续空白压成单空格（仅用于展示摘要）。 */
function oneLine(text, maxLen = 80) {
  const s = asText(text).replace(/\s+/g, ' ').trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(0, maxLen - 1))}…`;
}

/**
 * UTF-8 安全截断：保证结果字节数 <= maxBytes，且不产生半截多字节字符/乱码。
 *
 * @param {string} text
 * @param {number} maxBytes
 * @returns {string}
 */
export function truncateUtf8(text, maxBytes) {
  const source = asText(text);
  const limit = Math.max(0, Math.floor(Number(maxBytes) || 0));
  if (Buffer.byteLength(source, 'utf8') <= limit) return source;

  const buf = Buffer.from(source, 'utf8');
  let end = Math.min(limit, buf.length);
  // 退回到字符边界：不能停在 UTF-8 续字节上
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;

  let out = buf.toString('utf8', 0, end);
  // 兜底：若仍残留替换字符（例如 4 字节序列被切），继续回退
  while (out.length && out.charCodeAt(out.length - 1) === 0xfffd && end > 0) {
    end -= 1;
    while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
    out = buf.toString('utf8', 0, end);
  }
  return out;
}

/** 剥离系统壳，返回纯用户原文（纯机械删除，不做任何改写）。 */
export function stripSystemShells(text) {
  let s = asText(text);
  // 引导句先于标签删除：形如 The following is a <SYSTEM_MESSAGE> ... pay attention to.
  s = s.replace(SYSTEM_MESSAGE_LEAD_RE, '');
  // 逐标签替换：USER_REQUEST 保留内部原文，其余系统壳整体丢弃
  for (const tag of SYSTEM_SHELL_TAGS) {
    const re = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'gi');
    s = s.replace(re, tag === 'USER_REQUEST' ? '$1' : '');
  }
  // 残留的孤立/未闭合标签（大小写不敏感）
  for (const tag of SYSTEM_SHELL_TAGS) {
    s = s.replace(new RegExp(`<\\/?${tag}>`, 'gi'), '');
  }
  return s.replace(/\n{3,}/g, '\n\n').trim();
}

/* ------------------------------------------------------------------ *
 * 工具调用归一
 * ------------------------------------------------------------------ */

/** 解一层 JSON 字符串编码（AGY 的 args 常被双重编码）。 */
export function unwrapJsonString(value, depth = 0) {
  if (depth > 3 || typeof value !== 'string') return value;
  const s = value.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === 'string') return unwrapJsonString(parsed, depth + 1);
      return value;
    } catch {
      return value;
    }
  }
  return value;
}

/** 提取工具短名：`mcp_agy-fast_fast_apply_edits` -> `apply_edits`。 */
export function toolKey(name) {
  const raw = asText(name).trim();
  if (!raw) return '';
  const lower = raw.toLowerCase();
  if (!lower.startsWith('mcp_')) return lower;

  const tail = lower.slice(4);
  let best = '';
  for (const known of KNOWN_TOOL_KEYS) {
    if (tail === known || tail.endsWith(`_${known}`)) {
      if (known.length > best.length) best = known;
    }
  }
  if (best) return best;
  const parts = tail.split('_').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : tail;
}

function classifyToolKind(key) {
  if (READ_TOOL_KEYS.has(key)) return 'read';
  if (WRITE_TOOL_KEYS.has(key)) return 'write';
  if (key === 'run_command' || key === 'run_terminal_cmd') return 'command';
  if (key === 'search_web' || /search/.test(key)) return 'search';
  return 'other';
}

function pickString(args, keys) {
  if (!args || typeof args !== 'object') return '';
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string' && value.trim()) return asText(unwrapJsonString(value));
  }
  return '';
}

/** 从 args 里收集文件路径（含 apply_edits 的嵌套 Edits 数组）。 */
function collectPathsFromArgs(args) {
  const found = [];
  if (!args || typeof args !== 'object') return found;

  const push = (value) => {
    const raw = asText(unwrapJsonString(value)).trim().replace(/^["']|["']$/g, '');
    if (raw) found.push(raw);
  };

  for (const key of PATH_ARG_KEYS) {
    if (typeof args[key] === 'string') push(args[key]);
  }
  for (const container of NESTED_PATH_CONTAINERS) {
    const list = args[container];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (item && typeof item === 'object') {
        for (const key of PATH_ARG_KEYS) {
          if (typeof item[key] === 'string') {
            push(item[key]);
            break;
          }
        }
      } else if (typeof item === 'string') {
        push(item);
      }
    }
  }
  return found;
}

/** 归一化文件路径。 */
function normalizeFilePath(raw) {
  let s = asText(unwrapJsonString(raw)).trim();
  s = s.replace(/^["']+|["']+$/g, '');
  if (!s) return '';
  s = toPosix(s).replace(/\/{2,}/g, '/');
  s = s.replace(/^\.\//, '');
  return s;
}

/** 相对工作区化（Windows 大小写不敏感）。 */
function relativize(filePath, workspaceRoot) {
  const abs = trimPosix(normalizeFilePath(filePath));
  if (!abs) return '';
  if (!workspaceRoot) return abs;
  const root = trimPosix(toPosix(workspaceRoot));
  if (!root) return abs;
  const a = abs.toLowerCase();
  const r = root.toLowerCase();
  if (a === r) return abs.split('/').pop() || abs;
  if (a.startsWith(`${r}/`)) return abs.slice(root.length + 1);
  return abs;
}

/** 生成尖峰展示用的工具描述：`{ key, detail, summary }`，summary 形如 `run_command: npm test`。 */
function describeToolCall(call) {
  if (!call) return { key: '', detail: '', summary: '(模型推理)' };
  const key = call.key || call.name || 'tool';
  let detail = '';

  if (call.kind === 'command') {
    detail = pickString(call.args, ['CommandLine', 'command', 'cmd', 'command_line']);
  } else if (call.kind === 'read' || call.kind === 'write') {
    detail = pickString(call.args, PATH_ARG_KEYS);
    detail = detail.replace(/^["']+|["']+$/g, '');
  } else if (call.kind === 'search') {
    detail = pickString(call.args, ['query', 'Query', 'queries', 'Queries', 'pattern', 'q']);
  } else {
    detail = pickString(call.args, ['toolSummary', 'summary', 'focus', 'query']);
  }

  const compact = oneLine(detail, 60);
  return { key, detail: compact, summary: compact ? `${key}: ${compact}` : key };
}

/** 从一步的工具调用里挑出「真正干活」的那个（跳过 update_focus 之类元工具）。 */
function pickPrimaryToolCall(toolCalls) {
  if (!Array.isArray(toolCalls) || !toolCalls.length) return null;
  return toolCalls.find((call) => !META_TOOL_KEYS.has(call.key)) || toolCalls[0];
}

/* ------------------------------------------------------------------ *
 * transcript 解析
 * ------------------------------------------------------------------ */

function safeParseJsonLine(line) {
  const s = line.trim();
  if (!s) return null;
  try {
    const parsed = JSON.parse(s);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function parseTimestamp(value) {
  if (!value) return null;
  const t = Date.parse(String(value));
  return Number.isFinite(t) ? t : null;
}

/**
 * 解析 transcript.jsonl 为逐步火焰账单。
 *
 * @param {string|Buffer} rawJsonl
 * @param {object} [meta]
 * @param {string} [meta.conversationId]
 * @param {string} [meta.sourceApp]
 * @param {string} [meta.workspace]
 * @param {string} [meta.workspaceRoot] 用于把文件路径相对化
 * @param {string} [meta.transcriptPath]
 * @param {string} [meta.title]
 * @returns {object}
 */
export function parseTranscriptForLedger(rawJsonl, meta = {}) {
  const text = Buffer.isBuffer(rawJsonl) ? rawJsonl.toString('utf8') : asText(rawJsonl);
  const cleaned = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

  const workspaceRoot = meta.workspaceRoot || '';
  const steps = [];
  let invalidLines = 0;
  let turn = 0;

  let prevTotalInput = 0;
  let firstUserPrompt = '';

  for (const line of cleaned.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const record = safeParseJsonLine(line);
    if (!record) {
      invalidLines += 1;
      continue;
    }

    const type = asText(record.type) || 'UNKNOWN';
    const status = asText(record.status) || '';
    const isUser = type === 'USER_INPUT' || asText(record.source) === 'USER_EXPLICIT';
    if (isUser) turn += 1;

    const toolCalls = Array.isArray(record.tool_calls)
      ? record.tool_calls
          .filter((call) => call && typeof call === 'object')
          .map((call) => {
            const name = asText(call.name) || 'tool';
            const key = toolKey(name);
            const args = call.args && typeof call.args === 'object' ? call.args : {};
            return { name, key, kind: classifyToolKind(key), args };
          })
      : [];

    const inputTokens = toInt(record.input_tokens);
    const cacheReadTokens = toInt(record.cache_read_tokens);
    const outputTokens = toInt(record.output_tokens);
    const totalInput = inputTokens + cacheReadTokens;
    const hasTokens =
      record.input_tokens != null || record.cache_read_tokens != null || record.output_tokens != null;

    let deltaInput = 0;
    if (hasTokens) {
      deltaInput = totalInput - prevTotalInput;
      prevTotalInput = totalInput;
    }

    const rawContent = asText(record.content);
    const stripped = isUser ? stripSystemShells(rawContent) : '';
    if (isUser && !firstUserPrompt && stripped) firstUserPrompt = stripped;

    const recordError = asText(record.error);
    const isError = Boolean(recordError) || status === 'ERROR' || type === 'ERROR_MESSAGE';

    steps.push({
      stepIndex: steps.length,
      rawStepIndex: toInt(record.step_index),
      turn,
      type,
      source: asText(record.source),
      status,
      model: asText(record.model),
      inputTokens,
      cacheReadTokens,
      outputTokens,
      totalInput,
      deltaInput,
      hasTokens,
      toolCalls,
      createdAt: asText(record.created_at),
      createdAtMs: parseTimestamp(record.created_at),
      error: isError ? recordError || `${type}/${status || 'ERROR'}` : null,
      content: isUser ? stripped : rawContent,
      contentLength: rawContent.length,
      isUser,
      isSystem: type === 'SYSTEM_MESSAGE',
    });
  }

  // 汇总
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let errorCount = 0;
  const models = [];
  const modelSeen = new Set();

  for (const step of steps) {
    inputTokens += step.inputTokens;
    cacheReadTokens += step.cacheReadTokens;
    outputTokens += step.outputTokens;
    if (step.error) errorCount += 1;
    if (step.model && !modelSeen.has(step.model)) {
      modelSeen.add(step.model);
      models.push(step.model);
    }
  }

  const grandInput = inputTokens + cacheReadTokens;
  const cacheHitPct = grandInput > 0 ? Math.round((cacheReadTokens / grandInput) * 1000) / 10 : 0;

  const turnCount = steps.reduce((n, step) => n + (step.isUser ? 1 : 0), 0);
  const modelStepCount = steps.reduce((n, step) => n + (step.hasTokens ? 1 : 0), 0);

  // 高耗尖峰 Top 5
  const topSpikes = steps
    .filter((step) => step.hasTokens && step.deltaInput > 0)
    .sort((a, b) => b.deltaInput - a.deltaInput || a.stepIndex - b.stepIndex)
    .slice(0, 5)
    .map((step) => {
      const primary = pickPrimaryToolCall(step.toolCalls);
      const described = describeToolCall(primary);
      return {
        stepIndex: step.stepIndex,
        turn: step.turn,
        deltaInput: step.deltaInput,
        totalInput: step.totalInput,
        inputTokens: step.inputTokens,
        cacheReadTokens: step.cacheReadTokens,
        outputTokens: step.outputTokens,
        model: step.model,
        toolName: primary ? primary.key : null,
        toolDetail: described.detail,
        summary: described.summary,
        createdAt: step.createdAt,
      };
    });

  // 文件读写统计
  const fileStats = new Map();
  const modifiedFiles = [];
  const modifiedSeen = new Set();

  const registerFile = (rawPath, kind) => {
    const rel = relativize(rawPath, workspaceRoot);
    if (!rel) return;
    const key = rel.toLowerCase();
    let entry = fileStats.get(key);
    if (!entry) {
      entry = { path: rel, reads: 0, edits: 0, total: 0 };
      fileStats.set(key, entry);
    }
    if (kind === 'read') entry.reads += 1;
    else entry.edits += 1;
    entry.total = entry.reads + entry.edits;

    if (kind === 'write' && !modifiedSeen.has(key)) {
      modifiedSeen.add(key);
      modifiedFiles.push(rel);
    }
  };

  for (const step of steps) {
    for (const call of step.toolCalls) {
      if (call.kind !== 'read' && call.kind !== 'write') continue;
      const paths = collectPathsFromArgs(call.args);
      for (const filePath of paths) registerFile(filePath, call.kind);
    }
  }

  const repeatedFiles = [...fileStats.values()]
    .filter((entry) => entry.total >= 3)
    .sort((a, b) => b.total - a.total || a.path.localeCompare(b.path))
    .map((entry) => ({ ...entry }));

  const conversationId =
    meta.conversationId || extractConversationId(meta.transcriptPath) || 'unknown';

  return {
    meta: {
      conversationId,
      shortId: conversationId.slice(0, 8),
      sourceApp: meta.sourceApp || '',
      workspace: meta.workspace || '',
      workspaceRoot,
      transcriptPath: meta.transcriptPath || '',
      title: meta.title || '',
      generatedAt: meta.generatedAt || '',
    },
    steps,
    turns: buildTurns(steps),
    totals: {
      turnCount,
      stepCount: steps.length,
      modelStepCount,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      totalInput: grandInput,
      cacheHitPct,
      models,
      errorCount,
      invalidLines,
      firstCreatedAt: steps.find((s) => s.createdAt)?.createdAt || '',
      lastCreatedAt: [...steps].reverse().find((s) => s.createdAt)?.createdAt || '',
    },
    topSpikes,
    repeatedFiles,
    modifiedFiles,
    firstUserPrompt,
  };
}

function buildTurns(steps) {
  const turns = [];
  const byTurn = new Map();
  for (const step of steps) {
    if (step.isUser) {
      const entry = {
        turn: step.turn,
        stepIndex: step.stepIndex,
        createdAt: step.createdAt,
        prompt: step.content,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        toolNames: [],
        hasDshOffload: false,
      };
      turns.push(entry);
      byTurn.set(step.turn, entry);
      continue;
    }
    const current = byTurn.get(step.turn);
    if (!current) continue;
    current.inputTokens += Number(step.inputTokens) || 0;
    current.outputTokens += Number(step.outputTokens) || 0;
    current.cacheReadTokens += Number(step.cacheReadTokens) || 0;
    if (Array.isArray(step.toolCalls)) {
      for (const call of step.toolCalls) {
        const name = asText(call?.name || call?.key);
        if (name && !current.toolNames.includes(name)) current.toolNames.push(name);
      }
    }
  }
  for (const t of turns) {
    t.hasDshOffload = t.toolNames.some((name) =>
      DSH_OFFLOAD_TOOL_HINTS.some((hint) => name.includes(hint)),
    );
  }
  return turns;
}

/** 从 transcript 路径里取 conversationId（brain/<cid>/...）。 */
export function extractConversationId(transcriptPath) {
  const p = toPosix(transcriptPath);
  const m = /brain\/([^/]+)\//i.exec(p);
  if (m) return m[1];
  const uuid = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(p);
  return uuid ? uuid[1] : '';
}

/* ------------------------------------------------------------------ *
 * Markdown 渲染
 * ------------------------------------------------------------------ */

function renderOverview(parsed) {
  const { meta, totals } = parsed;
  const rows = [
    ['会话', meta.conversationId],
    ['来源', meta.sourceApp || '未知'],
    ['工作区', meta.workspace || meta.workspaceRoot || '未记录'],
    ['模型', totals.models.length ? totals.models.join(', ') : '未记录'],
    ['轮次 / 步数', `${fmtNum(totals.turnCount)} / ${fmtNum(totals.stepCount)}`],
    [
      'Input / Cache Read / Output',
      `${fmtNum(totals.inputTokens)} / ${fmtNum(totals.cacheReadTokens)} / ${fmtNum(totals.outputTokens)}`,
    ],
    ['缓存命中率', `${totals.cacheHitPct.toFixed(1)}%`],
    ['错误步数', fmtNum(totals.errorCount)],
  ];

  const lines = ['## 1. 总览', '', '| 项 | 值 |', '| --- | --- |'];
  for (const [label, value] of rows) {
    lines.push(`| ${label} | ${String(value).replace(/\|/g, '\\|')} |`);
  }
  lines.push('');
  return lines;
}

function renderSpikes(parsed) {
  const lines = ['## 2. 高耗尖峰火焰榜', ''];
  if (!parsed.topSpikes.length) {
    lines.push('_无 token 增量记录_', '');
  } else {
    lines.push('Top 5 Cost Spikes', '');
    parsed.topSpikes.forEach((spike, index) => {
      const sign = spike.deltaInput < 0 ? '' : '+';
      lines.push(
        `${index + 1}. 🔥 Step ${spike.stepIndex} [${sign}${fmtNum(spike.deltaInput)} tok] — ${spike.summary}`,
      );
    });
    lines.push('');
  }

  lines.push(`### 重复操作（>= 3 次）`, '');
  if (!parsed.repeatedFiles.length) {
    lines.push('_无重复读写文件_', '');
  } else {
    lines.push('| 文件 | 读取 | 改写 | 合计 |', '| --- | --- | --- | --- |');
    for (const file of parsed.repeatedFiles) {
      lines.push(
        `| \`${file.path.replace(/\|/g, '\\|')}\` | ${fmtNum(file.reads)} | ${fmtNum(file.edits)} | ${fmtNum(file.total)} |`,
      );
    }
    lines.push('');
  }
  return lines;
}

function renderTimeline(parsed, { maxContentChars = 600 } = {}) {
  const lines = ['## 3. 纯净对话与工具时间线', ''];

  if (!parsed.steps.length) {
    lines.push('_空 transcript_', '');
    return lines;
  }

  let currentTurn = null;
  for (const step of parsed.steps) {
    if (step.isUser) {
      const prompt = oneLine(step.content, 400);
      lines.push(`### 轮次 ${step.turn}`, '', `> ${prompt || '(空)'}`, '');
      currentTurn = step.turn;
      continue;
    }
    if (currentTurn === null) {
      lines.push('### 前置', '');
      currentTurn = 0;
    }

    const badge = `\`[Step ${step.stepIndex}] ${step.type}${step.model ? ` · ${step.model}` : ''}\``;
    const tokens = step.hasTokens
      ? ` · in ${fmtNum(step.totalInput)} / out ${fmtNum(step.outputTokens)}`
      : '';
    const toolNames = step.toolCalls.length ? ` · 工具: ${step.toolCalls.map((c) => c.key).join(', ')}` : '';
    const errorTag = step.error ? ` · ⚠️ ${oneLine(step.error, 80)}` : '';

    if (step.toolCalls.length || step.contentLength > maxContentChars) {
      const summary = oneLine(step.content, 160) || '(输出省略)';
      lines.push(
        `<details><summary>${badge}${tokens}${toolNames}${errorTag} — ${summary}</summary>`,
        '',
        '~~~text',
        asText(step.content).slice(0, maxContentChars),
        '~~~',
        '',
        '</details>',
        '',
      );
    } else {
      lines.push(`- ${badge}${tokens}${toolNames}${errorTag}`);
      if (step.content) lines.push(`  - ${oneLine(step.content, 240)}`);
    }
  }

  lines.push('');
  return lines;
}

/**
 * 渲染结构化 Markdown 账单。
 *
 * @param {object} parsedLedger parseTranscriptForLedger 的返回值
 * @returns {string}
 */
export function renderLedgerMarkdown(parsedLedger) {
  const parsed = parsedLedger || { meta: {}, totals: {}, topSpikes: [], repeatedFiles: [], steps: [] };
  const totals = parsed.totals || {};
  const meta = parsed.meta || {};

  const title = `# 🔥 Token 火焰账单 · ${meta.shortId || meta.conversationId || 'unknown'}`;
  const subtitleParts = [];
  if (meta.title) subtitleParts.push(meta.title);
  if (meta.sourceApp) subtitleParts.push(`来源 ${meta.sourceApp}`);
  if (totals.firstCreatedAt) subtitleParts.push(`起 ${totals.firstCreatedAt}`);

  const lines = [title, ''];
  if (subtitleParts.length) {
    lines.push(`> ${subtitleParts.join(' · ')}`, '');
  }

  lines.push(...renderOverview(parsed));
  lines.push(...renderSpikes(parsed));
  lines.push(...renderTimeline(parsed));

  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n')}\n`;
}

/* ------------------------------------------------------------------ *
 * 导出到文件
 * ------------------------------------------------------------------ */

/**
 * 读取 transcript、解析、渲染 Markdown 并写盘。
 *
 * @param {object} opts
 * @param {string} opts.transcriptPath
 * @param {string} opts.outputPath
 * @param {object} [opts.meta]
 * @returns {{outputPath:string, parsed:object}}
 */
export function exportLedgerToFile({ transcriptPath, outputPath, meta = {} } = {}) {
  if (!transcriptPath) throw new Error('exportLedgerToFile: transcriptPath 必填');
  if (!outputPath) throw new Error('exportLedgerToFile: outputPath 必填');

  const raw = fs.readFileSync(transcriptPath, 'utf8');
  const mergedMeta = { transcriptPath, ...meta };
  const parsed = parseTranscriptForLedger(raw, mergedMeta);
  const markdown = renderLedgerMarkdown(parsed);

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, markdown, 'utf8');

  return { outputPath, parsed };
}

/* ------------------------------------------------------------------ *
 * 433B 纯原文换仓快照
 * ------------------------------------------------------------------ */

function normalizeDiagnostics(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return { errors: 0, warnings: 0 };

  const countOf = (value) => {
    if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.round(value));
    if (Array.isArray(value)) return value.length;
    return null;
  };

  let errors = countOf(snapshot.errors);
  let warnings = countOf(snapshot.warnings);
  if (errors == null) {
    for (const key of ['errorCount', 'errorsCount', 'totalErrors']) {
      if (typeof snapshot[key] === 'number') {
        errors = Math.max(0, Math.round(snapshot[key]));
        break;
      }
    }
  }
  if (warnings == null) {
    for (const key of ['warningCount', 'warningsCount', 'totalWarnings']) {
      if (typeof snapshot[key] === 'number') {
        warnings = Math.max(0, Math.round(snapshot[key]));
        break;
      }
    }
  }
  if (errors == null || warnings == null) {
    const list = Array.isArray(snapshot.diagnostics) ? snapshot.diagnostics : [];
    let e = 0;
    let w = 0;
    for (const item of list) {
      const severity = asText(item && (item.severity || item.level || item.type)).toLowerCase();
      if (severity.includes('error')) e += 1;
      else if (severity.includes('warn')) w += 1;
    }
    if (errors == null) errors = e;
    if (warnings == null) warnings = w;
  }

  return { errors: errors || 0, warnings: warnings || 0 };
}

function buildHandoffMarkdown({ shortId, prompt, files, diagnostics }) {
  const lines = [
    `# handoff ${shortId}`,
    '',
    `需求原文(${Buffer.byteLength(prompt, 'utf8')}B):`,
    prompt,
    '',
    `已改文件(${files.length}):`,
    ...(files.length ? files.map((file) => `- ${file}`) : ['- (无)']),
    '',
    `诊断: E${diagnostics.errors} W${diagnostics.warnings} -> ${DIAGNOSTICS_POINTER}`,
  ];
  return lines.join('\n');
}

/**
 * 构造纯机械切片的换仓交接快照（0 模型改写）。
 *
 * @param {object} opts
 * @param {string} opts.transcriptPath
 * @param {string} [opts.workspaceRoot]
 * @param {object|null} [opts.diagnosticsSnapshot]
 * @param {string} [opts.conversationId]
 * @param {number} [opts.maxPromptBytes=220]
 * @returns {{shortId:string,filename:string,markdown:string,clipboardPrompt:string,byteLength:number}}
 */
export function buildPureHandoffSnapshot({
  transcriptPath,
  workspaceRoot = '',
  diagnosticsSnapshot = null,
  conversationId = '',
  maxPromptBytes = HANDOFF_MAX_PROMPT_BYTES,
} = {}) {
  if (!transcriptPath) throw new Error('buildPureHandoffSnapshot: transcriptPath 必填');

  const cid = conversationId || extractConversationId(transcriptPath) || 'unknown';
  const shortId = cid.slice(0, 8);
  const filename = `handoff-${shortId}.md`;

  const promptLimit = Math.max(
    0,
    Math.min(Number.isFinite(Number(maxPromptBytes)) ? Number(maxPromptBytes) : HANDOFF_MAX_PROMPT_BYTES, 4000),
  );

  const raw = fs.readFileSync(transcriptPath, 'utf8');
  const parsed = parseTranscriptForLedger(raw, { conversationId: cid, workspaceRoot });

  // 纯机械切片：原文只做剥壳 + UTF-8 安全截断
  const rawPrompt = parsed.firstUserPrompt || '';
  let prompt = truncateUtf8(rawPrompt, promptLimit);

  let files = parsed.modifiedFiles.slice(0, HANDOFF_MAX_FILES);
  files = [...new Set(files)];

  const diagnostics = normalizeDiagnostics(diagnosticsSnapshot);

  let markdown = buildHandoffMarkdown({ shortId, prompt, files, diagnostics });
  let byteLength = Buffer.byteLength(markdown, 'utf8');

  // 超硬上限时：先砍文件清单，再压缩原文切片
  while (byteLength > HANDOFF_HARD_CAP_BYTES && files.length > 1) {
    files = files.slice(0, files.length - 1);
    markdown = buildHandoffMarkdown({ shortId, prompt, files, diagnostics });
    byteLength = Buffer.byteLength(markdown, 'utf8');
  }
  while (byteLength > HANDOFF_HARD_CAP_BYTES && Buffer.byteLength(prompt, 'utf8') > 32) {
    const nextLimit = Math.max(32, Math.floor(Buffer.byteLength(prompt, 'utf8') * 0.75));
    prompt = truncateUtf8(prompt, nextLimit);
    markdown = buildHandoffMarkdown({ shortId, prompt, files, diagnostics });
    byteLength = Buffer.byteLength(markdown, 'utf8');
  }
  if (byteLength > HANDOFF_HARD_CAP_BYTES) {
    markdown = truncateUtf8(markdown, HANDOFF_HARD_CAP_BYTES);
    byteLength = Buffer.byteLength(markdown, 'utf8');
  }

  const clipboardPrompt =
    `请先用 read_file 读取 ${HANDOFF_DIR}/${filename} 与相关源码继续执行`;

  return { shortId, filename, markdown, clipboardPrompt, byteLength };
}

/** 交接快照落盘路径（相对工作区）。 */
export function handoffRelativePath(filename) {
  return `${HANDOFF_DIR}/${filename}`;
}

export const HANDOFF_LIMITS = Object.freeze({
  hardCapBytes: HANDOFF_HARD_CAP_BYTES,
  targetBytes: HANDOFF_TARGET_BYTES,
  maxPromptBytes: HANDOFF_MAX_PROMPT_BYTES,
  maxFiles: HANDOFF_MAX_FILES,
  diagnosticsPointer: DIAGNOSTICS_POINTER,
});

export default {
  SYSTEM_SHELL_TAGS,
  truncateUtf8,
  stripSystemShells,
  unwrapJsonString,
  toolKey,
  extractConversationId,
  parseTranscriptForLedger,
  renderLedgerMarkdown,
  exportLedgerToFile,
  buildPureHandoffSnapshot,
  handoffRelativePath,
  HANDOFF_LIMITS,
};
