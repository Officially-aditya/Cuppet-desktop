import { resolveCopilotAcpRuntime } from './copilot-acp-runtime.mjs';
import { assertOpenCodeProjectAccess, prepareOpenCodeAcpEnvironment } from './providers/opencode-mcp.mjs';
import { deleteCopilotSessions, deleteGrokSessions, deleteKiroSessions } from './providers/session-cleanup.mjs';
import { nativeMaskingFor } from './execution/search-masking.mjs';
import { kiroMaskMode, prepareKiroMaskMode } from './providers/kiro-mask-agent.mjs';

const DESCRIPTORS = Object.freeze({
  opencode: descriptor({
    id: 'opencode', label: 'OpenCode', transport: 'acp', command: 'opencode', args: ['acp'], versionArgs: ['--version'], envOverride: 'CUPPET_OPENCODE_BIN',
    loginHint: 'Run `opencode auth login` in Terminal and configure the provider you want OpenCode to use, then retry.',
    mcpToolBridge: true,
    nativeSteering: true,
    maxPromptRetries: 5,
    prepareEnvironment: prepareOpenCodeAcpEnvironment,
    assertProjectAccess: assertOpenCodeProjectAccess,
    // Preserve CLI-owned provider settings and authentication. Cuppet supplies
    // its own browser tools through the session-scoped MCP bridge, so prepareEnvironment
    // disables only the duplicate browserControl server for this child process.
    // Do not inject OPENCODE_PERMISSION: Console rejects free models when artificial
    // native execution permissions are added.
    environment: openCodeAcpEnvironment,
  }),
  'claude-code': descriptor({
    id: 'claude-code', label: 'Claude Code', transport: 'acp', command: 'claude-agent-acp', args: [], versionArgs: ['--cli', '--version'], envOverride: 'CUPPET_CLAUDE_ACP_BIN',
    loginHint: 'Run `claude-agent-acp --cli auth login` in Terminal and complete Claude sign-in, then retry.',
    // Keep Claude Code's own prompt, tools and settings. Cuppet adds its tool catalog
    // as an ACP MCP server instead of replacing Claude's native agent layer.
    mcpToolBridge: true,
    sessionPersistence: false,
  }),
  'grok-build': descriptor({
    id: 'grok-build', label: 'Grok Build', transport: 'acp', command: 'grok', args: ['--no-auto-update', 'agent', 'stdio'], versionArgs: ['version'], envOverride: 'CUPPET_GROK_BIN',
    desktopToolBridge: true,
    loginHint: 'Run `grok login` in Terminal once, then retry.',
    cleanupSessions: deleteGrokSessions,
    cleanupRequiresProcessExit: true,
    authentication: {
      methods: [
        { id: 'xai.api_key', requiresEnv: 'XAI_API_KEY' },
        { id: 'cached_token' },
        { id: 'grok.com', interactive: true },
      ],
      meta: { headless: true },
    },
  }),
  'github-copilot': descriptor({
    id: 'github-copilot', label: 'GitHub Copilot', transport: 'acp', command: 'copilot', args: ['--acp', '--stdio', '--no-auto-update', '--disable-builtin-mcps', '--allow-all-tools'], versionArgs: ['--version'], envOverride: 'CUPPET_COPILOT_BIN',
    loginHint: 'Run `copilot` in Terminal once and complete GitHub sign-in, then retry.',
    mcpToolBridge: true,
    mcpConfigArg: '--additional-mcp-config',
    resolveRuntime: resolveCopilotAcpRuntime,
    cleanupSessions: deleteCopilotSessions,
    // Copilot ACP can frame ordinary assistant text as extremely small chunks with
    // transport whitespace around each fragment. It can also emit pre-tool planning
    // through agent_message_chunk rather than agent_thought_chunk. Reassemble framing
    // artifacts, but do not render unclassified text as the live final answer until
    // Cuppet knows whether a tool call follows.
    textStream: { framing: 'tokenized-whitespace', preview: 'defer-unclassified' },
    // Copilot CLI 1.0.84-1 can resolve session/prompt with end_turn while an attached
    // async shell is still running, then autonomously emit more tool calls/text 12+
    // seconds later. Keep this provider quirk declarative instead of hard-coding
    // Copilot identity in the shared ACP transport.
    turnCompletion: {
      afterEndTurn: {
        toolInputModes: ['async'],
        firstActivityWaitMs: 20_000,
        toolActivityWaitMs: 20_000,
        quietPeriodMs: 1_500,
        maxWaitMs: 120_000,
      },
    },
  }),
  'mistral-vibe': descriptor({
    id: 'mistral-vibe', label: 'Mistral Vibe', transport: 'acp', command: 'vibe-acp', args: [], versionArgs: ['--version'], envOverride: 'CUPPET_VIBE_BIN',
    desktopToolBridge: true,
    loginHint: 'Run `vibe --setup` in Terminal once and complete Mistral sign-in/setup, then retry.',
    environment: inherited => ({ ...inherited, VIBE_SESSION_LOGGING: '{"enabled":false}', VIBE_SESSION_LOGGING__ENABLED: 'false', VIBE_SESSION_LOGGING__GENERATE_TITLES: 'false' }),
  }),
  kiro: descriptor({
    id: 'kiro', label: 'Kiro', transport: 'acp', command: 'kiro-cli', args: ['acp', '--agent-engine=v3'], versionArgs: ['--version'], envOverride: 'CUPPET_KIRO_BIN',
    mcpToolBridge: true,
    mcpPermissionIdentity: kiroMcpPermissionIdentity,
    rateLimitNotifications: Object.freeze(['_kiro/error/rate_limit', '_kiro.dev/error/rate_limit']),
    loginHint: 'Run `kiro-cli` in Terminal once and complete sign-in, then retry.',
    cleanupSessions: deleteKiroSessions,
    cleanupRequiresProcessExit: true,
    // V3 can publish the model config after session/new and uses native ACP options.
    // V2 sends models in session/new and exposes effort through its command extension.
    initialModelOptionsTimeoutMs: initialized => kiroAcpExtensionMethods(initialized) ? 10_000 : 0,
    supportsSessionCommandSettings: initialized => !kiroAcpExtensionMethods(initialized),
    sessionDeleteMethod: initialized => kiroAcpExtensionMethods(initialized)?.includes('_kiro/session/delete') ? '_kiro/session/delete' : null,
    promptMeta: initialized => kiroAcpExtensionMethods(initialized) ? { kiro: { contextBreakdown: 'summary' } } : null,
    promptToolInstructions: kiroPromptToolInstructions,
    prepareNativeMaskMode: prepareKiroMaskMode,
    nativeMaskMode: kiroMaskMode,
    sessionCommandSettings: [
      {
        id: 'effort',
        label: 'Effort',
        category: 'thought_level',
        command: 'effort',
        optionsMethod: '_kiro.dev/commands/options',
        executeMethod: '_kiro.dev/commands/execute',
      },
    ],
    // Kiro follows the standard ACP PromptRequest `prompt` field. Do not override
    // the shared protocol shape here; older documentation used `content`, but the
    // live agent rejects/hangs on that legacy field.
  }),
  antigravity: descriptor({
    id: 'antigravity', label: 'Google Antigravity', transport: 'managed-acp', command: 'agy', args: [], versionArgs: ['--version'], envOverride: 'CUPPET_ANTIGRAVITY_BIN',
    loginHint: 'Complete Google Antigravity sign-in when Cuppet opens the authentication flow, then retry.',
  }),
});

export function kiroAcpExtensionMethods(initialized) {
  const methods = initialized?.agentCapabilities?._meta?.kiro?.extensionMethods;
  return Array.isArray(methods) ? methods : null;
}

function kiroMcpPermissionIdentity(params, initialized) {
  const meta = params?._meta;
  if (!kiroAcpExtensionMethods(initialized)) return meta?.mcpToolIdentity;
  const tool = meta?.kiro?.mcpTool;
  return tool?.version === 1 ? tool.identity : null;
}

function kiroPromptToolInstructions(initialized, toolSession) {
  if (!kiroAcpExtensionMethods(initialized)) return '';
  if (nativeMaskingFor('kiro')) return '';
  const catalog = toolSession?.toolCatalog?.();
  if (!catalog?.toolNames.length) return '';
  return [
    'These are the Cuppet MCP resource IDs for this Kiro session.',
    'If a tool must be loaded on demand, use its exact ID from this list. Invoke available tools by their advertised names.',
    ...catalog.toolNames.map((name) => `tool::${catalog.serverName}::${name}`),
  ].join('\n');
}

export function localCliDescriptor(value) {
  const item = DESCRIPTORS[String(value ?? '').trim().toLowerCase()];
  return item ? cloneDescriptor(item) : null;
}

export function isLocalCliProvider(value) { return Boolean(localCliDescriptor(value)); }
export function localCliProviderIDs() { return Object.keys(DESCRIPTORS); }

function descriptor(value) {
  const copy = {
    ...value,
    args: Object.freeze([...value.args]),
    versionArgs: Object.freeze([...value.versionArgs]),
    ...(value.sessionMeta ? { sessionMeta: freezeValue(cloneValue(value.sessionMeta)) } : {}),
    ...(value.authentication ? { authentication: freezeValue(cloneValue(value.authentication)) } : {}),
    ...(value.clientCapabilities ? { clientCapabilities: freezeValue(cloneValue(value.clientCapabilities)) } : {}),
    ...(value.textStream ? { textStream: freezeValue(cloneValue(value.textStream)) } : {}),
    ...(value.turnCompletion ? { turnCompletion: freezeValue(cloneValue(value.turnCompletion)) } : {}),
    ...(value.requiredSessionSettings ? { requiredSessionSettings: freezeValue(cloneValue(value.requiredSessionSettings)) } : {}),
    ...(value.sessionCommandSettings ? { sessionCommandSettings: freezeValue(cloneValue(value.sessionCommandSettings)) } : {}),
  };
  return Object.freeze(copy);
}
function cloneDescriptor(item) {
  return {
    ...item,
    args: [...item.args],
    versionArgs: [...item.versionArgs],
    ...(item.sessionMeta ? { sessionMeta: cloneValue(item.sessionMeta) } : {}),
    ...(item.authentication ? { authentication: cloneValue(item.authentication) } : {}),
    ...(item.clientCapabilities ? { clientCapabilities: cloneValue(item.clientCapabilities) } : {}),
    ...(item.textStream ? { textStream: cloneValue(item.textStream) } : {}),
    ...(item.turnCompletion ? { turnCompletion: cloneValue(item.turnCompletion) } : {}),
    ...(item.requiredSessionSettings ? { requiredSessionSettings: cloneValue(item.requiredSessionSettings) } : {}),
    ...(item.sessionCommandSettings ? { sessionCommandSettings: cloneValue(item.sessionCommandSettings) } : {}),
  };
}
function cloneValue(value) {
  if (Array.isArray(value)) return value.map(cloneValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cloneValue(item)]));
}
function freezeValue(value) {
  if (!value || typeof value !== 'object') return value;
  for (const item of Object.values(value)) freezeValue(item);
  return Object.freeze(value);
}

function openCodeAcpEnvironment(inherited = process.env) {
  return {
    ...inherited,
    OPENCODE_DISABLE_AUTOUPDATE: '1',
  };
}
