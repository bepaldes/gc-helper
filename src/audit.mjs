/**
 * GC-Helper — Audit & Network Verification Engine
 * Validates GhostCLI API Keys, normalizes endpoint URLs, measures latency,
 * and parses remote model catalogs.
 */

import { ipFetch, ipFamilyFromMode, normalizeIpMode } from './net.mjs';

export const MAX_CONTEXT_WINDOW = 256000;
export const MAX_CONTEXT_WINDOW_1M = 1000000;
export const CLAUDE_MAX_CONTEXT_WINDOW = 256000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 128000;

export function parseMaxContext(value, fallback = MAX_CONTEXT_WINDOW) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value >= MAX_CONTEXT_WINDOW_1M ? MAX_CONTEXT_WINDOW_1M : MAX_CONTEXT_WINDOW;
  }
  const normalized = String(value).trim().toLowerCase();
  if (normalized === '1m' || normalized === '1000k' || normalized === '1000' || normalized === '1000000' || normalized === '1048576') {
    return MAX_CONTEXT_WINDOW_1M;
  }
  if (normalized === '256k' || normalized === '256' || normalized === '256000' || normalized === '262144') {
    return MAX_CONTEXT_WINDOW;
  }
  const num = Number(normalized);
  if (Number.isFinite(num) && num > 0) {
    return num >= 500000 ? MAX_CONTEXT_WINDOW_1M : MAX_CONTEXT_WINDOW;
  }
  return fallback;
}

export function isClaudeModel(modelId = '') {
  return /^claude-/i.test(String(modelId || '').trim());
}

export function isCappedContextModel(modelId = '') {
  const id = String(modelId || '').trim().replace(/\[1m\]$/i, '');
  return /^claude-/i.test(id) || /^gpt-6(\.3)?-astra$/i.test(id);
}

export function clampContextWindow(value, fallback = MAX_CONTEXT_WINDOW, maxContext = MAX_CONTEXT_WINDOW) {
  const cap = parseMaxContext(maxContext, MAX_CONTEXT_WINDOW);
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return Math.min(fallback, cap);
  return Math.min(num, cap);
}

export function resolveModelContextWindow(modelId, value, fallback = null, maxContext = MAX_CONTEXT_WINDOW) {
  const cap = parseMaxContext(maxContext, MAX_CONTEXT_WINDOW);
  if (cap >= MAX_CONTEXT_WINDOW_1M) {
    const defaultFallback = fallback ?? MAX_CONTEXT_WINDOW_1M;
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) {
      return Math.min(defaultFallback, MAX_CONTEXT_WINDOW_1M);
    }
    return Math.min(num, MAX_CONTEXT_WINDOW_1M);
  }
  const capped = isCappedContextModel(modelId);
  const defaultFallback = fallback ?? (capped ? CLAUDE_MAX_CONTEXT_WINDOW : MAX_CONTEXT_WINDOW_1M);
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) {
    return capped ? Math.min(defaultFallback, CLAUDE_MAX_CONTEXT_WINDOW) : defaultFallback;
  }
  return capped ? Math.min(num, CLAUDE_MAX_CONTEXT_WINDOW) : num;
}

export function formatContextLabel(tokens) {
  const num = Number(tokens) || MAX_CONTEXT_WINDOW;
  if (num >= 1000000) return `${Math.round(num / 1000000)}M`;
  if (num === 262144) return '256K';
  return `${Math.round(num / 1000)}K`;
}

export function normalizeUrls(rawUrl = 'https://ghostcli.cloud') {
  let trimmed = (rawUrl || 'https://ghostcli.cloud').trim().replace(/\/+$/, '');
  if (!trimmed.startsWith('http://') && !trimmed.startsWith('https://')) {
    trimmed = 'https://' + trimmed;
  }

  // Base domain / root URL
  let baseUrl = trimmed;
  if (baseUrl.endsWith('/v1')) {
    baseUrl = baseUrl.slice(0, -3);
  }

  return {
    raw: rawUrl,
    baseUrl: baseUrl,
    claudeUrl: baseUrl,              // Claude Code expects base URL without /v1
    openaiUrl: `${baseUrl}/v1`,       // Codex, OpenCode, OMP expect /v1
    modelsUrl: `${baseUrl}/v1/models` // Discovery catalog endpoint
  };
}

export function isOfflineModel(modelId = '', offlineFilter = null) {
  const normalized = String(modelId).trim().toLowerCase();
  if (Array.isArray(offlineFilter) || offlineFilter instanceof Set) {
    const set = offlineFilter instanceof Set ? offlineFilter : new Set(offlineFilter.map(s => String(s).toLowerCase()));
    return set.has(normalized);
  }
  if (typeof offlineFilter === 'function') {
    return Boolean(offlineFilter(modelId));
  }
  return false;
}

export function extractModelSpecs(data = {}, offlineFilter = null, maxContext = MAX_CONTEXT_WINDOW) {
  const cap = parseMaxContext(maxContext, MAX_CONTEXT_WINDOW);
  const combined = [
    ...(Array.isArray(data.data) ? data.data : []),
    ...(Array.isArray(data.models) ? data.models : [])
  ];

  const byId = new Map();
  for (const m of combined) {
    if (!m || typeof m !== 'object') continue;
    const rawId = m.id || m.slug || m.model || m.name;
    if (!rawId || typeof rawId !== 'string') continue;
    const is1mVariant = /\[1m\]$/i.test(rawId);
    const id = rawId.replace(/\[1m\]$/i, '');
    if (isOfflineModel(id, offlineFilter)) continue;

    const rawContext = Math.max(
      Number(m.context_window) || 0,
      Number(m.max_context_window) || 0,
      Number(m.max_input_tokens) || 0,
      Number(m.context_window_tokens) || 0,
      Number(m.model_messages?.context_window) || 0,
      Number(m.model_messages?.max_context_window) || 0
    );
    const isEnterprise1m = is1mVariant && /enterprise/i.test(m.description || '');
    const candidateContext = resolveModelContextWindow(id, isEnterprise1m ? 0 : rawContext, null, cap);
    const explicitOutput = Math.max(
      Number(m.max_output_tokens) || 0,
      Number(m.max_tokens) || 0
    );
    const displayName = (m.display_name || m.displayName || id).replace(/\s*\(1M\)$/i, '');

    const existing = byId.get(id);
    if (!existing) {
      byId.set(id, {
        id,
        displayName,
        contextWindow: candidateContext,
        maxOutputTokens: explicitOutput > 0 ? Math.min(explicitOutput, candidateContext) : DEFAULT_MAX_OUTPUT_TOKENS,
        _hasExplicitOutput: explicitOutput > 0,
        _fromBase: !is1mVariant
      });
    } else {
      if (!is1mVariant && existing._fromBase === false) {
        existing.contextWindow = candidateContext;
        existing.displayName = displayName;
        existing._fromBase = true;
      } else if (!isEnterprise1m) {
        existing.contextWindow = isClaudeModel(id)
          ? Math.min(existing.contextWindow, candidateContext)
          : Math.max(existing.contextWindow, candidateContext);
      }
      if (explicitOutput > 0) {
        const clampedOut = Math.min(explicitOutput, existing.contextWindow);
        existing.maxOutputTokens = existing._hasExplicitOutput
          ? Math.max(existing.maxOutputTokens, clampedOut)
          : clampedOut;
        existing._hasExplicitOutput = true;
      }
    }
  }

  return Array.from(byId.values()).map(({ _hasExplicitOutput, _fromBase, ...spec }) => spec);
}

export async function probeEndpoint(rawUrl, apiKey, timeoutMs = 10000, options = {}) {
  const ipMode = normalizeIpMode(options.ipMode);
  const ipFamily = options.ipFamily ?? ipFamilyFromMode(ipMode);

  if (!apiKey || typeof apiKey !== 'string' || apiKey.trim() === '') {
    return {
      ok: false,
      status: 0,
      latencyMs: 0,
      ipMode,
      ipFamily,
      models: [],
      error: 'API key is empty. Please provide a valid GhostCLI key (e.g. gcli_...).'
    };
  }

  const cleanKey = apiKey.trim();
  const urls = normalizeUrls(rawUrl);
  const start = performance.now();

  try {
    const res = await ipFetch(urls.modelsUrl, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${cleanKey}`,
        'x-api-key': cleanKey,
        'Accept': 'application/json',
        'User-Agent': 'gc-helper/1.0.0'
      },
      ipFamily,
      signal: AbortSignal.timeout(timeoutMs)
    });

    const latencyMs = Math.round(performance.now() - start);
    const remoteAddress = res.remoteAddress || null;
    const remoteFamily = res.remoteFamily || null;

    if (res.ok) {
      let data = {};
      try {
        data = await res.json();
      } catch {
        data = {};
      }

      const modelSpecs = extractModelSpecs(data);
      const modelIds = modelSpecs.map(s => s.id);

      return {
        ok: true,
        status: res.status,
        latencyMs,
        ipMode,
        ipFamily,
        remoteAddress,
        remoteFamily,
        urls,
        models: modelIds,
        modelSpecs,
        totalModels: modelIds.length,
        message: 'Endpoint reachable and authenticated.'
      };
    }

    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        status: res.status,
        latencyMs,
        ipMode,
        ipFamily,
        remoteAddress,
        remoteFamily,
        urls,
        models: [],
        error: `Authentication failed (HTTP ${res.status}): Invalid or expired API key. Verify your token at https://ghostcli.cloud/dashboard`
      };
    }

    if (res.status === 404) {
      return {
        ok: false,
        status: 404,
        latencyMs,
        ipMode,
        ipFamily,
        remoteAddress,
        remoteFamily,
        urls,
        models: [],
        error: `Endpoint not found (HTTP 404): "${urls.modelsUrl}" does not exist. Check your Base URL.`
      };
    }

    return {
      ok: false,
      status: res.status,
      latencyMs,
      ipMode,
      ipFamily,
      remoteAddress,
      remoteFamily,
      urls,
      models: [],
      error: `Server returned unexpected HTTP ${res.status} (${res.statusText || 'Error'}).`
    };
  } catch (err) {
    const latencyMs = Math.round(performance.now() - start);
    let errMsg = err.message || 'Unknown network error';
    if (err.name === 'TimeoutError') {
      errMsg = `Request timed out after ${timeoutMs}ms. Check your network or firewall.`;
    }

    return {
      ok: false,
      status: 0,
      latencyMs,
      ipMode,
      ipFamily,
      urls,
      models: [],
      error: `Connection failed: ${errMsg}`
    };
  }
}
