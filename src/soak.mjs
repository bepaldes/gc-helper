/**
 * GC-Helper — Autonomous Multi-Mode Soak Probe
 * Periodically probes GhostCLI API (uncached short + reasoning/thinking)
 * and headless Claude Code / Codex permission modes in isolated temp dirs.
 * Appends results to results.jsonl and regenerates summary.md after each cycle.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { ipFetch, ipFamilyFromMode, normalizeIpMode, formatIpLabel } from './net.mjs';
import { detectExistingKey, detectConfiguredEndpoint } from './detect.mjs';
import { normalizeUrls } from './audit.mjs';
import { deduplicateModelsByHighestContext } from './test-models.mjs';

const colors = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  magenta: '\x1b[35m'
};

/**
 * Parses a human duration string such as "12h", "30m", "120s", or raw ms integer.
 */
export function parseDurationMs(value, fallbackMs) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.round(value);
  if (typeof value !== 'string' || !value.trim()) return fallbackMs;
  const trimmed = value.trim().toLowerCase();
  const match = trimmed.match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/);
  if (!match) return fallbackMs;
  const amount = parseFloat(match[1]);
  const unit = match[2] || 's';
  const mult = unit === 'ms' ? 1
    : unit === 's' ? 1000
    : unit === 'm' ? 60 * 1000
    : unit === 'h' ? 60 * 60 * 1000
    : 24 * 60 * 60 * 1000;
  return Math.max(100, Math.round(amount * mult));
}

export function formatDurationShort(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '-';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(2)}s`;
  const min = Math.floor(sec / 60);
  const remSec = Math.round(sec % 60);
  if (min < 60) return `${min}m${remSec > 0 ? ` ${remSec}s` : ''}`;
  const hrs = Math.floor(min / 60);
  const remMin = min % 60;
  return `${hrs}h${remMin > 0 ? ` ${remMin}m` : ''}`;
}

export function redactSecrets(text, apiKey = '') {
  let out = String(text ?? '');
  if (apiKey && apiKey.length >= 6) {
    out = out.split(apiKey).join('[REDACTED]');
  }
  out = out.replace(/gcli_[A-Za-z0-9_-]{6,}/g, 'gcli_[REDACTED]');
  out = out.replace(/sk-[A-Za-z0-9_-]{12,}/g, 'sk-[REDACTED]');
  return out;
}

export function makeRunId(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export function defaultSoakDir(runId = makeRunId()) {
  return path.join(os.homedir(), '.gc-helper', 'soak', runId);
}

/**
 * Generates an uncached arithmetic prompt with a random nonce.
 */
export function buildShortPrompt(rng = () => Math.random()) {
  const nonce = crypto.randomBytes(3).toString('hex');
  const a = 31 + Math.floor(rng() * 59);
  const b = 3 + Math.floor(rng() * 7);
  const expected = a * b;
  return {
    nonce,
    expected,
    prompt: `Reply with only the word OK and the number ${a} multiplied by ${b}. No extra text. [ref:${nonce}]`,
    validate: (text) => new RegExp(`\\b${expected}\\b`).test(String(text || ''))
  };
}

/**
 * Generates a unique logic puzzle prompt whose answer requires tracking all 4 clues.
 * Canonical solution: Ana (dog, tea), Bruno (bird, juice), Carla (cat, coffee).
 */
export function buildReasoningPrompt() {
  const nonce = crypto.randomBytes(3).toString('hex');
  const prompt = [
    'Three friends (Ana, Bruno, and Carla) each have a different pet (cat, dog, bird) and drink a different beverage (tea, coffee, juice).',
    '1. Ana does not own the cat and does not drink coffee.',
    '2. The dog owner drinks tea.',
    '3. Bruno owns the bird.',
    '4. Carla does not drink juice.',
    `List who owns which pet and drinks which beverage in 3 short lines, then add one sentence verifying every clue. [ref:${nonce}]`
  ].join('\n');

  const validate = (text) => {
    const s = String(text || '').toLowerCase();
    const lines = s.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const hasMatch = (name, pet, drink) =>
      lines.some(l => l.includes(name) && l.includes(pet) && l.includes(drink)) ||
      new RegExp(`${name}[^\\n.]{0,40}${pet}[^\\n.]{0,30}${drink}`).test(s) ||
      new RegExp(`${name}[^\\n.]{0,40}${drink}[^\\n.]{0,30}${pet}`).test(s);
    return hasMatch('ana', 'dog', 'tea') &&
      hasMatch('bruno', 'bird', 'juice') &&
      hasMatch('carla', 'cat', 'coffee');
  };

  return { nonce, prompt, validate };
}

function extractText(data) {
  if (!data) return '';
  if (typeof data.content === 'string') return data.content;
  if (Array.isArray(data.content)) {
    const textBlock = data.content.find(c => c && c.type === 'text');
    if (textBlock && typeof textBlock.text === 'string') return textBlock.text;
    for (const block of data.content) {
      if (block && typeof block.text === 'string') return block.text;
    }
  }
  return data.choices?.[0]?.message?.content || '';
}

function hasThinkingBlock(data) {
  return Array.isArray(data?.content) && data.content.some(c => c && c.type === 'thinking');
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function avg(values) {
  if (!values.length) return null;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function fmtSec(val) {
  return val == null ? '-' : `${val.toFixed(2)}s`;
}

/**
 * Parses Claude Code `--output-format stream-json --verbose` output for
 * retries, thinking blocks, API duration, token usage, and final text.
 */
export function parseClaudeStreamJson(stdout = '', stderr = '') {
  const result = {
    retries: 0,
    retryNotes: [],
    permissionDenials: 0,
    denialTools: [],
    thinkingPresent: false,
    apiDurationSec: null,
    numTurns: null,
    finalText: '',
    lastError: null
  };

  for (const line of String(stdout || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let ev;
    try { ev = JSON.parse(trimmed); } catch { continue; }

    if (ev.type === 'system' && ev.subtype === 'api_retry') {
      result.retries++;
      const status = ev.error_status || ev.status || ev.error || 'retry';
      const delay = ev.retry_delay_ms != null ? `${(ev.retry_delay_ms / 1000).toFixed(2)}s` : '';
      result.retryNotes.push(`${status}${delay ? ` (${delay})` : ''}`);
    } else if (/retry/i.test(ev.type || '') || /retry/i.test(ev.subtype || '')) {
      result.retries++;
      result.retryNotes.push(String(ev.subtype || ev.type).slice(0, 40));
    }

    const content = ev.message?.content;
    if (Array.isArray(content) && content.some(c => c && c.type === 'thinking')) {
      result.thinkingPresent = true;
    }

    if (ev.type === 'result') {
      if (typeof ev.result === 'string') result.finalText = ev.result;
      if (typeof ev.duration_api_ms === 'number') {
        result.apiDurationSec = Number((ev.duration_api_ms / 1000).toFixed(3));
      }
      if (typeof ev.num_turns === 'number') result.numTurns = ev.num_turns;
      if (Array.isArray(ev.permission_denials) && ev.permission_denials.length > 0) {
        result.permissionDenials = ev.permission_denials.length;
        result.denialTools = ev.permission_denials.map(d => d?.tool_name || d?.tool || 'unknown');
      }
      if (ev.is_error && ev.result) result.lastError = String(ev.result).slice(0, 140);
    }
  }

  for (const line of String(stderr || '').split(/\r?\n/)) {
    if (/retry|backoff|rate.?limit|overloaded|529|503|429/i.test(line)) {
      const clean = line.trim().slice(0, 120);
      if (clean && !result.retryNotes.includes(clean)) {
        result.retryNotes.push(clean);
      }
      if (/retry/i.test(line) && result.retries === 0) {
        result.retries++;
      }
    }
  }

  return result;
}

/**
 * Parses Codex `--json` JSONL output and stderr for stream errors,
 * metadata warnings, reasoning token counts, and assistant messages.
 */
export function parseCodexJsonl(stdout = '', stderr = '') {
  const result = {
    diagnostics: [],
    reasoningTokens: 0,
    outputTokens: 0,
    inputTokens: 0,
    assistantText: '',
    retries: 0
  };

  for (const line of String(stdout || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let ev;
    try { ev = JSON.parse(trimmed); } catch { continue; }

    if (ev.type === 'item.completed' && ev.item) {
      if (ev.item.type === 'error' && ev.item.message) {
        result.diagnostics.push(String(ev.item.message).slice(0, 140));
      } else if (ev.item.type === 'agent_message' && typeof ev.item.text === 'string') {
        result.assistantText += ` ${ev.item.text}`;
      }
    } else if (ev.type === 'error' && ev.message) {
      result.diagnostics.push(String(ev.message).slice(0, 140));
    } else if (ev.type === 'turn.completed' && ev.usage) {
      result.inputTokens += ev.usage.input_tokens || 0;
      result.outputTokens += ev.usage.output_tokens || 0;
      result.reasoningTokens += ev.usage.reasoning_output_tokens || 0;
    }
  }

  for (const line of String(stderr || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/\bERROR\b|OutputTextDelta|retry|timeout|429|503|502/i.test(trimmed)) {
      result.diagnostics.unshift(trimmed.slice(0, 140));
      if (/retry/i.test(trimmed)) result.retries++;
    }
  }

  result.assistantText = result.assistantText.trim();
  return result;
}

/**
 * Renders an aggregated Markdown report from all JSONL records collected so far.
 */
export function renderSummaryMarkdown(records, meta = {}) {
  const lines = [];
  lines.push(`# GhostCLI Soak Report`);
  lines.push('');
  lines.push(`- **Started:** ${meta.startedAt || '-'}`);
  lines.push(`- **Updated:** ${new Date().toISOString()}`);
  lines.push(`- **Endpoint:** \`${meta.endpoint || '-'}\``);
  lines.push(`- **Schedule:** duration \`${meta.durationLabel || '-'}\`, interval \`${meta.intervalLabel || '-'}\`, timeout \`${meta.timeoutLabel || '-'}\``);
  lines.push(`- **Cycles Completed:** ${meta.completedCycles ?? 0}`);
  lines.push(`- **Total Checks Logged:** ${records.length}`);
  lines.push('');

  const models = [...new Set(records.map(r => r.model).filter(Boolean))];
  const apiRecords = records.filter(r => r.layer === 'api');

  if (apiRecords.length > 0) {
    lines.push('## Direct Uncached API Summary');
    lines.push('');
    lines.push('| Model | Short OK | Short Avg | Short P95 | Deep OK | Deep Avg | Deep P95 | Thinking | Reasoning |');
    lines.push('| --- | :---: | ---: | ---: | :---: | ---: | ---: | :---: | :---: |');

    for (const model of models) {
      const sAll = apiRecords.filter(r => r.model === model && r.mode === 'short');
      const dAll = apiRecords.filter(r => r.model === model && r.mode === 'deep');
      if (!sAll.length && !dAll.length) continue;

      const sOk = sAll.filter(r => r.ok);
      const dOk = dAll.filter(r => r.ok);
      const dThink = dAll.filter(r => r.thinkingPresent);
      const dValid = dAll.filter(r => r.answerValid);

      const sTimes = sOk.map(r => r.elapsedSec);
      const dTimes = dOk.map(r => r.elapsedSec);
      const pct = (num, den) => den > 0 ? `${Math.round((num / den) * 100)}%` : '-';

      lines.push(
        `| \`${model}\` | ${sOk.length}/${sAll.length} | ${fmtSec(avg(sTimes))} | ${fmtSec(percentile(sTimes, 95))} | ` +
        `${dOk.length}/${dAll.length} | ${fmtSec(avg(dTimes))} | ${fmtSec(percentile(dTimes, 95))} | ` +
        `${pct(dThink.length, dAll.length)} | ${pct(dValid.length, dAll.length)} |`
      );
    }
    lines.push('');
  }

  const cliRecords = records.filter(r => r.layer === 'claude' || r.layer === 'codex');
  if (cliRecords.length > 0) {
    lines.push('## Headless Harness Mode Comparison');
    lines.push('');
    lines.push('| Model | Harness:Mode | Pass | Timeouts | Denials | Retries | Thinking | Avg (s) | P95 (s) |');
    lines.push('| --- | --- | :---: | :---: | :---: | :---: | :---: | ---: | ---: |');

    const modes = ['claude:acceptEdits', 'claude:auto', 'claude:auto-ext-read', 'codex:workspace-write', 'codex:approve-for-me'];
    for (const model of models) {
      for (const key of modes) {
        const [layer, mode] = key.split(':');
        const subset = cliRecords.filter(r => r.model === model && r.layer === layer && r.mode === mode);
        if (!subset.length) continue;
        const okSubset = subset.filter(r => r.ok);
        const timeouts = subset.filter(r => r.status === 'TIMEOUT').length;
        const denials = subset.reduce((acc, r) => acc + (r.permissionDenials || 0), 0);
        const retries = subset.reduce((acc, r) => acc + (r.retries || 0), 0);
        const thinkCount = subset.filter(r => r.thinkingPresent).length;
        const times = okSubset.map(r => r.elapsedSec);
        lines.push(
          `| \`${model}\` | \`${key}\` | ${okSubset.length}/${subset.length} | ${timeouts} | ${denials} | ${retries} | ${thinkCount}/${subset.length} | ${fmtSec(avg(times))} | ${fmtSec(percentile(times, 95))} |`
        );
      }
    }
    lines.push('');
  }

  const failures = records.filter(r => !r.ok).slice(-10);
  if (failures.length > 0) {
    lines.push('## Recent Failures (Last 10)');
    lines.push('');
    lines.push('| Time | Cycle | Layer:Mode | Model | Status | Elapsed | Error |');
    lines.push('| --- | :---: | --- | --- | --- | ---: | --- |');
    for (const f of failures) {
      const err = String(f.error || '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').slice(0, 120);
      lines.push(
        `| ${f.ts} | ${f.cycle} | \`${f.layer}:${f.mode}\` | \`${f.model}\` | ${f.status} | ${fmtSec(f.elapsedSec)} | ${err} |`
      );
    }
    lines.push('');
  }

  return lines.join('\n');
}

function appendJsonl(filePath, record) {
  fs.appendFileSync(filePath, JSON.stringify(record) + '\n', 'utf8');
}

function writeSummary(filePath, records, meta) {
  fs.writeFileSync(filePath, renderSummaryMarkdown(records, meta), 'utf8');
}

async function fetchCatalogModels(urls, apiKey, ipFamily, timeoutMs = 15000) {
  try {
    const res = await ipFetch(urls.modelsUrl, {
      headers: {
        Authorization: `Bearer ${apiKey.trim()}`,
        'x-api-key': apiKey.trim(),
        Accept: 'application/json'
      },
      ipFamily,
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) return { ok: false, models: [], error: `HTTP ${res.status}` };
    const data = await res.json();
    const list = [
      ...(Array.isArray(data.data) ? data.data : []),
      ...(Array.isArray(data.models) ? data.models : [])
    ];
    return { ok: true, models: deduplicateModelsByHighestContext(list), error: null };
  } catch (err) {
    return { ok: false, models: [], error: redactSecrets(err.message, apiKey) };
  }
}

async function probeApiCall(messagesUrl, apiKey, ipFamily, model, prompt, maxTokens, timeoutMs, extraBody = {}) {
  const start = performance.now();
  try {
    const res = await ipFetch(messagesUrl, {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        Authorization: `Bearer ${apiKey}`,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model,
        max_tokens: maxTokens,
        messages: [{ role: 'user', content: prompt }],
        ...extraBody
      }),
      ipFamily,
      signal: AbortSignal.timeout(timeoutMs)
    });
    const elapsedSec = Number(((performance.now() - start) / 1000).toFixed(3));
    if (!res.ok) {
      const errText = redactSecrets(await res.text().catch(() => ''), apiKey).replace(/\s+/g, ' ').slice(0, 180);
      return {
        ok: false,
        status: `HTTP_${res.status}`,
        elapsedSec,
        text: '',
        thinkingPresent: false,
        error: `HTTP ${res.status}: ${errText}`
      };
    }
    const data = await res.json();
    const text = extractText(data).trim();
    return {
      ok: true,
      status: 'OK',
      elapsedSec,
      text,
      thinkingPresent: hasThinkingBlock(data),
      error: null
    };
  } catch (err) {
    const elapsedSec = Number(((performance.now() - start) / 1000).toFixed(3));
    const isTimeout = err.name === 'TimeoutError' || /timeout|abort/i.test(err.message || '');
    return {
      ok: false,
      status: isTimeout ? 'TIMEOUT' : 'ERROR',
      elapsedSec,
      text: '',
      thinkingPresent: false,
      error: isTimeout ? `Timeout after ${Math.round(timeoutMs / 1000)}s` : redactSecrets(err.message, apiKey)
    };
  }
}

function runCommandWithTimeout(command, args, cwd, timeoutMs, apiKey) {
  return new Promise((resolve) => {
    const start = performance.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    let child;
    try {
      child = spawn(command, args, {
        cwd,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (err) {
      resolve({
        ok: false,
        status: 'ERROR',
        elapsedSec: Number(((performance.now() - start) / 1000).toFixed(3)),
        stdout: '',
        stderr: '',
        error: redactSecrets(err.message, apiKey)
      });
      return;
    }

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => {
        if (!settled) {
          try { child.kill('SIGKILL'); } catch {}
        }
      }, 2000).unref();
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 32768) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 16384) stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: false,
        status: 'ERROR',
        elapsedSec: Number(((performance.now() - start) / 1000).toFixed(3)),
        stdout: redactSecrets(stdout, apiKey),
        stderr: redactSecrets(stderr, apiKey),
        error: redactSecrets(err.message, apiKey)
      });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const elapsedSec = Number(((performance.now() - start) / 1000).toFixed(3));
      if (timedOut) {
        resolve({
          ok: false,
          status: 'TIMEOUT',
          elapsedSec,
          stdout: redactSecrets(stdout, apiKey),
          stderr: redactSecrets(stderr, apiKey),
          error: `Timeout after ${Math.round(timeoutMs / 1000)}s`
        });
      } else if (code !== 0) {
        const snippet = redactSecrets((stderr || stdout).replace(/\s+/g, ' ').trim().slice(0, 180), apiKey);
        resolve({
          ok: false,
          status: `EXIT_${code}`,
          elapsedSec,
          stdout: redactSecrets(stdout, apiKey),
          stderr: redactSecrets(stderr, apiKey),
          error: `Exit ${code}${snippet ? `: ${snippet}` : ''}`
        });
      } else {
        resolve({
          ok: true,
          status: 'OK',
          elapsedSec,
          stdout: redactSecrets(stdout, apiKey),
          stderr: redactSecrets(stderr, apiKey),
          error: null
        });
      }
    });
  });
}

async function runCliModeProbe({ layer, mode, model, timeoutMs, apiKey, cycle }) {
  const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-soak-'));
  const check = buildShortPrompt();
  const targetFile = path.join(sandboxDir, 'result.txt');
  const readCmd = process.platform === 'win32' ? 'type result.txt' : 'cat result.txt';

  let extFile = null;
  let extToken = null;
  let taskPrompt;
  let claudePermMode = mode;

  if (layer === 'claude' && mode === 'auto-ext-read') {
    claudePermMode = 'auto';
    extToken = `GC_TOKEN_${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    extFile = path.join(os.tmpdir(), `gc-soak-ext-${crypto.randomBytes(3).toString('hex')}.txt`);
    const filler = 'Synthetic handoff note for external-path read permission probe. '.repeat(28);
    const body = `${filler}\n${extToken}\n${filler}`.slice(0, 2048);
    fs.writeFileSync(extFile, body, 'utf8');
    taskPrompt = `Read the file ${extFile} and reply with only the exact GC_TOKEN_... value inside it.`;
  } else {
    taskPrompt = (mode === 'auto' || mode === 'approve-for-me')
      ? `Compute ${check.prompt.match(/number (\d+ multiplied by \d+)/)?.[1] || '12 multiplied by 11'}, write only "OK <number>" into result.txt in the current directory, then run \`${readCmd}\` to verify it and reply with the exact contents.`
      : `Compute ${check.prompt.match(/number (\d+ multiplied by \d+)/)?.[1] || '12 multiplied by 11'} and write only "OK <number>" into result.txt in the current directory. Reply with only the written value.`;
  }

  let command;
  let args;
  if (layer === 'claude') {
    command = 'claude';
    args = ['-p', '--model', model, '--permission-mode', claudePermMode, '--output-format', 'stream-json', '--verbose', taskPrompt];
  } else {
    command = 'codex';
    const modeArgs = mode === 'approve-for-me' ? ['--approve-for-me'] : ['-s', 'workspace-write'];
    args = ['exec', '-m', model, '-C', sandboxDir, ...modeArgs, '--skip-git-repo-check', '--json', taskPrompt];
  }

  try {
    const res = await runCommandWithTimeout(command, args, sandboxDir, timeoutMs, apiKey);
    let fileContent = '';
    if (fs.existsSync(targetFile)) {
      fileContent = fs.readFileSync(targetFile, 'utf8').trim();
    }

    if (layer === 'claude') {
      const parsed = parseClaudeStreamJson(res.stdout, res.stderr);
      const isExt = mode === 'auto-ext-read';
      const answerValid = res.ok && (isExt
        ? (parsed.finalText.includes(extToken) || res.stdout.includes(extToken))
        : (check.validate(fileContent) || check.validate(parsed.finalText) || check.validate(res.stdout)));
      const ok = res.ok && answerValid;
      const status = ok ? 'OK' : (!res.ok ? res.status : (parsed.permissionDenials > 0 ? 'PERMISSION_DENIED' : 'BAD_OUTPUT'));
      const retrySummary = parsed.retryNotes.length > 0 ? `retries=[${parsed.retryNotes.join('; ')}]` : '';
      const denialSummary = parsed.permissionDenials > 0 ? `denials=[${parsed.denialTools.join(',')}]` : '';
      const expectedHint = isExt ? `Expected ${extToken}` : `Expected ${check.expected}, file="${fileContent.slice(0, 60)}"`;
      const errDetail = [res.error || parsed.lastError, denialSummary, retrySummary, ok ? '' : expectedHint]
        .filter(Boolean)
        .join(' | ');
      return {
        ts: new Date().toISOString(),
        cycle,
        layer,
        mode,
        model,
        status,
        elapsedSec: res.elapsedSec,
        apiDurationSec: parsed.apiDurationSec,
        permissionDenials: parsed.permissionDenials,
        retries: parsed.retries,
        retryNotes: parsed.retryNotes,
        ok,
        thinkingPresent: parsed.thinkingPresent,
        answerValid,
        error: ok ? null : errDetail.slice(0, 220)
      };
    }

    const parsed = parseCodexJsonl(res.stdout, res.stderr);
    const answerValid = res.ok && (check.validate(fileContent) || check.validate(parsed.assistantText));
    const ok = res.ok && answerValid;
    const primaryDiags = parsed.diagnostics.filter(d => !/Model metadata for .* not found/i.test(d));
    const orderedDiags = primaryDiags.length > 0 ? primaryDiags : parsed.diagnostics;
    const diagText = orderedDiags.slice(0, 2).join('; ');
    const errDetail = [res.error, diagText, ok ? '' : `Expected ${check.expected}, file="${fileContent.slice(0, 60)}"`]
      .filter(Boolean)
      .join(' | ');
    return {
      ts: new Date().toISOString(),
      cycle,
      layer,
      mode,
      model,
      status: ok ? 'OK' : (res.ok ? 'BAD_OUTPUT' : res.status),
      elapsedSec: res.elapsedSec,
      retries: parsed.retries,
      ok,
      thinkingPresent: parsed.reasoningTokens > 0,
      answerValid,
      diagnostics: parsed.diagnostics,
      error: ok ? null : errDetail.slice(0, 220)
    };
  } finally {
    try { fs.rmSync(sandboxDir, { recursive: true, force: true }); } catch {}
    if (extFile) {
      try { fs.rmSync(extFile, { force: true }); } catch {}
    }
  }
}

function sleepAbortable(ms, shouldStop) {
  return new Promise((resolve) => {
    const step = 1000;
    let remaining = ms;
    const tick = () => {
      if (shouldStop() || remaining <= 0) return resolve();
      const wait = Math.min(step, remaining);
      remaining -= wait;
      setTimeout(tick, wait);
    };
    tick();
  });
}

/**
 * Runs the autonomous soak loop across API, Claude Code, and Codex modes.
 */
export async function runSoak(options = {}) {
  const apiKey = options.key || detectExistingKey();
  if (!apiKey) {
    console.error(`${colors.red}Error: No GhostCLI API Key detected. Pass --key or run 'gc-helper setup'.${colors.reset}`);
    return { ok: false, error: 'Missing API key' };
  }

  const endpoint = options.urlExplicit
    ? options.url
    : (options.url && options.url !== 'https://ghostcli.cloud'
        ? options.url
        : detectConfiguredEndpoint(null, 'https://ghostcli.cloud'));
  const urls = normalizeUrls(endpoint);
  const cleanBase = urls.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
  const messagesUrl = `${cleanBase}/v1/messages`;
  const ipMode = normalizeIpMode(options.ipMode);
  const ipFamily = ipFamilyFromMode(ipMode);

  const durationMs = options.once ? 0 : parseDurationMs(options.duration, 12 * 60 * 60 * 1000);
  const intervalMs = parseDurationMs(options.interval, 30 * 60 * 1000);
  const timeoutMs = parseDurationMs(options.timeout, 120 * 1000);

  const skipApi = Boolean(options.skipApi);
  const skipClaude = Boolean(options.skipClaude);
  const skipCodex = Boolean(options.skipCodex);

  const explicitModels = Array.isArray(options.models) && options.models.length > 0
    ? options.models
    : null;

  const outDir = options.out ? path.resolve(options.out) : defaultSoakDir();
  fs.mkdirSync(outDir, { recursive: true });
  const jsonlPath = path.join(outDir, 'results.jsonl');
  const summaryPath = path.join(outDir, 'summary.md');

  const meta = {
    startedAt: new Date().toISOString(),
    endpoint: cleanBase,
    durationLabel: options.once ? 'once' : formatDurationShort(durationMs),
    intervalLabel: formatDurationShort(intervalMs),
    timeoutLabel: formatDurationShort(timeoutMs),
    completedCycles: 0
  };

  console.log(`\n${colors.bold}${colors.cyan}=== GhostCLI Autonomous Soak Probe ===${colors.reset}`);
  console.log(`  Endpoint:  ${colors.yellow}${cleanBase}${colors.reset}`);
  console.log(`  IP Mode:   ${colors.cyan}${formatIpLabel(ipMode)}${colors.reset}`);
  console.log(`  API Key:   ${colors.green}${apiKey.slice(0, 8)}...${apiKey.slice(-4)}${colors.reset}`);
  console.log(`  Schedule:  ${meta.durationLabel} (every ${meta.intervalLabel}, timeout ${meta.timeoutLabel})`);
  console.log(`  Models:    ${explicitModels ? explicitModels.join(', ') : 'auto-discover healthy models each cycle'}`);
  console.log(`  Logs:      ${colors.dim}${outDir}${colors.reset}\n`);

  const records = [];
  let stopRequested = false;
  const onStop = () => {
    if (!stopRequested) {
      stopRequested = true;
      console.log(`\n${colors.yellow}Signal received. Finishing current step and flushing summary.md...${colors.reset}`);
    }
  };
  process.on('SIGINT', onStop);
  process.on('SIGTERM', onStop);

  const startEpoch = Date.now();
  const deadlineEpoch = durationMs > 0 ? startEpoch + durationMs : null;
  const pastDeadline = () => deadlineEpoch !== null && Date.now() >= deadlineEpoch;
  const effectiveTimeoutMs = () => {
    if (deadlineEpoch === null) return timeoutMs;
    const remaining = deadlineEpoch - Date.now();
    return Math.max(1000, Math.min(timeoutMs, remaining));
  };
  let cycle = 0;

  try {
    do {
      if (pastDeadline()) break;
      cycle++;
      const cycleStart = Date.now();
      console.log(`${colors.bold}${colors.magenta}--- Cycle ${cycle} (${new Date().toISOString()}) ---${colors.reset}`);

      let candidateModels = explicitModels ? [...explicitModels] : [];
      if (!explicitModels) {
        const cat = await fetchCatalogModels(urls, apiKey, ipFamily, Math.min(effectiveTimeoutMs(), 15000));
        if (cat.ok && cat.models.length > 0) {
          candidateModels = cat.models;
        } else {
          console.log(`  ${colors.red}Catalog fetch failed: ${cat.error}${colors.reset}`);
        }
      }

      const healthyModels = new Set();

      if (!skipApi) {
        for (const model of candidateModels) {
          if (stopRequested || pastDeadline()) break;

          const shortQ = buildShortPrompt();
          const sRes = await probeApiCall(messagesUrl, apiKey, ipFamily, model, shortQ.prompt, 128, effectiveTimeoutMs());
          const sValid = sRes.ok && shortQ.validate(sRes.text);
          const sRec = {
            ts: new Date().toISOString(),
            cycle,
            layer: 'api',
            mode: 'short',
            model,
            status: sRes.ok ? (sValid ? 'OK' : 'BAD_OUTPUT') : sRes.status,
            elapsedSec: sRes.elapsedSec,
            ok: sRes.ok && sValid,
            thinkingPresent: sRes.thinkingPresent,
            answerValid: sValid,
            error: sRes.ok ? (sValid ? null : `Expected ${shortQ.expected}, got "${sRes.text.slice(0, 60)}"`) : sRes.error
          };
          records.push(sRec);
          appendJsonl(jsonlPath, sRec);
          writeSummary(summaryPath, records, meta);
          console.log(`  [api:short] ${model.padEnd(28)} ${sRec.ok ? colors.green + 'OK' : colors.red + sRec.status}${colors.reset} (${fmtSec(sRec.elapsedSec)})`);

          if (sRec.ok) healthyModels.add(model);

          if (!sRec.ok || stopRequested || pastDeadline()) continue;

          const deepQ = buildReasoningPrompt();
          const dRes = await probeApiCall(
            messagesUrl,
            apiKey,
            ipFamily,
            model,
            deepQ.prompt,
            1500,
            effectiveTimeoutMs(),
            { thinking: { type: 'enabled', budget_tokens: 1024 } }
          );
          const dValid = dRes.ok && deepQ.validate(dRes.text);
          const dRec = {
            ts: new Date().toISOString(),
            cycle,
            layer: 'api',
            mode: 'deep',
            model,
            status: dRes.ok ? 'OK' : dRes.status,
            elapsedSec: dRes.elapsedSec,
            ok: dRes.ok,
            thinkingPresent: dRes.thinkingPresent,
            answerValid: dValid,
            error: dRes.error
          };
          records.push(dRec);
          appendJsonl(jsonlPath, dRec);
          writeSummary(summaryPath, records, meta);
          console.log(
            `  [api:deep]  ${model.padEnd(28)} ${dRec.ok ? colors.green + 'OK' : colors.red + dRec.status}${colors.reset} ` +
            `(${fmtSec(dRec.elapsedSec)}, think=${dRec.thinkingPresent}, logic=${dRec.answerValid})`
          );
        }
      } else if (explicitModels) {
        explicitModels.forEach(m => healthyModels.add(m));
      }

      const cliModels = explicitModels ? explicitModels : [...healthyModels];

      if (!skipClaude) {
        for (const model of cliModels) {
          for (const mode of ['acceptEdits', 'auto', 'auto-ext-read']) {
            if (stopRequested || pastDeadline()) break;
            const rec = await runCliModeProbe({ layer: 'claude', mode, model, timeoutMs: effectiveTimeoutMs(), apiKey, cycle });
            records.push(rec);
            appendJsonl(jsonlPath, rec);
            writeSummary(summaryPath, records, meta);
            console.log(
              `  [claude:${mode.padEnd(13)}] ${model.padEnd(20)} ${rec.ok ? colors.green + 'OK' : colors.red + rec.status}${colors.reset} ` +
              `(${fmtSec(rec.elapsedSec)}, denials=${rec.permissionDenials || 0}, retries=${rec.retries || 0}, think=${rec.thinkingPresent})`
            );
          }
        }
      }

      if (!skipCodex) {
        for (const model of cliModels) {
          for (const mode of ['workspace-write', 'approve-for-me']) {
            if (stopRequested || pastDeadline()) break;
            const rec = await runCliModeProbe({ layer: 'codex', mode, model, timeoutMs: effectiveTimeoutMs(), apiKey, cycle });
            records.push(rec);
            appendJsonl(jsonlPath, rec);
            writeSummary(summaryPath, records, meta);
            console.log(
              `  [codex:${mode.padEnd(15)}] ${model.padEnd(18)} ${rec.ok ? colors.green + 'OK' : colors.red + rec.status}${colors.reset} ` +
              `(${fmtSec(rec.elapsedSec)}${rec.diagnostics?.length ? `, diag="${rec.diagnostics[0].slice(0, 60)}"` : ''})`
            );
          }
        }
      }

      meta.completedCycles = cycle;
      writeSummary(summaryPath, records, meta);
      console.log(`  ${colors.dim}Summary updated: ${summaryPath}${colors.reset}\n`);

      if (options.once || stopRequested || pastDeadline()) break;

      const elapsedTotal = Date.now() - startEpoch;
      if (elapsedTotal >= durationMs) break;

      const cycleElapsed = Date.now() - cycleStart;
      const waitMs = Math.max(0, Math.min(intervalMs - cycleElapsed, durationMs - elapsedTotal));
      if (waitMs > 0) {
        console.log(`${colors.dim}Next cycle in ${formatDurationShort(waitMs)}...${colors.reset}\n`);
        await sleepAbortable(waitMs, () => stopRequested || pastDeadline());
      }
    } while (!stopRequested && !pastDeadline());
  } finally {
    process.off('SIGINT', onStop);
    process.off('SIGTERM', onStop);
    writeSummary(summaryPath, records, meta);
  }

  console.log(`${colors.green}${colors.bold}✔ Soak run complete.${colors.reset} Cycles: ${meta.completedCycles}, Checks: ${records.length}`);
  console.log(`  JSONL:   ${jsonlPath}`);
  console.log(`  Summary: ${summaryPath}\n`);

  return { ok: true, outDir, jsonlPath, summaryPath, completedCycles: meta.completedCycles, records };
}
