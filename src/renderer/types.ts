import type { RateLimitPause } from '../shared/runtime-contracts';

export type Project = {
  id: string;
  name: string;
  path?: string;
  branch?: string | null;
  branches?: string[];
  dirty?: boolean;
  missing?: boolean;
  lastOpenedAt?: number;
};

export type Message = {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant' | 'system' | string;
  content: string;
  attachments?: Attachment[];
  rateLimit?: RateLimitPause;
  status?: string;
  sequence?: number;
  createdAt?: number;
  updatedAt?: number;
};

export type MessageActivity = {
  sessionId: string;
  messageId: string;
  sequence: number;
  source: string;
  activity: Record<string, any>;
  createdAt?: number;
};

export type ToolExecution = {
  id: string;
  messageId?: string;
  updatedAt?: number;
  toolName?: string;
  status?: string;
  argumentsJson?: string;
  output?: string;
};

export type Session = {
  id: string;
  projectId?: string | null;
  title?: string;
  updatedAt?: number;
  lastStatus?: string;
  archivedAt?: number | null;
  deletedAt?: number | null;
  purgeAt?: number | null;
  messages: Message[];
  activities?: MessageActivity[];
  toolExecutions?: ToolExecution[];
  history?: { hasMore: boolean; beforeSequence: number | null };
};

export type Attachment = {
  name: string;
  mime?: string;
  size?: number;
  path?: string;
  dataUrl?: string;
  hasData?: boolean;
  text?: string;
  hasText?: boolean;
};

export type QueuedTurn = {
  id: string;
  sessionId: string;
  params: {
    text?: string;
    attachments?: Attachment[];
    [key: string]: unknown;
  };
  status?: string;
  error?: string | null;
  queuedAt: number;
  updatedAt?: number;
};

export type SearchResult = {
  sessionId: string;
  projectId?: string | null;
  title?: string;
  kind?: 'session' | 'message' | string;
  role?: string;
  sequence?: number;
  snippet?: string;
  itemId?: string;
  archivedAt?: number | null;
  deletedAt?: number | null;
};

export type CommandDefinition = {
  id: string;
  slash: string | null;
  aliases: string[];
  title?: string | null;
  description: string;
  scope: string;
  authority: string;
  paletteOnly: boolean;
  requiresSession: boolean;
  takesText: boolean;
};

export type CommandResult = {
  command?: boolean;
  id?: string;
  slash?: string | null;
  sessionId?: string | null;
  result?: Record<string, unknown> | string | boolean | null;
  presentation?: string;
  /** Set when the command failed: presentation then holds the error message. */
  error?: boolean;
};

export type ProviderPresetModel = {
  id: string;
  label?: string;
  description?: string;
};

export type ProviderPreset = {
  id: string;
  label?: string;
  name?: string;
  baseUrl?: string;
  model?: string;
  models?: ProviderPresetModel[];
  authType?: 'api-key' | 'chatgpt' | 'local-cli' | string;
  authLabel?: string;
  note?: string;
};

export type ProviderCustomModel = {
  providerID: string;
  modelID: string;
};

export type ProviderSettings = {
  providerID?: string;
  configured?: boolean;
  apiKeyConfigured?: boolean;
  credentialConfigured?: boolean;
  credentialMode?: 'api-key' | 'chatgpt' | string;
  authType?: string;
  requiresChatGPTAuth?: boolean;
  requiresLocalCli?: boolean;
  presetID?: string | null;
  presets?: ProviderPreset[];
  savedProviderIDs?: string[];
  customModels?: ProviderCustomModel[];
  customModelProbe?: { ok?: boolean; providerID?: string; modelID?: string; reply?: string };
  baseUrl?: string;
  primary?: { providerID?: string; modelID?: string; variant?: string | null } | null;
  secondary?: { providerID?: string; modelID?: string; variant?: string | null } | null;
  primaryEffort?: string | null;
  models?: Array<{ providerID?: string; modelID?: string; name?: string; variants?: string[] }>;
  catalog?: Array<{ id?: string; label?: string; integrationIds?: string[] }>;
  encryptionAvailable?: boolean;
  encryptionBackend?: string;
  encryptionUnavailableReason?: string;
};

export type PlanUsageWindow = {
  id: string;
  label: string;
  usedPercent: number;
  remainingPercent: number;
  windowDurationMins: number | null;
  resetsAt: number | null;
  resetDate?: string;
};

export type ProviderPlanUsage = {
  providerID: string;
  status: 'available' | 'unsupported' | 'signed-out' | 'unavailable' | 'error';
  planType: string | null;
  limits: Array<{
    id: string;
    label: string;
    windows: PlanUsageWindow[];
    detail?: string | null;
    credits: { unlimited: boolean; balance: string | null } | null;
  }>;
  fetchedAt: number | null;
  message: string;
};

export type TokenUsageBucket = {
  providerID: string;
  modelID: string;
  requests: number;
  trackedRequests: number;
  unreportedRequests: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens: number;
  reasoningTokens: number;
  firstRequestAt?: number | null;
  lastRequestAt?: number | null;
  firstTrackedAt?: number | null;
  lastTrackedAt?: number | null;
};

export type TokenUsageSummary = {
  version: number;
  requests: number;
  trackedRequests: number;
  unreportedRequests: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens: number;
  reasoningTokens: number;
  firstRequestAt?: number | null;
  lastRequestAt?: number | null;
  firstTrackedAt?: number | null;
  lastTrackedAt?: number | null;
  byModel: TokenUsageBucket[];
};

export type ProviderModelCatalog = {
  providerID: string;
  available: boolean;
  source: 'api' | 'acp' | 'cli' | 'codex' | 'none' | string;
  defaultModel?: string | null;
  configuredModel?: string | null;
  modelDependentSettings?: boolean;
  fetchedAt?: number;
  error?: string;
  reasoning?: {
    configId: string;
    currentValue?: string | null;
    options: Array<{ id: string; label?: string; description?: string }>;
  };
  models: Array<{
    id: string;
    label?: string;
    description?: string;
    context?: number;
    outputLimit?: number;
    isDefault?: boolean;
  }>;
};

export type CliAgentStatus = {
  providerID: string;
  label?: string;
  available: boolean;
  installed?: boolean;
  connected?: boolean;
  version?: string | null;
  action?: 'connect' | 'ready' | string;
  canAutoInstall?: boolean;
  loginHint?: string;
  message?: string;
  error?: string | null;
  missingAdapter?: string;
};

export type BrowserControlStatus = {
  id?: string;
  available?: boolean;
  running?: boolean;
  connected?: boolean;
  extensionConnected?: boolean;
  toolCount?: number;
  port?: number;
  message?: string;
};

export type McpServerState = 'disabled' | 'stopped' | 'starting' | 'ready' | 'error';

export type McpServerStatus = {
  id: string;
  name: string;
  state: McpServerState;
  message: string;
  toolCount: number;
  tools: Array<{ name: string; readOnly: boolean }>;
};

export type McpServer = {
  id: string;
  name: string;
  command: string;
  args: string[];
  enabled: boolean;
  /** Names only. Saved values are never sent to the renderer. */
  envKeys: string[];
  status: McpServerStatus | null;
};

export type McpSettings = {
  servers: McpServer[];
  limit: number;
  encryptionAvailable: boolean;
  encryptionUnavailableReason?: string;
};

export type McpImportResult = {
  settings: McpSettings;
  imported: string[];
  skipped: Array<{ name: string; reason: string }>;
};

export type CognitiveStatus = {
  orchestratorEnabled?: boolean;
  backgroundPaused?: boolean;
  tst?: { configured?: boolean; connected?: boolean };
};

export type RemoteDevice = {
  deviceId: string;
  name?: string;
  scopes?: string[];
};

export type RemoteInvite = {
  code?: string;
  expiresAt?: number;
  url?: string | null;
  role?: string;
};

export type RemoteStatus = {
  running?: boolean;
  starting?: boolean;
  connected?: boolean;
  deviceConnected?: boolean;
  activeDevice?: RemoteDevice | null;
  activeDevices?: RemoteDevice[];
  setup?: RemoteInvite | null;
};

export type { PermissionRequest } from '../shared/runtime-contracts';
import type { PermissionRequest } from '../shared/runtime-contracts';

export type QuestionRequest = {
  id: string;
  sessionId?: string;
  questions?: Array<{
    header?: string;
    question?: string;
    multiple?: boolean;
    options?: Array<{ label?: string; description?: string }>;
  }>;
};

// Additional projection events remain compatible while checked core contracts migrate.
export type RuntimeEvent = Record<string, any> & { type?: string; delta?: import('../shared/runtime-contracts').MessageDeltaEvent['delta']; seq?: import('../shared/runtime-contracts').MessageDeltaEvent['seq'] };

export type { CuppetApi } from './ipc-api';
import type { CuppetApi } from './ipc-api';

export type MemoryGraph = {
      available?: boolean;
      reason?: string;
      root?: string;
      graph?: { files?: number; modules?: number; symbols?: number; edges?: number; progress?: { discovered?: number; indexed?: number; skipped?: number; complete?: boolean } };
      files?: string[];
      editedFiles?: Array<{ path: string; tool?: string; updatedAt?: number; mutationId?: string | null; executionId?: string | null }>;
    };
export type ProjectDirectoryEntry = {
  name: string;
  /** Project-relative POSIX path. */
  path: string;
  /** `external` is a symlink whose target is outside the project; it can't be opened. */
  kind: 'directory' | 'file' | 'external';
  symlink?: boolean;
  /** Set when git ignores the entry. */
  ignored?: boolean;
};
/** Reply of `projects.listDirectory`: one page of entries starting at `offset`. `path` is '' for the project root. */
export type ProjectDirectoryListing = { path: string; entries: ProjectDirectoryEntry[]; offset?: number; total: number; truncated: boolean; gitAware: boolean };
/** Reply of `projects.searchFiles`: matching files, best first. */
export type ProjectFileSearch = { query: string; results: Array<{ path: string; name: string }>; total: number; truncated: boolean; gitAware: boolean };
/** Sent when watched folders change: the folders, and direct children, that changed. */
export type ProjectFilesChanged = { projectId: string; paths: string[] };
/** Reply of `projects.readFile`: the start of a file, an image data URL, or a binary marker. */
export type ProjectFilePreview = { path: string; size: number; modifiedAt: number; truncated: boolean; binary: boolean; content: string; imageDataUrl?: string };
/** Reply of `projects.gitDiff`: uncommitted working-tree or branch diff against base branch. */
export type ProjectGitDiff = {
  available: boolean;
  scope: 'uncommitted' | 'branch';
  branch: string;
  baseBranch: string;
  rawDiff: string;
  files: Array<{ path: string; status: 'modified' | 'added' | 'deleted' | 'renamed' }>;
  truncated: boolean;
  error: string | null;
};
/** A console error or warning captured from the Browser tab's page. */
export type BrowserConsoleEntry = {
  level: 'error' | 'warning';
  message: string;
  source?: string;
  line?: number;
  timestamp: number;
};
/** Why the Browser tab's page failed to load. `code` is a Chromium net error, or 'crashed'. */
export type BrowserPaneError = { code: number | string; description: string; url: string };
/** The Browser tab's page for one project, as reported by the main process. */
export type BrowserPaneState = {
  projectId: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  /** https, or http on this machine. */
  secure: boolean;
  error: BrowserPaneError | null;
  consoleErrors?: BrowserConsoleEntry[];
};
/** A screenshot of the Browser tab's page, as PNG data at device resolution. */
export type BrowserCapture = { projectId: string; url: string; title: string; dataUrl: string; width: number; height: number };
/** A still of the page, shown dimmed while a dialog covers the Browser tab. Sized in CSS pixels. */
export type BrowserCover = { projectId: string; dataUrl: string; width: number; height: number };
/** One of Cuppet's shortcuts pressed while the page had focus, to replay in the renderer. */
export type BrowserAppShortcut = { key: string; code: string; altKey: boolean; shiftKey: boolean; metaKey: boolean; ctrlKey: boolean };
/** A download from the Browser tab, saved in the Downloads folder. */
export type BrowserDownload = {
  id: string;
  projectId: string | null;
  filename: string;
  state: 'progressing' | 'completed' | 'cancelled' | 'failed';
  receivedBytes: number;
  totalBytes: number;
};
/** A web server listening on this machine. */
export type DevServer = { port: number; url: string; process: string; title: string };
export type EditedFile = { path: string; tool: string; updatedAt: number; mutationId: string | null; executionId: string | null; kind?: 'file' | 'batch' | 'barrier' };
/** A journaled edit that was undone, one entry per path. */
export type UndoneEdit = { path: string; tool: string; undoneAt: number; mutationId: string | null; executionId: string | null };
/** Reply of `sessions.editedFiles`: the session's mutation journal, one event per changed path. */
export type EditedFiles = { sessionId: string; projectId: string | null; files: EditedFile[]; undone?: UndoneEdit[] };

export type TerminalSession = {
  sessionId: string;
  projectId: string;
  cwd: string;
  shell: string;
  startedAt: number;
  /** False when the shell runs on plain pipes because no PTY could be created. */
  pty?: boolean;
};

export type TerminalEvent = {
  sessionId: string;
  projectId: string;
  type: 'output' | 'exit' | 'error';
  stream?: 'stdout' | 'stderr';
  data?: string;
  code?: number | null;
  signal?: string | null;
  message?: string;
};


export type SandboxStatus = {
  available: boolean;
  driverName: string;
  platform: string;
  networkIsolation: boolean;
  credentialProtection: boolean;
};

declare global { interface Window { cuppet: CuppetApi } }

export {};

export type DesktopActivity = { sessionId: string; appName: string; observeOnly: boolean };
export type DesktopStatus = {
  ready: boolean;
  enabled: boolean;
  sharing: string;
  activity: DesktopActivity | null;
  accessibility?: boolean;
  screen?: boolean;
  images: boolean;
};
export type DesktopChoice = { selection: string; index: number; mode: string; screenshots: boolean; label: string };
