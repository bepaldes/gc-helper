/**
 * GC-Helper — Model Synchronization & Health Check Engine
 * Discovers live models from GhostCLI /v1/models, probes model health,
 * enforces per-model context windows (256K cap for Claude, API limits for other models),
 * and synchronizes catalogs across AI coding harnesses and Heimdall.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { ipFetch, ipFamilyFromMode, normalizeIpMode, resolveIpTargets, formatIpLabel } from './net.mjs';
import { normalizeUrls, DEFAULT_MAX_OUTPUT_TOKENS, MAX_CONTEXT_WINDOW, isClaudeModel, parseMaxContext, resolveModelContextWindow, formatContextLabel } from './audit.mjs';
import { detectExistingKey, detectHarnesses, detectHeimdall, detectConfiguredEndpoint } from './detect.mjs';
import { configureCodex } from './configurators/codex.mjs';
import { configureHermes } from './configurators/hermes.mjs';
import { configureOpenCode } from './configurators/opencode.mjs';
import { configureOpenDesign } from './configurators/opendesign.mjs';
import { configureClaude } from './configurators/claude.mjs';
import { configureClaudeDesktop } from './configurators/desktop.mjs';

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

export function getDefaultModelsCachePath() {
  return path.join(os.homedir(), '.gc-helper', 'models.json');
}

export function readModelsCache(cachePath = getDefaultModelsCachePath()) {
  try {
    if (!fs.existsSync(cachePath)) return null;
    return JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  } catch {
    return null;
  }
}

export function writeModelsCache(cachePath = getDefaultModelsCachePath(), data = {}) {
  try {
    const dir = path.dirname(cachePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(cachePath, JSON.stringify(data, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

async function probeModelHealth(messagesUrl, cleanKey, modelId, timeoutMs = 20000, ipFamily = null) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await ipFetch(messagesUrl, {
        method: 'POST',
        headers: {
          'x-api-key': cleanKey,
          'Authorization': `Bearer ${cleanKey}`,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model: modelId,
          max_tokens: 5,
          messages: [{ role: 'user', content: 'hi' }]
        }),
        ipFamily,
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (res.ok) return 'alive';
      const isTransient = res.status === 408 || res.status === 429 || res.status >= 500;
      if (!isTransient) return 'dead';
      if (attempt === 1) return 'slow';
      await new Promise(resolve => setTimeout(resolve, 400));
    } catch {
      if (attempt === 1) return 'slow';
    }
  }
  return 'slow';
}

/**
 * Checks live health of discovered models by sending a minimal test probe
 * to /v1/messages with a 20s timeout and 1 retry on transient errors.
 * Definitive 4xx (except 408/429) are filtered out as 'dead';
 * transient 5xx/429/408 and timed-out models are preserved as 'slow'.
 */
export async function checkModelsHealth(baseUrl, apiKey, modelsList, timeoutMs = 20000, options = {}) {
  if (!Array.isArray(modelsList) || modelsList.length === 0) {
    return { liveModels: [], deadModels: [], slowModels: [], testedCount: 0 };
  }

  if (!apiKey || typeof apiKey !== 'string' || apiKey.trim() === '') {
    return { liveModels: modelsList, deadModels: [], slowModels: [], testedCount: 0 };
  }

  const cleanBase = (baseUrl || 'https://ghostcli.cloud').trim().replace(/\/+$/, '').replace(/\/v1$/, '');
  const messagesUrl = `${cleanBase}/v1/messages`;
  const cleanKey = apiKey.trim();
  const ipFamily = options.ipFamily ?? ipFamilyFromMode(options.ipMode);

  const tested = await Promise.all(modelsList.map(async m => {
    const modelId = typeof m === 'string' ? m : (m.id || m.slug || m.name);
    const status = await probeModelHealth(messagesUrl, cleanKey, modelId, timeoutMs, ipFamily);
    return { raw: m, modelId, status };
  }));

  return {
    liveModels: tested.filter(t => t.status !== 'dead').map(t => t.raw),
    deadModels: tested.filter(t => t.status === 'dead').map(t => t.modelId),
    slowModels: tested.filter(t => t.status === 'slow').map(t => t.modelId),
    testedCount: tested.length
  };
}

/**
 * Normalizes raw remote model objects into uniform per-model specifications
 * (256K cap on Claude models, API-reported context limits on other models).
 */
export function resolveModelSpecs(modelsList = [], maxContext = MAX_CONTEXT_WINDOW) {
  const cap = parseMaxContext(maxContext, MAX_CONTEXT_WINDOW);
  if (!Array.isArray(modelsList)) return [];

  const byId = new Map();

  for (const m of modelsList) {
    if (!m || typeof m !== 'object') continue;
    const rawId = m.id || m.slug || m.model || m.name;
    if (!rawId || typeof rawId !== 'string') continue;
    const is1mVariant = /\[1m\]$/i.test(rawId);
    const id = rawId.replace(/\[1m\]$/i, '');

    const rawContext = Math.max(
      Number(m.context_window) || 0,
      Number(m.max_context_window) || 0,
      Number(m.max_input_tokens) || 0,
      Number(m.context_window_tokens) || 0,
      Number(m.model_messages?.context_window) || 0,
      Number(m.model_messages?.max_context_window) || 0
    );
    const rawDesc = m.description || '';
    const isEnterprise1mDesc = /1m\s+de\s+contexto|enterprise/i.test(rawDesc);
    const isEnterprise1m = is1mVariant && isEnterprise1mDesc;
    const candidateContext = resolveModelContextWindow(id, isEnterprise1m ? 0 : rawContext, null, cap);

    const explicitOutput = Math.max(
      Number(m.max_output_tokens) || 0,
      Number(m.max_tokens) || 0
    );

    const rawDisplayName = m.display_name || m.displayName || id;
    const displayName = rawDisplayName.replace(/\s*\(1M\)$/i, '');
    const description = isEnterprise1m ? '' : rawDesc;

    const existing = byId.get(id);
    if (!existing) {
      byId.set(id, {
        id,
        displayName,
        context: formatContextLabel(candidateContext),
        contextWindow: candidateContext,
        context_window_tokens: candidateContext,
        maxOutputTokens: explicitOutput > 0 ? Math.min(explicitOutput, candidateContext) : DEFAULT_MAX_OUTPUT_TOKENS,
        description,
        _hasExplicitOutput: explicitOutput > 0,
        _fromBase: !is1mVariant
      });
    } else {
      if (!is1mVariant && existing._fromBase === false) {
        existing.contextWindow = candidateContext;
        existing.context_window_tokens = candidateContext;
        existing.context = formatContextLabel(candidateContext);
        existing.displayName = displayName;
        existing._fromBase = true;
      } else if (!isEnterprise1m) {
        existing.contextWindow = isClaudeModel(id)
          ? Math.min(existing.contextWindow, candidateContext)
          : Math.max(existing.contextWindow, candidateContext);
        existing.context_window_tokens = existing.contextWindow;
        existing.context = formatContextLabel(existing.contextWindow);
      }
      if (explicitOutput > 0) {
        const clampedOut = Math.min(explicitOutput, existing.contextWindow);
        existing.maxOutputTokens = existing._hasExplicitOutput
          ? Math.max(existing.maxOutputTokens, clampedOut)
          : clampedOut;
        existing._hasExplicitOutput = true;
      }
      if (description && (!existing.description || (!is1mVariant && existing.description.includes('GhostCLI API')))) {
        existing.description = description;
      }
    }
  }

  return Array.from(byId.values()).map(({ _hasExplicitOutput, _fromBase, ...spec }) => spec);
}

/**
 * Synchronizes models catalog to Heimdall agent config/models.json if present.
 */
export function syncModelsToHeimdall(modelSpecs, dryRun = false, customHeimdallDir = null, maxContext = MAX_CONTEXT_WINDOW) {
  const cap = parseMaxContext(maxContext, MAX_CONTEXT_WINDOW);
  const heimdall = customHeimdallDir
    ? { installed: true, dir: customHeimdallDir, modelsPath: path.join(customHeimdallDir, 'config', 'models.json') }
    : detectHeimdall();

  if (!heimdall.installed || !heimdall.modelsPath || !fs.existsSync(heimdall.modelsPath)) {
    return { synced: false, reason: 'Heimdall not detected' };
  }

  try {
    let currentModels = {};
    if (fs.existsSync(heimdall.modelsPath)) {
      currentModels = JSON.parse(fs.readFileSync(heimdall.modelsPath, 'utf8'));
    }

    const mapped = modelSpecs.map(m => {
      const ctx = resolveModelContextWindow(m.id, m.contextWindow || m.context_window_tokens, null, cap);
      return {
        id: m.id,
        displayName: m.displayName || m.id,
        context: formatContextLabel(ctx),
        context_window_tokens: ctx,
        description: m.description || ''
      };
    });

    currentModels.custom_proxies = mapped;
    currentModels.ghostcli = mapped;

    if (!dryRun) {
      fs.writeFileSync(heimdall.modelsPath, JSON.stringify(currentModels, null, 2), 'utf8');
    }

    return {
      synced: true,
      path: heimdall.modelsPath,
      totalModels: mapped.length
    };
  } catch (err) {
    return { synced: false, error: err.message };
  }
}

/**
 * Synchronizes models across detected AI coding harnesses.
 */
export function syncModelsToHarnesses(modelSpecs, harnesses, urls, apiKey, dryRun = false, maxContext = MAX_CONTEXT_WINDOW) {
  const cap = parseMaxContext(maxContext, MAX_CONTEXT_WINDOW);
  const results = [];
  const targets = [
    {
      id: 'codex',
      tool: 'OpenAI Codex CLI',
      run: (h) => {
        const res = configureCodex(h.configPath, urls, apiKey, dryRun, null, modelSpecs, cap);
        return res.catalog || res.path;
      }
    },
    {
      id: 'hermes',
      tool: 'Hermes Agent',
      run: (h) => configureHermes(h.configPath, urls, apiKey, dryRun, modelSpecs, cap).path
    },
    {
      id: 'opencode',
      tool: 'OpenCode',
      run: (h) => configureOpenCode(h.configPath, urls, apiKey, dryRun, modelSpecs, cap).path
    },
    {
      id: 'opendesign',
      tool: 'Open Design',
      run: (h) => configureOpenDesign(h.configPath, urls, apiKey, dryRun, {}, modelSpecs).path
    },
    {
      id: 'claude',
      tool: 'Claude Code',
      run: (h) => configureClaude(h.configPath, urls, apiKey, dryRun, modelSpecs, cap).path
    },
    {
      id: 'desktop',
      tool: 'Claude Desktop',
      run: (h) => configureClaudeDesktop(h.configPath, urls, apiKey, dryRun, null, modelSpecs, cap).path
    }
  ];

  for (const target of targets) {
    const h = harnesses?.[target.id];
    if (!h || !h.installed || !h.configPath) continue;
    try {
      const outPath = target.run(h);
      results.push({ tool: target.tool, ok: true, path: outPath });
    } catch (err) {
      results.push({ tool: target.tool, ok: false, error: err.message });
    }
  }

  return results;
}

/**
 * Main Live Model Synchronization Runner
 */
export async function runSyncModels(options = {}) {
  console.log(`${colors.bold}${colors.cyan}=== GhostCLI Live Model Synchronization ===${colors.reset}\n`);

  const detectedKey = options.key || detectExistingKey();
  if (!detectedKey) {
    console.error(`${colors.red}Error: No GhostCLI API Key found on system. Run 'gc-helper setup' or provide --key <gcli_...>.${colors.reset}\n`);
    return { ok: false, error: 'No API key' };
  }

  const harnesses = detectHarnesses();
  const detectedUrl = options.urlExplicit
    ? options.url
    : (options.url && options.url !== 'https://ghostcli.cloud'
        ? options.url
        : detectConfiguredEndpoint(harnesses, 'https://ghostcli.cloud'));
  const urls = normalizeUrls(detectedUrl);
  const ipMode = normalizeIpMode(options.ipMode);
  const ipTargets = resolveIpTargets(ipMode);
  const primaryFamily = ipFamilyFromMode(ipTargets[0]);

  console.log(`IP Mode: ${colors.cyan}${formatIpLabel(ipMode)}${colors.reset}`);
  console.log(`Probing GhostCLI Models API: ${colors.yellow}${urls.modelsUrl}${colors.reset}...`);

  let rawModelsList = [];
  try {
    const res = await ipFetch(urls.modelsUrl, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${detectedKey.trim()}`,
        'x-api-key': detectedKey.trim(),
        'Accept': 'application/json',
        'User-Agent': 'gc-helper/1.0.0'
      },
      ipFamily: primaryFamily,
      signal: AbortSignal.timeout(options.timeoutMs || 10000)
    });

    if (!res.ok) {
      console.log(`${colors.yellow}Notice: Endpoint returned HTTP ${res.status}. Checking local cached catalog...${colors.reset}\n`);
      const cached = readModelsCache();
      if (cached && Array.isArray(cached.models) && cached.models.length > 0) {
        console.log(`${colors.green}Using local cached models from ~/.gc-helper/models.json (${cached.models.length} models).${colors.reset}\n`);
        rawModelsList = cached.models;
      } else {
        console.error(`${colors.red}Error: Could not retrieve models from endpoint and no local cache exists.${colors.reset}\n`);
        return { ok: false, error: `HTTP ${res.status}` };
      }
    } else {
      const data = await res.json();
      rawModelsList = [
        ...(Array.isArray(data.data) ? data.data : []),
        ...(Array.isArray(data.models) ? data.models : [])
      ];
      console.log(`${colors.green}✔ Discovered ${rawModelsList.length} candidate model entries from endpoint.${colors.reset}\n`);
    }
  } catch (err) {
    console.log(`${colors.yellow}Notice: Could not reach remote models API (${err.message}). Checking local cached catalog...${colors.reset}\n`);
    const cached = readModelsCache();
    if (cached && Array.isArray(cached.models) && cached.models.length > 0) {
      console.log(`${colors.green}Using local cached models from ~/.gc-helper/models.json (${cached.models.length} models).${colors.reset}\n`);
      rawModelsList = cached.models;
    } else {
      console.error(`${colors.red}Error: Remote probe failed and no local models cache exists.${colors.reset}\n`);
      return { ok: false, error: err.message };
    }
  }

  // Deduplicate by base model ID before probing so we don't probe both base and [1m] variants
  const dedupedRaw = [];
  const seenProbeIds = new Map();
  for (const m of rawModelsList) {
    const rawId = typeof m === 'string' ? m : (m?.id || m?.slug || m?.model || m?.name);
    if (!rawId || typeof rawId !== 'string') continue;
    const baseId = rawId.replace(/\[1m\]$/i, '');
    const is1m = /\[1m\]$/i.test(rawId);
    const existingIdx = seenProbeIds.get(baseId);
    if (existingIdx === undefined) {
      seenProbeIds.set(baseId, dedupedRaw.length);
      dedupedRaw.push({ ...((typeof m === 'object' && m) ? m : {}), id: baseId, slug: baseId, _is1m: is1m });
    } else if (!is1m && dedupedRaw[existingIdx]._is1m) {
      // Merge metadata preferring base entry while preserving explicit max_output_tokens / description
      const prev = dedupedRaw[existingIdx];
      dedupedRaw[existingIdx] = {
        ...prev,
        ...((typeof m === 'object' && m) ? m : {}),
        id: baseId,
        slug: baseId,
        max_output_tokens: Number(m?.max_output_tokens) || Number(prev.max_output_tokens) || undefined,
        max_tokens: Number(m?.max_tokens) || Number(prev.max_tokens) || undefined,
        _is1m: false
      };
    } else if (typeof m === 'object' && m) {
      const prev = dedupedRaw[existingIdx];
      if (!prev.max_output_tokens && m.max_output_tokens) prev.max_output_tokens = m.max_output_tokens;
      if (!prev.max_tokens && m.max_tokens) prev.max_tokens = m.max_tokens;
      if ((!prev.description || prev.description.includes('GhostCLI API')) && m.description && !/enterprise/i.test(m.description)) {
        prev.description = m.description;
      }
    }
  }
  const probeCandidates = dedupedRaw.map(({ _is1m, ...rest }) => rest);

  // Live health check
  let health = { liveModels: [], deadModels: [], slowModels: [], testedCount: 0 };
  if (ipTargets.length === 1) {
    console.log(`Checking live health of discovered models (${formatIpLabel(ipTargets[0])})...`);
    health = await checkModelsHealth(urls.baseUrl, detectedKey, probeCandidates, options.timeoutMs || 20000, {
      ipMode: ipTargets[0]
    });
  } else {
    const liveById = new Map();
    const deadSet = new Set();
    const slowSet = new Set();
    let totalTested = 0;

    for (const target of ipTargets) {
      console.log(`Checking live health of discovered models (${formatIpLabel(target)})...`);
      const targetHealth = await checkModelsHealth(urls.baseUrl, detectedKey, probeCandidates, options.timeoutMs || 20000, {
        ipMode: target
      });
      totalTested = Math.max(totalTested, targetHealth.testedCount);
      for (const m of targetHealth.liveModels) {
        const id = typeof m === 'string' ? m : (m.id || m.slug || m.name);
        if (id && !liveById.has(id)) liveById.set(id, m);
      }
      targetHealth.deadModels.forEach(id => deadSet.add(id));
      targetHealth.slowModels.forEach(id => slowSet.add(id));
    }

    health = {
      liveModels: Array.from(liveById.values()),
      deadModels: [...deadSet].filter(id => !liveById.has(id)),
      slowModels: [...slowSet],
      testedCount: totalTested
    };
  }

  if (health.deadModels.length > 0) {
    console.log(`${colors.yellow}⚠ Filtered out ${health.deadModels.length} unresponsive model(s): ${health.deadModels.join(', ')}${colors.reset}\n`);
  }
  if (health.slowModels && health.slowModels.length > 0) {
    console.log(`${colors.yellow}⚠ Slow / temporarily unstable model(s) preserved: ${health.slowModels.join(', ')}${colors.reset}\n`);
  }
  if (health.deadModels.length === 0 && (!health.slowModels || health.slowModels.length === 0) && health.testedCount > 0) {
    console.log(`${colors.green}✔ All ${health.liveModels.length} tested models are active and responsive!${colors.reset}\n`);
  }

  const maxContext = parseMaxContext(options.maxContext, MAX_CONTEXT_WINDOW);
  const modelSpecs = resolveModelSpecs(health.liveModels, maxContext);

  if (modelSpecs.length === 0) {
    console.log(`${colors.yellow}Warning: No active models discovered.${colors.reset}\n`);
    return { ok: false, error: 'No active models' };
  }

  // 1. Cache to ~/.gc-helper/models.json
  if (!options.dryRun) {
    const cacheSaved = writeModelsCache(getDefaultModelsCachePath(), {
      updatedAt: new Date().toISOString(),
      endpoint: urls.baseUrl,
      total: modelSpecs.length,
      models: modelSpecs
    });
    if (cacheSaved) {
      console.log(`${colors.green}✔ Synchronized models catalog to ~/.gc-helper/models.json${colors.reset}`);
    }
  } else {
    console.log(`${colors.dim}(DRY RUN) Skipped writing ~/.gc-helper/models.json${colors.reset}`);
  }

  // 2. Sync to Heimdall if present (and not opted out)
  let heimdallRes = { synced: false };
  if (options.heimdall !== false) {
    heimdallRes = syncModelsToHeimdall(modelSpecs, options.dryRun, null, maxContext);
    if (heimdallRes.synced) {
      console.log(`${colors.green}✔ Synchronized models catalog to Heimdall (${heimdallRes.path})${colors.reset}`);
    }
  }

  // 3. Sync to all detected AI Coding Harnesses
  console.log(`\nSynchronizing models across installed AI coding harnesses...`);
  const harnessRes = syncModelsToHarnesses(modelSpecs, harnesses, urls, detectedKey, options.dryRun, maxContext);
  for (const hr of harnessRes) {
    if (hr.ok) {
      console.log(`  ${colors.green}✔ ${hr.tool}:${colors.reset} Catalog synchronized (${colors.dim}${hr.path}${colors.reset})`);
    } else {
      console.log(`  ${colors.red}✖ ${hr.tool}:${colors.reset} Failed to sync (${hr.error})`);
    }
  }

  // 4. Display available catalog
  console.log(`\n${colors.bold}Available Models Catalog (${modelSpecs.length} models):${colors.reset}`);
  for (const m of modelSpecs) {
    const idStr = `${colors.cyan}${m.id.padEnd(24)}${colors.reset}`;
    const ctxStr = `${colors.yellow}[${m.context}]${colors.reset}`;
    const descStr = m.description ? `${colors.dim}— ${m.description}${colors.reset}` : '';
    console.log(`  • ${idStr} ${ctxStr} ${descStr}`);
  }

  console.log(`\n${colors.green}${colors.bold}✔ Live Model Synchronization Completed Successfully!${colors.reset}\n`);
  return {
    ok: true,
    total: modelSpecs.length,
    models: modelSpecs,
    heimdallSynced: heimdallRes.synced,
    harnessesUpdated: harnessRes.filter(h => h.ok).length
  };
}
