import fs from 'node:fs';
import path from 'node:path';

export function configureClaude(configPath, urls, apiKey, dryRun = false, models = null, maxContext = 256000) {
  const dir = path.dirname(configPath);
  if (!fs.existsSync(dir) && !dryRun) {
    fs.mkdirSync(dir, { recursive: true });
  }

  let settings = {};
  if (fs.existsSync(configPath)) {
    try {
      settings = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (!dryRun) {
        fs.writeFileSync(`${configPath}.bak`, JSON.stringify(settings, null, 2));
      }
    } catch {
      settings = {};
    }
  }

  if (!settings.env) settings.env = {};
  settings.env.ANTHROPIC_BASE_URL = urls.claudeUrl;
  settings.env.ANTHROPIC_API_KEY = apiKey;
  settings.env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY = '1';
  settings.env.CLAUDE_CODE_DISABLE_1M_CONTEXT = Number(maxContext) >= 1000000 ? '0' : '1';

  if (!settings.modelSettings || typeof settings.modelSettings !== 'object') {
    settings.modelSettings = {};
  }

  if (settings.modelSettings['claude-fable-5-1']) {
    settings.modelSettings['claude-fable-5.2'] = {
      ...settings.modelSettings['claude-fable-5.2'],
      ...settings.modelSettings['claude-fable-5-1']
    };
    delete settings.modelSettings['claude-fable-5-1'];
  }

  if (Array.isArray(models) && models.length > 0) {
    const nextModelSettings = {};
    for (const m of models) {
      const id = String(m.id || m.slug || m).replace(/\[1m\]$/i, '');
      const existing = settings.modelSettings[id];
      nextModelSettings[id] = existing && typeof existing === 'object'
        ? { ...existing, effortLevel: existing.effortLevel || 'medium' }
        : { effortLevel: 'medium' };
    }
    settings.modelSettings = nextModelSettings;
  } else {
    for (const defaultId of ['claude-opus-5-6', 'claude-sonnet-5-5', 'claude-fable-5.2', 'claude-gpt-6.3-astra']) {
      if (!settings.modelSettings[defaultId]) {
        settings.modelSettings[defaultId] = { effortLevel: 'medium' };
      } else if (!settings.modelSettings[defaultId].effortLevel) {
        settings.modelSettings[defaultId].effortLevel = 'medium';
      }
    }
  }

  if (!settings.model || settings.model === 'sonnet') {
    settings.model = 'opus';
  }

  if (!dryRun) {
    fs.writeFileSync(configPath, JSON.stringify(settings, null, 2));
  }

  return {
    tool: 'Claude Code',
    path: configPath,
    backup: fs.existsSync(`${configPath}.bak`) ? `${configPath}.bak` : null,
    settings: {
      ANTHROPIC_BASE_URL: urls.claudeUrl,
      ANTHROPIC_API_KEY: apiKey.slice(0, 8) + '...' + apiKey.slice(-4)
    }
  };
}
