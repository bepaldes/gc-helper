/**
 * GC-Helper — Automated Test Suite
 * Zero-dependency unit and integration assertions.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { normalizeUrls, probeEndpoint, extractModelSpecs, parseMaxContext, resolveModelContextWindow } from '../src/audit.mjs';
import { parseArgs } from '../src/cli.mjs';
import { normalizeIpMode, resolveIpTargets, ipFamilyFromMode, formatIpLabel } from '../src/net.mjs';
import { testSingleModel, runTestAllModels, deduplicateModelsByHighestContext } from '../src/test-models.mjs';
import {
  parseDurationMs,
  formatDurationShort,
  redactSecrets,
  buildShortPrompt,
  buildReasoningPrompt,
  renderSummaryMarkdown,
  parseClaudeStreamJson,
  parseCodexJsonl
} from '../src/soak.mjs';
import { isConfigured, detectConfiguredEndpoint, inspectHarnessContext, detectHeimdall, detectHarnesses } from '../src/detect.mjs';
import { resolveModelSpecs, writeModelsCache, readModelsCache, syncModelsToHeimdall, syncModelsToHarnesses, checkModelsHealth } from '../src/models.mjs';
import { configureClaude } from '../src/configurators/claude.mjs';
import { configureCodex } from '../src/configurators/codex.mjs';
import { configureHermes } from '../src/configurators/hermes.mjs';
import { configureOpenClaw } from '../src/configurators/openclaw.mjs';
import { configureOpenCode } from '../src/configurators/opencode.mjs';
import { configureOmp } from '../src/configurators/omp.mjs';
import { configureVsCode } from '../src/configurators/vscode.mjs';
import { configureClaudeDesktop } from '../src/configurators/desktop.mjs';
import { configureOpenDesign } from '../src/configurators/opendesign.mjs';
import { VERSION, PACKAGE_NAME } from '../src/version.mjs';
import { isNewerVersion, formatUpdateBox, readCache, writeCache, checkUpdate } from '../src/update.mjs';

let passed = 0;
let failed = 0;

function assert(condition, testName) {
  if (condition) {
    console.log(`  ✔ PASS: ${testName}`);
    passed++;
  } else {
    console.error(`  ✖ FAIL: ${testName}`);
    failed++;
  }
}

console.log('--- Running GC-Helper Test Suite ---\n');

// 1. URL Normalization Tests
console.log('[Test Suite 1: URL Normalization]');
{
  const u1 = normalizeUrls('https://ghostcli.cloud');
  assert(u1.baseUrl === 'https://ghostcli.cloud', 'Root URL preserved');
  assert(u1.claudeUrl === 'https://ghostcli.cloud', 'Claude URL is root');
  assert(u1.openaiUrl === 'https://ghostcli.cloud/v1', 'OpenAI URL ends in /v1');
  assert(u1.modelsUrl === 'https://ghostcli.cloud/v1/models', 'Models URL ends in /v1/models');

  const u2 = normalizeUrls('https://ghostcli.cloud/');
  assert(u2.baseUrl === 'https://ghostcli.cloud', 'Trailing slash stripped');

  const u3 = normalizeUrls('https://ghostcli.cloud/v1');
  assert(u3.baseUrl === 'https://ghostcli.cloud', '/v1 suffix normalized to base');
  assert(u3.claudeUrl === 'https://ghostcli.cloud', 'Claude URL does not contain duplicate /v1');
  assert(u3.openaiUrl === 'https://ghostcli.cloud/v1', 'OpenAI URL stays /v1');

  const u4 = normalizeUrls('ghostcli.cloud');
  assert(u4.baseUrl === 'https://ghostcli.cloud', 'Missing protocol defaulted to https://');
}

// 2. Argument Parser Tests
console.log('\n[Test Suite 2: Argument Parsing]');
{
  const a1 = parseArgs([]);
  assert(a1.command === 'setup', 'Default command is setup');
  assert(a1.mode === 'both', 'Default mode is both');
  assert(a1.url === 'https://ghostcli.cloud', 'Default URL is https://ghostcli.cloud');
  assert(a1.yes === false, 'Default yes is false');

  const a2 = parseArgs(['audit', '--key', 'gcli_123', '--url', 'https://custom.api/v1', '--dry-run']);
  assert(a2.command === 'audit', 'Audit subcommand recognized');
  assert(a2.key === 'gcli_123', 'Key parsed');
  assert(a2.url === 'https://custom.api/v1', 'Custom URL parsed');
  assert(a2.dryRun === true, 'Dry run flag parsed');

  const a3 = parseArgs(['--tools', 'claude,codex', '--mode', 'env', '-y']);
  assert(a3.tools.length === 2 && a3.tools[0] === 'claude', 'Tools list parsed');
  assert(a3.mode === 'env', 'Mode parsed');
  assert(a3.yes === true, '-y short flag parsed');
}

// 3. Pre-Flight Validation Logic
console.log('\n[Test Suite 3: Pre-Flight Validation]');
{
  const p1 = await probeEndpoint('https://ghostcli.cloud', '');
  assert(p1.ok === false && p1.error.includes('empty'), 'Empty API key rejected without network request');

  const p2 = await probeEndpoint('https://ghostcli.cloud', '   ');
  assert(p2.ok === false, 'Whitespace API key rejected');
}

// 4. Configurator Adapters in Isolated Temp Directory
console.log('\n[Test Suite 4: Configurator Adapters & Backups]');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-helper-test-'));
const testUrls = normalizeUrls('https://ghostcli.cloud');
const testKey = 'gcli_test_secret_token_12345';

try {
  // Claude Code
  const claudeFile = path.join(tmpDir, 'claude-settings.json');
  fs.writeFileSync(claudeFile, JSON.stringify({ existingProp: true }));
  configureClaude(claudeFile, testUrls, testKey);
  const cData = JSON.parse(fs.readFileSync(claudeFile, 'utf8'));
  assert(cData.existingProp === true, 'Claude preserves existing config properties');
  assert(cData.env.ANTHROPIC_BASE_URL === 'https://ghostcli.cloud', 'Claude ANTHROPIC_BASE_URL updated');
  assert(cData.env.ANTHROPIC_API_KEY === testKey, 'Claude ANTHROPIC_API_KEY updated');
  assert(cData.env.CLAUDE_CODE_DISABLE_1M_CONTEXT === '1', 'Claude disables 1M context window (CLAUDE_CODE_DISABLE_1M_CONTEXT=1)');
  assert(cData.model === 'opus', 'Claude model defaults to opus');
  assert(cData.modelSettings['claude-opus-5-6']?.effortLevel === 'medium', 'Default claude-opus-5-6 configured');
  assert(cData.modelSettings['claude-sonnet-5-5']?.effortLevel === 'medium', 'Default claude-sonnet-5-5 configured');
  assert(cData.modelSettings['claude-fable-5.2']?.effortLevel === 'medium', 'Default claude-fable-5.2 configured');
  assert(cData.modelSettings['claude-gpt-6.3-astra']?.effortLevel === 'medium', 'Default claude-gpt-6.3-astra configured');
  assert(fs.existsSync(`${claudeFile}.bak`), 'Claude safety backup created');

  // Claude Code modelSettings preservation & migration
  const claudeSanitizeFile = path.join(tmpDir, 'claude-sanitize.json');
  fs.writeFileSync(claudeSanitizeFile, JSON.stringify({
    model: 'claude-sonnet-5-5',
    modelSettings: {
      'claude-opus-5-5': { effortLevel: 'medium' },
      'claude-sonnet-5-5': { effortLevel: 'high' },
      'claude-fable-5-1': { effortLevel: 'xhigh' },
      'z-ai/glm-5.3': { effortLevel: 'low' }
    }
  }));
  configureClaude(claudeSanitizeFile, testUrls, testKey);
  const cSanitized = JSON.parse(fs.readFileSync(claudeSanitizeFile, 'utf8'));
  assert(cSanitized.model === 'claude-sonnet-5-5', 'Claude preserves distinct claude-sonnet-5-5 model selection');
  assert(cSanitized.modelSettings['claude-sonnet-5-5']?.effortLevel === 'high', 'Claude preserves claude-sonnet-5-5 modelSettings');
  assert(cSanitized.modelSettings['claude-fable-5.2']?.effortLevel === 'xhigh', 'Claude migrates legacy claude-fable-5-1 to claude-fable-5.2');
  assert(!cSanitized.modelSettings['claude-fable-5-1'], 'Claude deletes legacy claude-fable-5-1 key');
  assert(cSanitized.modelSettings['z-ai/glm-5.3']?.effortLevel === 'low', 'Claude preserves live z-ai/glm-5.3 settings');

  // Claude Code sonnet alias normalization
  const claudeSonnetFile = path.join(tmpDir, 'claude-sonnet.json');
  fs.writeFileSync(claudeSonnetFile, JSON.stringify({ model: 'sonnet' }));
  configureClaude(claudeSonnetFile, testUrls, testKey);
  const cSonnet = JSON.parse(fs.readFileSync(claudeSonnetFile, 'utf8'));
  assert(cSonnet.model === 'opus', 'Claude model sonnet normalized to opus');

  // Codex CLI
  const codexFile = path.join(tmpDir, 'codex-config.toml');
  const initialCodexConfig = `# old config
base_url = "https://old.url"

[features]
multi_agent = true

[projects.'c:\\apps\\demo']
trust_level = "trusted"
`;
  fs.writeFileSync(codexFile, initialCodexConfig);
  configureCodex(codexFile, testUrls, testKey);
  const codexContent = fs.readFileSync(codexFile, 'utf8');

  // Verify model and model_provider appear BEFORE [model_providers.ghostcli]
  const providerIdx = codexContent.indexOf('[model_providers.ghostcli]');
  const modelIdx = codexContent.indexOf('model = "gpt-6.3-astra"');
  const providerKeyIdx = codexContent.indexOf('model_provider = "ghostcli"');
  const catalogKeyIdx = codexContent.indexOf('model_catalog_json = ');

  assert(providerIdx !== -1, 'Codex [model_providers.ghostcli] table created');
  assert(modelIdx !== -1 && modelIdx < providerIdx, 'Codex model appears before [model_providers.ghostcli]');
  assert(providerKeyIdx !== -1 && providerKeyIdx < providerIdx, 'Codex model_provider appears before [model_providers.ghostcli]');
  assert(catalogKeyIdx !== -1 && catalogKeyIdx < providerIdx, 'Codex model_catalog_json appears before [model_providers.ghostcli]');

  // Verify [model_providers.ghostcli] table entries
  assert(codexContent.includes('name = "GhostCLI"'), 'Codex provider table has name = "GhostCLI"');
  assert(codexContent.includes('base_url = "https://ghostcli.cloud/v1"'), 'Codex provider table has base_url');
  assert(codexContent.includes('env_key = "GHOSTCLI_API_KEY"'), 'Codex provider table has env_key = "GHOSTCLI_API_KEY"');
  assert(codexContent.includes('wire_api = "responses"'), 'Codex provider table has wire_api = "responses"');
  assert(codexContent.includes('env_http_headers = { "x-api-key" = "GHOSTCLI_API_KEY" }'), 'Codex provider table includes env_http_headers x-api-key for 307 redirect auth');

  // Verify existing custom tables are preserved
  assert(codexContent.includes('[features]') && codexContent.includes('multi_agent = true'), 'Codex preserves [features] table');
  assert(codexContent.includes("[projects.'c:\\apps\\demo']") && codexContent.includes('trust_level = "trusted"'), 'Codex preserves [projects] table');

  // Verify catalog file creation
  const expectedCatalog = path.join(tmpDir, 'ghostcli-models.json');
  assert(fs.existsSync(expectedCatalog), 'Codex ghostcli-models.json created');
  const catalogData = JSON.parse(fs.readFileSync(expectedCatalog, 'utf8'));
  assert(Array.isArray(catalogData.models) && catalogData.models.some(m => m.slug === 'gpt-6.3-astra'), 'Codex catalog contains gpt-6.3-astra');
  assert(catalogData.models.some(m => m.slug === 'claude-opus-5-6'), 'Codex catalog includes claude-opus-5-6');
  assert(catalogData.models.some(m => m.slug === 'claude-fable-5.2'), 'Codex catalog includes claude-fable-5.2');
  const codexClaude = catalogData.models.filter(m => m.slug.startsWith('claude-'));
  const codexAstra = catalogData.models.find(m => m.slug === 'gpt-6.3-astra');
  assert(codexClaude.length > 0 && codexClaude.every(m => m.context_window === 256000 && m.max_context_window === 256000), 'Codex catalog caps Claude models at 256K context');
  assert(codexAstra?.context_window === 256000 && codexAstra?.max_context_window === 256000, 'Codex catalog caps gpt-6.3-astra at 256K context');
  assert(codexClaude.every(m => m.model_messages?.context_window === 256000), 'Codex catalog caps Claude model_messages at 256K');
  assert(codexAstra?.model_messages?.context_window === 256000, 'Codex catalog caps gpt-6.3-astra model_messages at 256K');
  assert(!/^\s*model_context_window\s*=/m.test(codexContent), 'Codex config.toml omits global model_context_window so per-model catalog limits apply');

  // Verify existing 1M Claude catalog models are downgraded to 256K while non-Claude keep 1M
  const inflatedCatalogPath = path.join(tmpDir, 'inflated-models.json');
  fs.writeFileSync(inflatedCatalogPath, JSON.stringify({
    models: [
      {
        slug: 'claude-opus-5-5',
        context_window: 1048576,
        max_context_window: 1048576,
        model_messages: { context_window: 1048576, max_context_window: 1048576 }
      },
      {
        slug: 'z-ai/glm-5.3',
        context_window: 1000000,
        max_context_window: 1000000,
        model_messages: { context_window: 1000000, max_context_window: 1000000 }
      }
    ]
  }));
  const codexDowngradeFile = path.join(tmpDir, 'codex-downgrade.toml');
  fs.writeFileSync(codexDowngradeFile, 'model_context_window = 1048576\n');
  configureCodex(codexDowngradeFile, testUrls, testKey, false, inflatedCatalogPath);
  const downgradedCatalog = JSON.parse(fs.readFileSync(inflatedCatalogPath, 'utf8'));
  const downgradedToml = fs.readFileSync(codexDowngradeFile, 'utf8');
  const dgClaude = downgradedCatalog.models.find(m => m.slug === 'claude-opus-5-5');
  const dgGlm = downgradedCatalog.models.find(m => m.slug === 'z-ai/glm-5.3');
  assert(dgClaude?.context_window === 256000 && dgClaude?.model_messages?.context_window === 256000, 'Codex downgrades existing 1M Claude model to 256K cap');
  assert(dgGlm?.context_window === 1000000 && dgGlm?.model_messages?.context_window === 1000000, 'Codex preserves 1M context for z-ai/glm-5.3');
  assert(!/^\s*model_context_window\s*=/m.test(downgradedToml), 'Codex removes legacy global model_context_window from config.toml');

  // Verify preservation of existing custom model
  const customModelFile = path.join(tmpDir, 'codex-custom.toml');
  fs.writeFileSync(customModelFile, 'model = "custom-override"\n');
  configureCodex(customModelFile, testUrls, testKey);
  const customContent = fs.readFileSync(customModelFile, 'utf8');
  assert(customContent.includes('model = "custom-override"'), 'Codex preserves existing custom model');
  assert(!customContent.includes('model = "gpt-6-astra"'), 'Codex does not override existing model');

  assert(fs.existsSync(`${codexFile}.bak`), 'Codex safety backup created');

  // Hermes Agent
  const hermesFile = path.join(tmpDir, 'hermes-config.yaml');
  configureHermes(hermesFile, testUrls, testKey);
  const hermesContent = fs.readFileSync(hermesFile, 'utf8');
  assert(hermesContent.includes('default: "ghostcli/claude-opus-5-6"'), 'Hermes default model set');
  assert(hermesContent.includes('ghostcli:'), 'Hermes provider block created');
  assert(hermesContent.includes(`base_url: "https://ghostcli.cloud/v1"`) || hermesContent.includes(`base_url: "https://ghostcli.cloud"`), 'Hermes base_url set');
  assert(hermesContent.includes('context_length: 256000'), 'Hermes sets 256K context_length for default models');
  assert(!hermesContent.includes('[1m]'), 'Hermes omits deprecated [1m] entries');

  // OpenClaw
  const clawFile = path.join(tmpDir, 'openclaw.json');
  fs.writeFileSync(clawFile, JSON.stringify({ context_window: 1048576 }));
  configureOpenClaw(clawFile, testUrls, testKey);
  const clawData = JSON.parse(fs.readFileSync(clawFile, 'utf8'));
  assert(clawData.base_url === 'https://ghostcli.cloud/v1', 'OpenClaw base_url updated');
  assert(clawData.api_key === testKey, 'OpenClaw api_key set');
  assert(clawData.context_window === 256000, 'OpenClaw context_window capped at 256K for default Claude model');

  // OpenCode
  const opencodeFile = path.join(tmpDir, 'opencode.json');
  configureOpenCode(opencodeFile, testUrls, testKey);
  const ocData = JSON.parse(fs.readFileSync(opencodeFile, 'utf8'));
  assert(ocData.providers.ghostcli.base_url === 'https://ghostcli.cloud/v1', 'OpenCode provider configured');
  assert(ocData.providers.ghostcli.models['claude-opus-5-6']?.context_window === 256000, 'OpenCode caps Claude model context_window at 256K');
  assert(ocData.providers.ghostcli.models['gpt-6.3-astra']?.context_window === 256000, 'OpenCode caps gpt-6.3-astra context_window at 256K');

  // Oh My Pi (omp)
  const ompFile = path.join(tmpDir, 'omp.json');
  fs.writeFileSync(ompFile, JSON.stringify({ models: { context_window: 1048576 } }));
  configureOmp(ompFile, testUrls, testKey);
  const ompData = JSON.parse(fs.readFileSync(ompFile, 'utf8'));
  assert(ompData.models.base_url === 'https://ghostcli.cloud/v1', 'Oh My Pi (omp) models.base_url updated');
  assert(ompData.models.context_window === 256000, 'Oh My Pi (omp) models.context_window capped at 256K');

  // Visual Studio Code
  const vscodeFile = path.join(tmpDir, 'vscode-settings.json');
  fs.writeFileSync(vscodeFile, JSON.stringify({ "editor.tabSize": 2, "terminal.integrated.env.windows": { "EXISTING_VAR": "keep_me" } }));
  const vsRes = configureVsCode(vscodeFile, testUrls, testKey);
  const vsData = JSON.parse(fs.readFileSync(vscodeFile, 'utf8'));
  const envKey = process.platform === 'win32'
    ? 'terminal.integrated.env.windows'
    : (process.platform === 'darwin' ? 'terminal.integrated.env.osx' : 'terminal.integrated.env.linux');

  assert(vsData["editor.tabSize"] === 2, 'VS Code preserves existing editor settings');
  if (process.platform === 'win32') {
    assert(vsData[envKey].EXISTING_VAR === 'keep_me', 'VS Code preserves existing terminal env variables');
  }
  assert(vsData[envKey].ANTHROPIC_BASE_URL === 'https://ghostcli.cloud', 'VS Code terminal ANTHROPIC_BASE_URL configured');
  assert(vsData[envKey].OPENAI_BASE_URL === 'https://ghostcli.cloud/v1', 'VS Code terminal OPENAI_BASE_URL configured');
  assert(vsData[envKey].GHOSTCLI_API_KEY === testKey, 'VS Code terminal GHOSTCLI_API_KEY configured');
  assert(vsData[envKey].CLAUDE_CODE_DISABLE_1M_CONTEXT === '1', 'VS Code terminal disables 1M context window');
  assert(fs.existsSync(vsRes.backup), 'VS Code backup created');

  // Fresh file creation when settings.json does not exist
  const freshVsFile = path.join(tmpDir, 'new-user', 'settings.json');
  configureVsCode(freshVsFile, testUrls, testKey);
  assert(fs.existsSync(freshVsFile), 'VS Code creates fresh settings.json if non-existent');
  const freshData = JSON.parse(fs.readFileSync(freshVsFile, 'utf8'));
  assert(freshData[envKey].ANTHROPIC_BASE_URL === 'https://ghostcli.cloud', 'Fresh VS Code settings contains ANTHROPIC_BASE_URL');

  // Claude Desktop (3P Inference Mode & MCP Preservation)
  const desktop1pFile = path.join(tmpDir, 'claude_desktop_config.json');
  const desktop3pDir = path.join(tmpDir, 'Claude-3p');
  fs.writeFileSync(desktop1pFile, JSON.stringify({
    mcpServers: {
      context7: { command: "npx", args: ["-y", "@upstash/context7-mcp"] }
    }
  }, null, 2));

  const deskRes = configureClaudeDesktop(desktop1pFile, testUrls, testKey, false, desktop3pDir);
  assert(fs.existsSync(deskRes.backup), 'Claude Desktop 1P backup created');

  const desk1pData = JSON.parse(fs.readFileSync(desktop1pFile, 'utf8'));
  assert(desk1pData.deploymentMode === '3p', 'Claude Desktop 1P deploymentMode set to 3p');
  assert(desk1pData.mcpServers?.context7 !== undefined, 'Claude Desktop 1P mcpServers preserved');

  const desk3pFile = path.join(desktop3pDir, 'claude_desktop_config.json');
  assert(fs.existsSync(desk3pFile), 'Claude Desktop 3P config file created');
  const desk3pData = JSON.parse(fs.readFileSync(desk3pFile, 'utf8'));
  assert(desk3pData.deploymentMode === '3p', 'Claude Desktop 3P deploymentMode set to 3p');
  assert(desk3pData.mcpServers?.context7 !== undefined, 'Claude Desktop 3P mcpServers preserved');

  const metaFile = path.join(desktop3pDir, 'configLibrary', '_meta.json');
  assert(fs.existsSync(metaFile), 'Claude Desktop 3P _meta.json created');
  const metaData = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  assert(metaData.appliedId === '00000000-0000-4000-8000-000000000001', 'Claude Desktop 3P appliedId matches profile UUID');

  const profileFile = path.join(desktop3pDir, 'configLibrary', `${metaData.appliedId}.json`);
  assert(fs.existsSync(profileFile), 'Claude Desktop 3P UUID profile created');
  const profileData = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  assert(profileData.inferenceProvider === 'gateway', 'Claude Desktop 3P provider is gateway');
  assert(profileData.inferenceGatewayBaseUrl === 'https://ghostcli.cloud', 'Claude Desktop 3P Base URL set');
  assert(profileData.inferenceGatewayApiKey === testKey, 'Claude Desktop 3P API Key set');
  assert(profileData.inferenceGatewayAuthScheme === 'bearer', 'Claude Desktop 3P auth scheme is bearer');
  assert(profileData.modelDiscoveryEnabled === true, 'Claude Desktop 3P modelDiscoveryEnabled is true');
  assert(profileData.modelPrefer1mContext === false, 'Claude Desktop 3P disables modelPrefer1mContext');
  assert(profileData.maxContextWindow === 256000 && profileData.contextWindow === 256000, 'Claude Desktop 3P maxContextWindow capped at 256K');
  assert(Array.isArray(metaData.entries) && metaData.entries.some(e => e.id === metaData.appliedId), 'Claude Desktop 3P _meta.json preserves entries array');

  // Claude Desktop 3P existing profile preservation (e.g. Linux Default profile UUID)
  const existingDesk3pDir = path.join(tmpDir, 'Claude-3p-existing');
  const existingLibDir = path.join(existingDesk3pDir, 'configLibrary');
  fs.mkdirSync(existingLibDir, { recursive: true });
  const customUuid = 'b8b1dbd4-a2dc-44c6-9007-17958ca8dfea';
  fs.writeFileSync(path.join(existingLibDir, '_meta.json'), JSON.stringify({
    appliedId: customUuid,
    entries: [{ id: customUuid, name: 'Default' }]
  }));
  fs.writeFileSync(path.join(existingLibDir, `${customUuid}.json`), JSON.stringify({
    inferenceGatewayBaseUrl: 'https://ghostcli.cloud/',
    modelPrefer1mContext: true,
    defaultModelEffort: 'medium',
    inferenceCredentialKind: 'static'
  }));
  configureClaudeDesktop(desktop1pFile, testUrls, testKey, false, existingDesk3pDir);
  const preservedMeta = JSON.parse(fs.readFileSync(path.join(existingLibDir, '_meta.json'), 'utf8'));
  const preservedProf = JSON.parse(fs.readFileSync(path.join(existingLibDir, `${customUuid}.json`), 'utf8'));
  assert(preservedMeta.appliedId === customUuid && preservedMeta.entries.length === 1, 'Claude Desktop preserves existing appliedId and entries');
  assert(preservedProf.modelPrefer1mContext === false && preservedProf.maxContextWindow === 256000, 'Claude Desktop disables 1M and caps existing profile at 256K');
  assert(preservedProf.defaultModelEffort === 'medium' && preservedProf.inferenceCredentialKind === 'static', 'Claude Desktop preserves extra profile fields');

  // Context window inspection checks
  const claudeCtxCheck = inspectHarnessContext('claude', claudeFile);
  assert(claudeCtxCheck.ok === true, 'inspectHarnessContext confirms Claude Code 256K cap / 1M disabled');

  const codexCtxCheck = inspectHarnessContext('codex', codexFile);
  assert(codexCtxCheck.ok === true, 'inspectHarnessContext confirms Codex CLI per-model context & x-api-key redirect auth');

  const inflatedCodexToml = path.join(tmpDir, 'inflated-check.toml');
  const inflatedJson = path.join(tmpDir, 'inflated-check-models.json');
  fs.writeFileSync(inflatedJson, JSON.stringify({
    models: [{ slug: 'claude-opus-5-5', context_window: 1000000, max_context_window: 1000000 }]
  }));
  fs.writeFileSync(inflatedCodexToml, `model_catalog_json = "${inflatedJson.replaceAll('\\', '/')}"\n`);
  const inflatedCheck = inspectHarnessContext('codex', inflatedCodexToml);
  assert(inflatedCheck.ok === false, 'inspectHarnessContext flags 1M Claude models exceeding 256K cap in Codex catalog');

  // extractModelSpecs resolution across data[] and models[], per-model context (256K Claude, 1M non-Claude) & real max_output_tokens
  const specs = extractModelSpecs({
    models: [
      { slug: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', context_window: 256000, max_context_window: 256000 },
      { slug: 'z-ai/glm-5.3', display_name: 'GLM 5.3', context_window: 1000000, max_context_window: 1000000 },
      { slug: 'z-ai/glm-5.3-flash', display_name: 'GLM 5.3 Flash', context_window: 1000000 }
    ],
    data: [
      { id: 'claude-opus-5-5[1m]', display_name: 'Claude Opus 5.5 (1M)', description: 'Janela de 1M de contexto — Enterprise', context_window: 1000000, max_input_tokens: 1000000, max_output_tokens: 128000 },
      { id: 'z-ai/glm-5.3[1m]', display_name: 'GLM 5.3', context_window: 1000000, max_input_tokens: 1000000, max_output_tokens: 128000 },
      { id: 'z-ai/glm-5.3-flash[1m]', display_name: 'GLM 5.3 Flash', context_window: 1000000, max_input_tokens: 1000000, max_output_tokens: 8192 }
    ]
  }, ['z-ai/glm-5.3']);
  const opusSpec = specs.find(s => s.id === 'claude-opus-5-5');
  const flashSpec = specs.find(s => s.id === 'z-ai/glm-5.3-flash');
  assert(specs.length === 2 && opusSpec?.contextWindow === 256000 && opusSpec?.maxOutputTokens === 128000, 'extractModelSpecs caps Claude at 256K and filters offline models');
  assert(flashSpec?.contextWindow === 1000000 && flashSpec?.maxOutputTokens === 8192, 'extractModelSpecs keeps non-Claude 1M context and explicit 8192 maxOutputTokens');

  const allLiveSpecs = extractModelSpecs({
    models: [
      { slug: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', context_window: 256000, max_context_window: 256000 },
      { slug: 'z-ai/glm-5.3', display_name: 'GLM 5.3', context_window: 1000000, max_context_window: 1000000 }
    ]
  });
  assert(
    allLiveSpecs.length === 2 &&
    allLiveSpecs.find(s => s.id === 'claude-opus-5-5')?.contextWindow === 256000 &&
    allLiveSpecs.find(s => s.id === 'z-ai/glm-5.3')?.contextWindow === 1000000,
    'extractModelSpecs preserves per-model context windows (256K Claude, 1M non-Claude)'
  );
  assert(hermesContent.includes('gpt-6.3-astra:'), 'Hermes includes default gpt-6.3-astra');
  assert(ocData.providers.ghostcli.models['gpt-6.3-astra']?.context_window === 256000, 'OpenCode includes default gpt-6.3-astra at 256K');
  assert(profileData.inferenceModels.includes('gpt-6.3-astra'), 'Claude Desktop 3P includes default gpt-6.3-astra');

  // Open Design (Dual-Harness app-config.json + Simultaneous Claude & Astra model-routes.json)
  const openDesignFile = path.join(tmpDir, 'Open Design', 'namespaces', 'release-stable-win', 'data', 'app-config.json');
  const mmdRoutesFile = path.join(tmpDir, '.config', 'mms', 'model-routes.json');
  fs.mkdirSync(path.dirname(openDesignFile), { recursive: true });
  fs.writeFileSync(openDesignFile, JSON.stringify({
    agentId: 'amr',
    analyticsEnabled: false,
    notificationSound: 'staplebops-01',
    Followed: 'system'
  }, null, 2));

  const odRes = configureOpenDesign(openDesignFile, testUrls, testKey, false, { routesPath: mmdRoutesFile });
  assert(fs.existsSync(odRes.backup), 'Open Design app-config.json backup created');
  assert(fs.existsSync(mmdRoutesFile), 'Open Design MMD model-routes.json created');

  const odCfg = JSON.parse(fs.readFileSync(openDesignFile, 'utf8'));
  assert(odCfg.agentId === 'claude', 'Open Design promotes default amr agentId to claude');
  assert(odCfg.analyticsEnabled === false && odCfg.Followed === 'system', 'Open Design preserves existing user preferences');
  assert(odCfg.agentModels?.claude?.model === 'claude-opus-5-6', 'Open Design sets default claude model to claude-opus-5-6');
  assert(odCfg.agentModels?.codex?.model === 'gpt-6.3-astra' && odCfg.agentModels?.codex?.reasoning === 'high', 'Open Design sets default codex model to gpt-6.3-astra (high reasoning)');
  assert(odCfg.agentCliEnv?.claude?.ANTHROPIC_BASE_URL === 'https://ghostcli.cloud', 'Open Design sets claude ANTHROPIC_BASE_URL');
  assert(odCfg.agentCliEnv?.claude?.ANTHROPIC_AUTH_TOKEN === testKey, 'Open Design sets claude ANTHROPIC_AUTH_TOKEN');
  assert(odCfg.agentCliEnv?.claude?.ANTHROPIC_API_KEY === testKey, 'Open Design sets claude ANTHROPIC_API_KEY');
  assert(odCfg.agentCliEnv?.claude?.MMD_MODEL_ROUTES_FILE === mmdRoutesFile, 'Open Design links MMD_MODEL_ROUTES_FILE in claude env');
  assert(odCfg.agentCliEnv?.codex?.OPENAI_BASE_URL === 'https://ghostcli.cloud/v1', 'Open Design sets codex OPENAI_BASE_URL');
  assert(odCfg.agentCliEnv?.codex?.OPENAI_API_KEY === testKey && odCfg.agentCliEnv?.codex?.CODEX_API_KEY === testKey, 'Open Design sets codex API keys');
  assert(odCfg.agentCliEnvIntent?.claude?.apiKeyOverride === true && odCfg.agentCliEnvIntent?.codex?.apiKeyOverride === true, 'Open Design sets agentCliEnvIntent apiKeyOverride for claude and codex');

  // Strict schema compliance check against Open Design chunk-TYPDA7AG.mjs validator rules
  const allowedClaudeEnvKeys = new Set(['CLAUDE_CONFIG_DIR', 'CLAUDE_BIN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'MMD_MODEL_ROUTES_FILE']);
  const allowedCodexEnvKeys = new Set(['CODEX_HOME', 'CODEX_BIN', 'OPENAI_BASE_URL', 'CODEX_API_KEY', 'OPENAI_API_KEY']);
  const allowedModelKeys = new Set(['model', 'reasoning', 'serviceTier']);
  assert(Object.keys(odCfg.agentCliEnv.claude).every(k => allowedClaudeEnvKeys.has(k)), 'Open Design claude env contains only schema-allowed keys');
  assert(Object.keys(odCfg.agentCliEnv.codex).every(k => allowedCodexEnvKeys.has(k)), 'Open Design codex env contains only schema-allowed keys');
  assert(Object.keys(odCfg.agentModels.claude).every(k => allowedModelKeys.has(k)), 'Open Design claude agentModels contains only schema-allowed keys');
  assert(Object.keys(odCfg.agentModels.codex).every(k => allowedModelKeys.has(k)), 'Open Design codex agentModels contains only schema-allowed keys');

  const routesCfg = JSON.parse(fs.readFileSync(mmdRoutesFile, 'utf8'));
  assert(routesCfg.routes?.['claude-opus-5-6']?.primary?.anthropic_base_url === 'https://ghostcli.cloud', 'MMD routes includes claude-opus-5-6');
  assert(routesCfg.routes?.['claude-sonnet-5-5']?.primary?.anthropic_base_url === 'https://ghostcli.cloud', 'MMD routes includes claude-sonnet-5-5');
  assert(routesCfg.routes?.['claude-fable-5.2']?.primary?.anthropic_base_url === 'https://ghostcli.cloud', 'MMD routes includes claude-fable-5.2');
  assert(routesCfg.routes?.['gpt-6.3-astra']?.primary?.anthropic_base_url === 'https://ghostcli.cloud', 'MMD routes includes gpt-6.3-astra simultaneously with Claude models');

  const odCtxCheck = inspectHarnessContext('opendesign', openDesignFile);
  assert(odCtxCheck.ok === true && odCtxCheck.detail.includes('Claude + Astra'), 'inspectHarnessContext confirms Open Design simultaneous Claude + Astra routing');

} finally {
  // Cleanup tmpDir
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

// 5. Configured State & Management Hub Parsing Tests
console.log('\n[Test Suite 5: Configured Detection & Management Hub]');
{
  // parseArgs enhancements
  const pEmpty = parseArgs([]);
  assert(pEmpty.hasArgs === false, 'Empty args sets hasArgs to false');
  assert(pEmpty.reconfigure === false, 'Default reconfigure is false');

  const pStatus = parseArgs(['status']);
  assert(pStatus.command === 'audit', 'Subcommand status maps to audit');
  assert(pStatus.hasArgs === true, 'status sets hasArgs to true');

  const pSync = parseArgs(['sync']);
  assert(pSync.command === 'sync', 'Subcommand sync parsed');

  const pReconf = parseArgs(['setup', '--reconfigure']);
  assert(pReconf.reconfigure === true, '--reconfigure flag sets reconfigure true');

  const pForce = parseArgs(['--force']);
  assert(pForce.reconfigure === true, '--force flag sets reconfigure true');

  // isConfigured detection logic
  const mockHarnessesEmpty = {
    claude: { installed: false, configExists: false, currentEndpoint: null },
    codex: { installed: false, configExists: false, currentEndpoint: null }
  };
  assert(isConfigured(mockHarnessesEmpty, null) === false, 'isConfigured is false when key is null and no endpoints exist');
  assert(isConfigured(mockHarnessesEmpty, 'gcli_test123') === true, 'isConfigured is true when valid key exists');

  const mockHarnessesWithClaude = {
    claude: { installed: true, configExists: true, currentEndpoint: 'https://ghostcli.cloud' },
    codex: { installed: false, configExists: false, currentEndpoint: null }
  };
  assert(isConfigured(mockHarnessesWithClaude, null) === true, 'isConfigured is true when harness has configured endpoint even without explicit key');

  // detectConfiguredEndpoint
  const resolvedUrl = detectConfiguredEndpoint(mockHarnessesWithClaude, 'https://default.url', {});
  assert(resolvedUrl === 'https://ghostcli.cloud', 'detectConfiguredEndpoint extracts endpoint from harness config');

  const fallbackUrl = detectConfiguredEndpoint(mockHarnessesEmpty, 'https://default.url', {});
  assert(fallbackUrl === 'https://default.url', 'detectConfiguredEndpoint falls back when none configured');

  // OpenCode endpoint detection
  const mockHarnessesWithOpenCode = {
    opencode: { installed: true, configExists: true, currentEndpoint: 'https://ghostcli.cloud/v1' }
  };
  assert(isConfigured(mockHarnessesWithOpenCode, null) === true, 'isConfigured is true when OpenCode has configured endpoint');
  assert(detectConfiguredEndpoint(mockHarnessesWithOpenCode, 'https://default.url', {}) === 'https://ghostcli.cloud/v1', 'detectConfiguredEndpoint extracts endpoint from OpenCode harness config');

  // Live detectHarnesses OpenCode resolution
  const origAppData = process.env.APPDATA;
  const origXdg = process.env.XDG_CONFIG_HOME;
  const tempHarnessDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-detect-'));
  try {
    process.env.APPDATA = tempHarnessDir;
    process.env.XDG_CONFIG_HOME = tempHarnessDir;
    const opencodeDir = path.join(tempHarnessDir, 'opencode');
    fs.mkdirSync(opencodeDir, { recursive: true });
    fs.writeFileSync(path.join(opencodeDir, 'config.json'), JSON.stringify({
      providers: {
        ghostcli: {
          base_url: 'https://opencode.ghostcli.cloud/v1'
        }
      }
    }));
    const detected = detectHarnesses();
    assert(detected.opencode.currentEndpoint === 'https://opencode.ghostcli.cloud/v1', 'detectHarnesses correctly detects OpenCode endpoint from providers.ghostcli.base_url');
    assert(detected.opencode.configExists === true, 'detectHarnesses marks OpenCode configExists true');
    assert(detected.codex.installed === Boolean(detected.codex.bin), 'detectHarnesses only marks Codex installed when a binary is found');
  } finally {
    if (origAppData !== undefined) process.env.APPDATA = origAppData; else delete process.env.APPDATA;
    if (origXdg !== undefined) process.env.XDG_CONFIG_HOME = origXdg; else delete process.env.XDG_CONFIG_HOME;
    fs.rmSync(tempHarnessDir, { recursive: true, force: true });
  }
}

// 6. Version & Update Notifier Tests
console.log('\n[Test Suite 6: Version & Update Notifier]');
{
  assert(VERSION === '1.2.5', 'Package version is 1.2.5');
  assert(PACKAGE_NAME === 'gc-helper', 'Package name is gc-helper');

  const pVShort = parseArgs(['-v']);
  assert(pVShort.version === true, '-v flag sets version true');

  const pVLong = parseArgs(['--version']);
  assert(pVLong.version === true, '--version flag sets version true');

  // Semver comparison
  assert(isNewerVersion('1.0.0', '1.0.1') === true, '1.0.1 is newer than 1.0.0');
  assert(isNewerVersion('1.0.0', '1.1.0') === true, '1.1.0 is newer than 1.0.0');
  assert(isNewerVersion('1.0.0', '2.0.0') === true, '2.0.0 is newer than 1.0.0');
  assert(isNewerVersion('1.0.0', '1.0.0') === false, '1.0.0 is not newer than 1.0.0');
  assert(isNewerVersion('1.1.0', '1.0.0') === false, '1.0.0 is not newer than 1.1.0');
  assert(isNewerVersion('2.0.0', '1.9.9') === false, '1.9.9 is not newer than 2.0.0');
  assert(isNewerVersion('v1.0.0', 'v1.0.1') === true, 'v-prefixed semver compares accurately');
  assert(isNewerVersion('1.0.0-rc.1', '1.0.0') === true, 'Release version is newer than prerelease');
  assert(isNewerVersion('1.0.0', '1.0.0-rc.1') === false, 'Prerelease is not newer than release');
  assert(isNewerVersion(null, '1.0.0') === false, 'Null current version returns false');
  assert(isNewerVersion('1.0.0', null) === false, 'Null latest version returns false');

  // Cache read/write
  const tempCacheDir = path.join(os.tmpdir(), `gc-helper-test-${Date.now()}`);
  const tempCacheFile = path.join(tempCacheDir, 'cache.json');
  try {
    writeCache(tempCacheFile, { lastChecked: 1000000, latestVersion: '1.2.0' });
    const cached = readCache(tempCacheFile);
    assert(cached !== null, 'Cache file written and read successfully');
    assert(cached.latestVersion === '1.2.0', 'Cache preserves latestVersion property');
    assert(cached.lastChecked === 1000000, 'Cache preserves lastChecked timestamp');
  } finally {
    if (fs.existsSync(tempCacheFile)) fs.unlinkSync(tempCacheFile);
    if (fs.existsSync(tempCacheDir)) fs.rmdirSync(tempCacheDir);
  }

  // Update box formatting
  const box = formatUpdateBox({ currentVersion: '1.0.0', latestVersion: '1.2.0', packageName: 'gc-helper' });
  assert(box.includes('Update available'), 'Update box contains header text');
  assert(box.includes('1.0.0') && box.includes('1.2.0'), 'Update box contains version transition');
  assert(box.includes('npm install -g gc-helper'), 'Update box contains update command');

  // checkUpdate with fresh cache
  const mockCacheDir = path.join(os.tmpdir(), `gc-mock-cache-${Date.now()}`);
  const mockCacheFile = path.join(mockCacheDir, 'cache.json');
  try {
    writeCache(mockCacheFile, { lastChecked: Date.now(), latestVersion: '1.5.0' });
    const res = await checkUpdate({
      cachePath: mockCacheFile,
      currentVersion: '1.0.0',
      cacheIntervalMs: 60000
    });
    assert(res.hasUpdate === true, 'checkUpdate detects update from fresh cache');
    assert(res.latestVersion === '1.5.0', 'checkUpdate returns cached latest version');

    // Opt-out test
    process.env.NO_UPDATE_NOTIFIER = '1';
    const optOutRes = await checkUpdate({ cachePath: mockCacheFile, currentVersion: '1.0.0' });
    assert(optOutRes.hasUpdate === false, 'NO_UPDATE_NOTIFIER environment variable disables update check');
    delete process.env.NO_UPDATE_NOTIFIER;
  } finally {
    if (fs.existsSync(mockCacheFile)) fs.unlinkSync(mockCacheFile);
    if (fs.existsSync(mockCacheDir)) fs.rmdirSync(mockCacheDir);
  }
}

// 7. Dynamic Model Synchronization & Heimdall Integration
console.log('\n[Test Suite 7: Dynamic Model Synchronization & Heimdall Integration]');
{
  // 1. Argument parsing for sync-models
  const sm1 = parseArgs(['sync-models']);
  assert(sm1.command === 'sync-models', 'Subcommand sync-models parsed');
  const sm2 = parseArgs(['--sync-models']);
  assert(sm2.command === 'sync-models', 'Flag --sync-models parsed as command');
  const sm3 = parseArgs(['syncmodels']);
  assert(sm3.command === 'sync-models', 'Alias syncmodels parsed');
  const sm4 = parseArgs(['sync-models', '--no-heimdall']);
  assert(sm4.heimdall === false, '--no-heimdall flag disables Heimdall sync');

  // 2. resolveModelSpecs
  const mockRemoteModels = [
    { slug: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', context_window: 256000, max_context_window: 256000, description: 'Opus model' },
    { slug: 'claude-opus-5-5[1m]', display_name: 'Claude Opus 5.5 (1M)', context_window: 1000000, max_context_window: 1000000 },
    { slug: 'claude-sonnet-5', display_name: 'Claude Sonnet 5', context_window: 256000 },
    { slug: 'claude-sonnet-5[1m]', display_name: 'Claude Sonnet 5 (1M)', context_window: 1000000 },
    { slug: 'z-ai/glm-5.3', display_name: 'GLM 5.3', context_window: 1000000, description: 'Zhipu reasoning' },
    { slug: 'z-ai/glm-5.3-flash', display_name: 'GLM 5.3 Flash', context_window: 1000000, description: 'Fast code' },
    { slug: 'gpt-6-astra[1m]', display_name: 'GPT-6 Astra', context_window: 1000000, description: 'Long agentic' }
  ];

  const resolved = resolveModelSpecs(mockRemoteModels);
  assert(resolved.length === 5, 'resolveModelSpecs deduplicates [1m] suffixes');
  const resolvedClaude = resolved.filter(m => m.id.startsWith('claude-'));
  const resolvedAstra = resolved.find(m => m.id === 'gpt-6-astra');
  const resolvedNonClaude = resolved.filter(m => !m.id.startsWith('claude-') && m.id !== 'gpt-6-astra');
  assert(resolvedClaude.every(m => m.contextWindow === 256000 && m.context === '256K'), 'Claude models capped at 256K context');
  assert(resolvedAstra?.contextWindow === 256000 && resolvedAstra?.context === '256K', 'gpt-6-astra capped at 256K context');
  assert(resolvedNonClaude.every(m => m.contextWindow === 1000000 && m.context === '1M'), 'Other non-Claude models preserve 1M context');
  assert(resolved.some(m => m.id === 'z-ai/glm-5.3'), 'resolveModelSpecs includes z-ai/glm-5.3');
  assert(resolved.some(m => m.id === 'z-ai/glm-5.3-flash'), 'resolveModelSpecs includes z-ai/glm-5.3-flash');
  assert(resolved.some(m => m.id === 'gpt-6-astra'), 'resolveModelSpecs includes gpt-6-astra');

  // 3. Models cache read/write
  const testCachePath = path.join(tmpDir, 'test-models.json');
  const saved = writeModelsCache(testCachePath, { total: resolved.length, models: resolved });
  assert(saved === true, 'writeModelsCache writes successfully');
  const readBack = readModelsCache(testCachePath);
  assert(readBack && readBack.total === 5 && readBack.models.length === 5, 'readModelsCache retrieves catalog');

  // 4. Heimdall detection & sync
  const mockHeimdallDir = path.join(tmpDir, 'mock-heimdall');
  const mockHeimdallConfigDir = path.join(mockHeimdallDir, 'config');
  fs.mkdirSync(mockHeimdallConfigDir, { recursive: true });
  const mockHeimdallModelsFile = path.join(mockHeimdallConfigDir, 'models.json');
  fs.writeFileSync(mockHeimdallModelsFile, JSON.stringify({
    google: [{ id: 'gemini-4', displayName: 'Gemini 4' }],
    custom_proxies: [],
    ghostcli: []
  }, null, 2));

  const hSync = syncModelsToHeimdall(resolved, false, mockHeimdallDir);
  assert(hSync.synced === true, 'syncModelsToHeimdall synchronizes catalog');
  const updatedHModels = JSON.parse(fs.readFileSync(mockHeimdallModelsFile, 'utf8'));
  assert(updatedHModels.google.length === 1, 'syncModelsToHeimdall preserves existing google models');
  assert(updatedHModels.ghostcli.length === 5, 'syncModelsToHeimdall populates ghostcli models');
  assert(updatedHModels.custom_proxies.some(m => m.id === 'z-ai/glm-5.3'), 'syncModelsToHeimdall includes z-ai/glm-5.3 in custom_proxies');
  assert(updatedHModels.ghostcli.some(m => m.id === 'z-ai/glm-5.3-flash'), 'syncModelsToHeimdall includes z-ai/glm-5.3-flash in ghostcli');

  // Verify non-existent Heimdall does not fail or throw
  const missingHSync = syncModelsToHeimdall(resolved, false, path.join(tmpDir, 'non-existent-heimdall-dir'));
  assert(missingHSync.synced === false && missingHSync.reason === 'Heimdall not detected', 'syncModelsToHeimdall is purely optional and skips gracefully when Heimdall not present');

  // 5. Harness dynamic model synchronization
  const harnessSyncDir = path.join(tmpDir, 'harness-sync');
  fs.mkdirSync(harnessSyncDir, { recursive: true });

  const codexSyncFile = path.join(harnessSyncDir, 'codex-config.toml');
  const hermesSyncFile = path.join(harnessSyncDir, 'hermes-config.yaml');
  const openCodeSyncFile = path.join(harnessSyncDir, 'opencode-config.json');
  const claudeSyncFile = path.join(harnessSyncDir, 'claude-settings.json');

  const mockHarnesses = {
    codex: { installed: true, configPath: codexSyncFile },
    hermes: { installed: true, configPath: hermesSyncFile },
    opencode: { installed: true, configPath: openCodeSyncFile },
    claude: { installed: true, configPath: claudeSyncFile },
    desktop: { installed: false, configPath: path.join(harnessSyncDir, 'desktop-should-not-exist.json') }
  };

  const syncResults = syncModelsToHarnesses(resolved, mockHarnesses, testUrls, testKey, false);
  assert(syncResults.length === 4 && syncResults.every(r => r.ok), 'syncModelsToHarnesses updates only installed harnesses');
  assert(!fs.existsSync(mockHarnesses.desktop.configPath), 'syncModelsToHarnesses skips uninstalled harnesses');

  // Verify Codex synced models
  const codexCatalogFile = path.join(harnessSyncDir, 'ghostcli-models.json');
  assert(fs.existsSync(codexCatalogFile), 'Codex ghostcli-models.json created during sync');
  const codexCatalog = JSON.parse(fs.readFileSync(codexCatalogFile, 'utf8'));
  assert(codexCatalog.models.some(m => m.slug === 'z-ai/glm-5.3'), 'Codex synced catalog contains z-ai/glm-5.3');
  assert(codexCatalog.models.some(m => m.slug === 'z-ai/glm-5.3-flash'), 'Codex synced catalog contains z-ai/glm-5.3-flash');

  // Verify Hermes synced models
  const hermesYaml = fs.readFileSync(hermesSyncFile, 'utf8');
  assert(hermesYaml.includes('z-ai/glm-5.3:'), 'Hermes synced config includes z-ai/glm-5.3');
  assert(hermesYaml.includes('z-ai/glm-5.3-flash:'), 'Hermes synced config includes z-ai/glm-5.3-flash');

  // Verify OpenCode synced models
  const opencodeJson = JSON.parse(fs.readFileSync(openCodeSyncFile, 'utf8'));
  assert(opencodeJson.providers?.ghostcli?.models?.['z-ai/glm-5.3'], 'OpenCode synced config includes z-ai/glm-5.3');
  assert(opencodeJson.providers?.ghostcli?.models?.['z-ai/glm-5.3-flash'], 'OpenCode synced config includes z-ai/glm-5.3-flash');

  // Verify Claude Code synced models
  const claudeJson = JSON.parse(fs.readFileSync(claudeSyncFile, 'utf8'));
  assert(claudeJson.modelSettings?.['z-ai/glm-5.3'], 'Claude Code synced config includes z-ai/glm-5.3');
  assert(claudeJson.modelSettings?.['z-ai/glm-5.3-flash'], 'Claude Code synced config includes z-ai/glm-5.3-flash');

  // Claude Code prunes stale modelSettings and skips hardcoded defaults when live models are passed
  const claudePruneFile = path.join(tmpDir, 'claude-prune.json');
  fs.writeFileSync(claudePruneFile, JSON.stringify({
    model: 'claude-opus-5-6',
    modelSettings: {
      'claude-opus-5-5': { effortLevel: 'high' },
      'claude-fable-5.1': { effortLevel: 'medium' },
      'claude-opus-5-6': { effortLevel: 'high' }
    }
  }));
  configureClaude(claudePruneFile, testUrls, testKey, false, [
    { id: 'claude-opus-5-6' },
    { id: 'claude-sonnet-5' }
  ]);
  const cPruned = JSON.parse(fs.readFileSync(claudePruneFile, 'utf8'));
  assert(cPruned.modelSettings['claude-opus-5-6']?.effortLevel === 'high', 'Claude preserves effortLevel for live models during sync');
  assert(cPruned.modelSettings['claude-sonnet-5']?.effortLevel === 'medium', 'Claude adds missing live models during sync');
  assert(!('claude-opus-5-5' in cPruned.modelSettings), 'Claude prunes removed claude-opus-5-5 when live models are synced');
  assert(!('claude-fable-5.1' in cPruned.modelSettings), 'Claude prunes stale claude-fable-5.1 when live models are synced');
  assert(!('claude-fable-5.2' in cPruned.modelSettings), 'Claude does not re-add hardcoded defaults missing from live models');
}

// 8. IPv4 & IPv6 Transport, API Validation & Model Testing
console.log('\n[Test Suite 8: IPv4 & IPv6 Transport & Model Validation]');
{
  assert(normalizeIpMode('4') === 'ipv4', 'normalizeIpMode("4") -> ipv4');
  assert(normalizeIpMode('v6') === 'ipv6', 'normalizeIpMode("v6") -> ipv6');
  assert(normalizeIpMode('dual') === 'both', 'normalizeIpMode("dual") -> both');
  assert(normalizeIpMode(undefined) === 'auto', 'normalizeIpMode(undefined) -> auto');
  assert(JSON.stringify(resolveIpTargets('both')) === '["ipv4","ipv6"]', 'resolveIpTargets("both") -> ["ipv4","ipv6"]');
  assert(ipFamilyFromMode('ipv4') === 4, 'ipFamilyFromMode("ipv4") -> 4');
  assert(ipFamilyFromMode('ipv6') === 6, 'ipFamilyFromMode("ipv6") -> 6');
  assert(ipFamilyFromMode('auto') === null, 'ipFamilyFromMode("auto") -> null');
  assert(formatIpLabel('both') === 'IPv4 + IPv6', 'formatIpLabel("both") -> IPv4 + IPv6');

  assert(parseArgs(['test-models', '-4']).ipMode === 'ipv4', 'parseArgs -4 sets ipv4');
  assert(parseArgs(['test-models', '--ipv6']).ipMode === 'ipv6', 'parseArgs --ipv6 sets ipv6');
  assert(parseArgs(['test-models', '-4', '-6']).ipMode === 'both', 'parseArgs -4 -6 sets both');
  assert(parseArgs(['audit', '--ip', 'both']).ipMode === 'both', 'parseArgs --ip both sets both');

  const dedupedStrings = deduplicateModelsByHighestContext([
    'claude-sonnet-5',
    'claude-sonnet-5[1m]',
    'claude-opus-5[1m]',
    'claude-opus-5',
    'gpt-6-astra'
  ]);
  assert(
    dedupedStrings.length === 3 &&
    dedupedStrings.includes('claude-sonnet-5') &&
    dedupedStrings.includes('claude-opus-5') &&
    dedupedStrings.includes('gpt-6-astra'),
    'deduplicateModelsByHighestContext strips [1m] suffixes and returns base IDs regardless of order'
  );

  const dedupedObjects = deduplicateModelsByHighestContext([
    { id: 'model-a', context_window: 256000 },
    { id: 'model-a[1m]', context_window: 1000000 },
    { id: 'model-b[1m]', context_window: 1000000 }
  ]);
  assert(
    dedupedObjects.length === 2 &&
    dedupedObjects.includes('model-a') &&
    dedupedObjects.includes('model-b'),
    'deduplicateModelsByHighestContext normalizes [1m] entries to base model IDs'
  );

  const createMockApiServer = () => http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'test-model', context_window: 1000000 }] }));
      return;
    }
    if (req.url === '/v1/messages' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        let parsed = {};
        try { parsed = JSON.parse(body); } catch {}
        if (parsed.model === 'unstable-502-model') {
          res.writeHead(502, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'unstable upstream' } }));
          return;
        }
        if (parsed.model === 'missing-404-model') {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'model not found' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ content: [{ type: 'text', text: '56' }] }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  // IPv4-only server on 127.0.0.1
  const v4Server = createMockApiServer();
  await new Promise(resolve => v4Server.listen(0, '127.0.0.1', resolve));
  const v4Port = v4Server.address().port;

  try {
    const v4Probe = await probeEndpoint(`http://localhost:${v4Port}`, 'gcli_test_key', 5000, { ipMode: 'ipv4' });
    assert(v4Probe.ok === true, 'probeEndpoint succeeds over IPv4');
    assert(v4Probe.remoteFamily === 'IPv4', 'probeEndpoint reports remoteFamily IPv4');
    assert(v4Probe.remoteAddress === '127.0.0.1', 'probeEndpoint reports remoteAddress 127.0.0.1');

    const v6ProbeOnV4Only = await probeEndpoint(`http://localhost:${v4Port}`, 'gcli_test_key', 5000, { ipMode: 'ipv6' });
    assert(v6ProbeOnV4Only.ok === false, 'probeEndpoint fails over IPv6 when server is IPv4-only');

    const v4Health = await checkModelsHealth(`http://localhost:${v4Port}`, 'gcli_test_key', ['test-model', 'unstable-502-model', 'missing-404-model'], 5000, { ipMode: 'ipv4' });
    assert(v4Health.liveModels.includes('test-model'), 'checkModelsHealth detects live model over IPv4');
    assert(v4Health.liveModels.includes('unstable-502-model') && v4Health.slowModels.includes('unstable-502-model'), 'checkModelsHealth preserves transient HTTP 502 models instead of purging them');
    assert(v4Health.deadModels.includes('missing-404-model') && !v4Health.liveModels.includes('missing-404-model'), 'checkModelsHealth filters out definitive HTTP 404 models');

    const v4Model = await testSingleModel(`http://localhost:${v4Port}`, 'gcli_test_key', 'test-model', { ipMode: 'ipv4', turns: 1 });
    assert(v4Model.statusCategory === 'HEALTHY', 'testSingleModel passes over IPv4');
    assert(v4Model.remoteFamily === 'IPv4', 'testSingleModel records IPv4 remoteFamily');

    const v6ModelOnV4Only = await testSingleModel(`http://localhost:${v4Port}`, 'gcli_test_key', 'test-model', { ipMode: 'ipv6', turns: 1 });
    assert(v6ModelOnV4Only.statusCategory === 'DEAD', 'testSingleModel fails over IPv6 when server is IPv4-only');

    const bothRun = await runTestAllModels({
      url: `http://localhost:${v4Port}`,
      key: 'gcli_test_key',
      ipMode: 'both',
      turns: 1,
      timeoutMs: 5000
    });
    assert(bothRun.ipMode === 'both', 'runTestAllModels returns ipMode both');
    assert(bothRun.runs?.ipv4?.ok === true && bothRun.runs.ipv4.healthy.includes('test-model'), 'runTestAllModels both-mode passes IPv4 pass');
    assert(bothRun.runs?.ipv6?.ok === false, 'runTestAllModels both-mode reports IPv6 failure on IPv4-only server');
  } finally {
    await new Promise(resolve => v4Server.close(resolve));
  }

  // IPv6-only server on ::1 (if IPv6 loopback is available)
  const v6Server = createMockApiServer();
  let v6Listening = false;
  try {
    await new Promise((resolve, reject) => {
      v6Server.once('error', reject);
      v6Server.listen(0, '::1', resolve);
    });
    v6Listening = true;
  } catch {
    v6Listening = false;
  }

  if (v6Listening) {
    const v6Port = v6Server.address().port;
    try {
      const v6Probe = await probeEndpoint(`http://[::1]:${v6Port}`, 'gcli_test_key', 5000, { ipMode: 'ipv6' });
      assert(v6Probe.ok === true, 'probeEndpoint succeeds over IPv6');
      assert(v6Probe.remoteFamily === 'IPv6', 'probeEndpoint reports remoteFamily IPv6');
      assert(v6Probe.remoteAddress === '::1', 'probeEndpoint reports remoteAddress ::1');

      const v6Model = await testSingleModel(`http://[::1]:${v6Port}`, 'gcli_test_key', 'test-model', { ipMode: 'ipv6', turns: 1 });
      assert(v6Model.statusCategory === 'HEALTHY', 'testSingleModel passes over IPv6');
      assert(v6Model.remoteFamily === 'IPv6', 'testSingleModel records IPv6 remoteFamily');
    } finally {
      await new Promise(resolve => v6Server.close(resolve));
    }
  }
}

console.log('\n--- Testing Soak Probe Helpers & CLI Parsing ---');
assert(parseDurationMs('12h', 1000) === 43200000, 'parseDurationMs parses 12h');
assert(parseDurationMs('30m', 1000) === 1800000, 'parseDurationMs parses 30m');
assert(parseDurationMs('120s', 1000) === 120000, 'parseDurationMs parses 120s');
assert(parseDurationMs('500ms', 1000) === 500, 'parseDurationMs parses 500ms');
assert(parseDurationMs('invalid', 9999) === 9999, 'parseDurationMs falls back on invalid input');
assert(formatDurationShort(45230) === '45.23s', 'formatDurationShort formats seconds');
assert(formatDurationShort(90000) === '1m 30s', 'formatDurationShort formats minutes and seconds');
assert(formatDurationShort(3600000) === '1h', 'formatDurationShort formats hours');
assert(!redactSecrets('key gcli_secret123456', 'gcli_secret123456').includes('secret123456'), 'redactSecrets strips GhostCLI keys');

const soakShort = buildShortPrompt(() => 0.5);
assert(soakShort.prompt.includes('[ref:') && soakShort.validate(`OK ${soakShort.expected}`), 'buildShortPrompt validates exact answer');
assert(!soakShort.validate('OK 999999'), 'buildShortPrompt rejects wrong answer');

const soakDeep = buildReasoningPrompt();
assert(soakDeep.prompt.includes('[ref:'), 'buildReasoningPrompt includes nonce');
assert(soakDeep.validate('Ana: dog, tea\nBruno: bird, juice\nCarla: cat, coffee'), 'buildReasoningPrompt accepts canonical solution');
assert(!soakDeep.validate('Ana: dog, tea\nBruno: bird, coffee\nCarla: cat, juice'), 'buildReasoningPrompt rejects clue-4 violation');

const soakParsed = parseArgs(['soak', '--duration', '24h', '--interval', '15m', '--timeout', '120s', '--models', 'claude-opus-5-5,gpt-6-astra', '--out', './logs/soak', '--once', '--skip-codex']);
assert(soakParsed.command === 'soak', 'parseArgs recognizes soak command');
assert(soakParsed.duration === '24h' && soakParsed.interval === '15m' && soakParsed.timeout === '120s', 'parseArgs preserves soak durations');
assert(soakParsed.models.length === 2 && soakParsed.models[0] === 'claude-opus-5-5', 'parseArgs parses --models list');
assert(soakParsed.out === './logs/soak' && soakParsed.once === true && soakParsed.skipCodex === true, 'parseArgs parses soak flags');

const summaryMd = renderSummaryMarkdown([
  { ts: '2026-12-21T00:00:00Z', cycle: 1, layer: 'api', mode: 'short', model: 'gpt-6-astra', status: 'OK', elapsedSec: 1.2, ok: true, thinkingPresent: false, answerValid: true, error: null },
  { ts: '2026-12-21T00:00:02Z', cycle: 1, layer: 'api', mode: 'deep', model: 'gpt-6-astra', status: 'OK', elapsedSec: 4.5, ok: true, thinkingPresent: true, answerValid: true, error: null },
  { ts: '2026-12-21T00:00:10Z', cycle: 1, layer: 'claude', mode: 'auto', model: 'gpt-6-astra', status: 'TIMEOUT', elapsedSec: 120, ok: false, thinkingPresent: false, answerValid: false, error: 'Timeout after 120s' }
], { startedAt: '2026-12-21T00:00:00Z', endpoint: 'https://ghostcli.cloud', durationLabel: '12h', intervalLabel: '30m', timeoutLabel: '2m', completedCycles: 1 });
assert(summaryMd.includes('## Direct Uncached API Summary') && summaryMd.includes('100%'), 'renderSummaryMarkdown renders API summary table');
assert(summaryMd.includes('## Headless Harness Mode Comparison') && summaryMd.includes('claude:auto'), 'renderSummaryMarkdown renders harness mode comparison');
assert(summaryMd.includes('## Recent Failures (Last 10)') && summaryMd.includes('Timeout after 120s'), 'renderSummaryMarkdown renders recent failures');

assert(summaryMd.includes('## Recent Failures (Last 10)') && summaryMd.includes('Timeout after 120s'), 'renderSummaryMarkdown renders recent failures');
assert(summaryMd.includes('| Denials | Retries | Thinking |'), 'renderSummaryMarkdown includes Denials, Retries, and Thinking columns');

const claudeStream = parseClaudeStreamJson([
  JSON.stringify({ type: 'system', subtype: 'api_retry', error_status: 529, retry_delay_ms: 500 }),
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'step' }, { type: 'text', text: 'OK 120' }] } }),
  JSON.stringify({ type: 'result', result: 'OK 120', duration_api_ms: 4200, num_turns: 2, permission_denials: [{ tool_name: 'Read' }] })
].join('\n'), '');
assert(claudeStream.retries === 1 && claudeStream.retryNotes[0].includes('529'), 'parseClaudeStreamJson tracks api_retry count and status');
assert(claudeStream.permissionDenials === 1 && claudeStream.denialTools[0] === 'Read', 'parseClaudeStreamJson tracks permission_denials');
assert(claudeStream.thinkingPresent === true && claudeStream.apiDurationSec === 4.2, 'parseClaudeStreamJson detects thinking block and API duration');
assert(claudeStream.finalText === 'OK 120', 'parseClaudeStreamJson captures final result text');

const codexOut = parseCodexJsonl([
  JSON.stringify({ type: 'item.completed', item: { type: 'error', message: 'Model metadata for gpt-6.3-astra not found.' } }),
  JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 50, reasoning_output_tokens: 12 } })
].join('\n'), '2026-12-22T00:37:53Z ERROR codex_core::util: OutputTextDelta without active item\n');
assert(codexOut.diagnostics.length === 2, 'parseCodexJsonl captures JSONL error items and stderr ERROR lines');
assert(codexOut.diagnostics[0].includes('OutputTextDelta'), 'parseCodexJsonl prioritizes stderr ERROR lines ahead of metadata warnings');
assert(codexOut.reasoningTokens === 12, 'parseCodexJsonl reads reasoning_output_tokens');

console.log('\n[Test Suite 10: User-Selectable Max Context (256K vs 1M)]');
assert(parseMaxContext('256k') === 256000, 'parseMaxContext("256k") -> 256000');
assert(parseMaxContext('1000k') === 1000000, 'parseMaxContext("1000k") -> 1000000');
assert(parseMaxContext('1m') === 1000000, 'parseMaxContext("1m") -> 1000000');
assert(parseArgs(['--context', '1m']).maxContext === 1000000, 'parseArgs --context 1m sets maxContext 1000000');
assert(parseArgs(['--context', '1000k']).maxContext === 1000000, 'parseArgs --context 1000k sets maxContext 1000000');
assert(parseArgs(['--context', '256k']).maxContext === 256000, 'parseArgs --context 256k sets maxContext 256000');
assert(resolveModelContextWindow('claude-opus-5-6', 1000000, null, 256000) === 256000, 'resolveModelContextWindow clamps Claude to 256K when maxContext=256000');
assert(resolveModelContextWindow('claude-opus-5-6', 1000000, null, 1000000) === 1000000, 'resolveModelContextWindow allows Claude 1M when maxContext=1000000');
assert(resolveModelContextWindow('gpt-6.3-astra', 1000000, null, 256000) === 256000, 'resolveModelContextWindow clamps gpt-6.3-astra to 256K when maxContext=256000');
assert(resolveModelContextWindow('gpt-6.3-astra', 1000000, null, 1000000) === 1000000, 'resolveModelContextWindow allows gpt-6.3-astra 1M when maxContext=1000000');

const ctxTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-helper-ctx-'));
try {
  const c1mPath = path.join(ctxTmpDir, 'claude-1m.json');
  configureClaude(c1mPath, { claudeUrl: 'https://ghostcli.cloud' }, 'gcli_test', false, null, 1000000);
  const c1m = JSON.parse(fs.readFileSync(c1mPath, 'utf8'));
  assert(c1m.env.CLAUDE_CODE_DISABLE_1M_CONTEXT === '0', 'configureClaude sets CLAUDE_CODE_DISABLE_1M_CONTEXT=0 when maxContext=1000000');

  const x1mPath = path.join(ctxTmpDir, 'codex-1m.toml');
  configureCodex(x1mPath, { openaiUrl: 'https://ghostcli.cloud/v1' }, 'gcli_test', false, null, [
    { id: 'claude-opus-5-6', displayName: 'Claude Opus 5.6', contextWindow: 1000000, maxOutputTokens: 128000 },
    { id: 'kimi-k3.1-pro', displayName: 'Kimi K3.1 Pro', contextWindow: 1000000, maxOutputTokens: 128000 }
  ], 1000000);
  const xCat = JSON.parse(fs.readFileSync(path.join(ctxTmpDir, 'ghostcli-models.json'), 'utf8'));
  assert(xCat.models.every(m => m.context_window === 1000000 && m.max_context_window === 1000000), 'configureCodex preserves 1M context when maxContext=1000000');
} finally {
  fs.rmSync(ctxTmpDir, { recursive: true, force: true });
}

console.log(`\n---------------------------------------`);
console.log(`Test Results: ${passed} Passed, ${failed} Failed`);
if (failed > 0) {
  process.exit(1);
} else {
  console.log(`✔ All tests passed successfully!`);
}
