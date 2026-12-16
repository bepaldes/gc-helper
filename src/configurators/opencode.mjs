import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_MAX_OUTPUT_TOKENS, resolveModelContextWindow } from '../audit.mjs';

export function configureOpenCode(configPath, urls, apiKey, dryRun = false, models = null) {
  const dir = path.dirname(configPath);
  if (!fs.existsSync(dir) && !dryRun) {
    fs.mkdirSync(dir, { recursive: true });
  }

  let config = {};
  if (fs.existsSync(configPath)) {
    try {
      config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (!dryRun) {
        fs.writeFileSync(`${configPath}.bak`, JSON.stringify(config, null, 2));
      }
    } catch {
      config = {};
    }
  }

  const modelsMap = {};
  let maxProviderCtx = 256000;
  if (Array.isArray(models) && models.length > 0) {
    for (const m of models) {
      const id = String(m.id || m.slug || m).replace(/\[1m\]$/i, '');
      const ctx = resolveModelContextWindow(id, m.contextWindow || m.context_window_tokens);
      const maxOut = Math.min(Number(m.maxOutputTokens) || Number(m.max_output_tokens) || DEFAULT_MAX_OUTPUT_TOKENS, ctx);
      modelsMap[id] = { context_window: ctx, max_tokens: maxOut };
      if (ctx > maxProviderCtx) maxProviderCtx = ctx;
    }
  } else {
    modelsMap['claude-opus-5-5'] = { context_window: 256000, max_tokens: DEFAULT_MAX_OUTPUT_TOKENS };
    modelsMap['claude-sonnet-5'] = { context_window: 256000, max_tokens: DEFAULT_MAX_OUTPUT_TOKENS };
    modelsMap['claude-sonnet-5-5'] = { context_window: 256000, max_tokens: DEFAULT_MAX_OUTPUT_TOKENS };
    modelsMap['claude-fable-5.2'] = { context_window: 256000, max_tokens: DEFAULT_MAX_OUTPUT_TOKENS };
    modelsMap['gpt-6-astra'] = { context_window: 1000000, max_tokens: DEFAULT_MAX_OUTPUT_TOKENS };
    modelsMap['z-ai/glm-5.3'] = { context_window: 1000000, max_tokens: DEFAULT_MAX_OUTPUT_TOKENS };
    maxProviderCtx = 1000000;
  }

  if (!config.providers) config.providers = {};
  config.providers.ghostcli = {
    type: 'openai',
    base_url: urls.openaiUrl,
    api_key: apiKey,
    context_window: maxProviderCtx,
    max_tokens: DEFAULT_MAX_OUTPUT_TOKENS,
    models: modelsMap
  };
  config.default_provider = 'ghostcli';

  if (!dryRun) {
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  }

  return {
    tool: 'OpenCode',
    path: configPath,
    backup: fs.existsSync(`${configPath}.bak`) ? `${configPath}.bak` : null,
    settings: {
      provider: 'ghostcli',
      base_url: urls.openaiUrl
    }
  };
}
