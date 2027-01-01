import fs from 'node:fs';
import path from 'node:path';
import { MAX_CONTEXT_WINDOW, DEFAULT_MAX_OUTPUT_TOKENS, clampContextWindow, parseMaxContext } from '../audit.mjs';

export function configureOmp(configPath, urls, apiKey, dryRun = false, maxContext = MAX_CONTEXT_WINDOW) {
  const cap = parseMaxContext(maxContext, MAX_CONTEXT_WINDOW);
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

  if (!config.models) config.models = {};
  config.models.provider = 'openai-compatible';
  config.models.base_url = urls.openaiUrl;
  config.models.api_key = apiKey;
  config.models.context_window = clampContextWindow(config.models.context_window, cap, cap);
  config.models.max_tokens = Math.min(Number(config.models.max_tokens) || DEFAULT_MAX_OUTPUT_TOKENS, config.models.context_window);

  if (!dryRun) {
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  }

  return {
    tool: 'Oh My Pi (omp)',
    path: configPath,
    backup: fs.existsSync(`${configPath}.bak`) ? `${configPath}.bak` : null,
    settings: {
      provider: 'openai-compatible',
      base_url: urls.openaiUrl
    }
  };
}
