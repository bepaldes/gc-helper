import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_MAX_OUTPUT_TOKENS, MAX_CONTEXT_WINDOW, parseMaxContext, resolveModelContextWindow } from '../audit.mjs';

export function configureOpenClaw(configPath, urls, apiKey, dryRun = false, maxContext = MAX_CONTEXT_WINDOW) {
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

  config.base_url = urls.openaiUrl;
  config.api_key = apiKey;
  if (!config.model) config.model = 'claude-sonnet-5-5';
  config.context_window = resolveModelContextWindow(config.model, config.context_window, null, cap);
  config.max_output_tokens = Math.min(Number(config.max_output_tokens) || DEFAULT_MAX_OUTPUT_TOKENS, config.context_window);

  if (!dryRun) {
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  }

  return {
    tool: 'OpenClaw',
    path: configPath,
    backup: fs.existsSync(`${configPath}.bak`) ? `${configPath}.bak` : null,
    settings: {
      base_url: urls.openaiUrl,
      model: config.model
    }
  };
}
