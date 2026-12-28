export type JobStatus = 'pending' | 'running' | 'completed' | 'error' | 'timeout' | 'cancelled';
export type JobType = 'cross_verify' | 'ask' | 'image';
export type AgentName = 'claude' | 'antigravity';
export type CallerName = 'claude' | 'antigravity' | 'user';
export type Verdict = 'PASS' | 'ISSUES' | 'INCONCLUSIVE';
export type Severity = 'critical' | 'high' | 'medium' | 'low';

export interface VerdictIssue {
  severity: Severity;
  file: string;
  line: number;
  description: string;
  evidence: string;
}

export interface VerdictOutput {
  verdict: Verdict;
  summary: string;
  issues: VerdictIssue[];
}

export interface DeniedAction {
  action?: string;
  display_name?: string;
  tool_name?: string;
  [k: string]: unknown;
}

export interface ContextInfo {
  contextWindow: number | null;
  inputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
  usedContextTokens: number | null;
  lastStepOnly: boolean;
  fileSizes: Array<{ name: string; bytes: number; estimatedTokens: number }>;
  unavailableReason?: string;
  billedToApiKey?: boolean;
}

export interface LimitWindow {
  utilizationPct: number | null;
  resetsAt: string | null;
  status: 'ok' | 'warning' | 'disabled' | 'unavailable';
  rawLabel?: string;
}

export interface AgentRateLimits {
  agent: AgentName;
  fiveHour: LimitWindow | null;
  weekly: LimitWindow | null;
  secondaryGroup?: {
    name: string;
    fiveHour: LimitWindow | null;
    weekly: LimitWindow | null;
  } | null;
  updatedAt: string;
  source: string;
}

export interface AgyIsolationState {
  currentVersion: string | null;
  verifiedVersion: string | null;
  verifiedAt: string | null;
  isVerified: boolean;
  lastError: string | null;
}

export interface Routing {
  auto: true;
  difficulty: 'simple' | 'normal' | 'hard';
  reasons: string[];
  effort: string;
  attempts: Array<{ model: string; effort: string; verdict: Verdict | null; status: JobStatus; tokens: number }>;
}

export interface Job {
  id: string;
  caller: CallerName;
  target: AgentName;
  source: 'api' | 'mcp' | 'ui';
  type: JobType;
  model: string;
  status: JobStatus;
  cwd: string;
  prompt: string;
  claim: string | null;
  original_request?: string | null;
  files: string[];
  diff_present: boolean;
  diff_text: string | null;
  response_text: string | null;
  structured_output: VerdictOutput | null;
  verdict: Verdict | null;
  denied_actions: DeniedAction[] | null;
  usage: Record<string, unknown> | null;
  /** Equivalent at public API prices, not money charged. */
  cost_usd: number | null;
  context_info: ContextInfo | null;
  hashes_ok: boolean | null;
  routing: Routing | null;
  error: string | null;
  duration_ms: number | null;
  pid: number | null;
  output_image_path: string | null;
  image_meta: {
    format: 'png' | 'jpeg' | 'webp';
    mime: string;
    bytes: number;
    width: number | null;
    height: number | null;
    aspect: '1:1' | '16:9' | '9:16' | '4:3' | '3:4';
    filename?: string;
    origin?: 'gemini-web';
  } | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface SavedSettings {
  claudeVerifyModel: string;
  claudeAskModel: string;
  agyVerifyModel: string;
  agyAskModel: string;
  agyImageModel: string;
  claudeAuth: 'account' | 'apiKey';
  timeoutSec: number;
  maxConcurrency: number;
}

export interface StatusInfo {
  ok: boolean;
  host: string;
  port: number;
  defaults: {
    claudeModel: string;
    agyModel: string;
    timeoutSec: number;
  };
  settings: SavedSettings;
  models: {
    claude: string[];
    antigravity: string[];
  };
  agents: {
    claude: { path: string | null };
    antigravity: { path: string | null };
  };
  recentCwds: string[];
  rateLimits: Partial<Record<AgentName, AgentRateLimits>>;
  agyIsolation: AgyIsolationState;
  stats: {
    maxConcurrency: number;
    activeCount: number;
    activeAgyCount: number;
    pendingCount: number;
  };
}

export interface ConsumptionData {
  days: number;
  rateLimits: Partial<Record<AgentName, AgentRateLimits>>;
  byAgent: Record<string, { jobs: number; input: number; cacheRead: number; cacheWrite: number; output: number }>;
  byModel: Record<string, { agent: string; jobs: number; costUsd: number | null; input: number; cacheRead: number; cacheWrite: number; output: number }>;
  byDay: Array<{ day: string; claude: number; antigravity: number }>;
  cost: { totalUsd: number; jobs: number; pricesAsOf: string };
  topJobs: Array<{
    id: string;
    headline: string;
    target: string;
    model: string;
    costUsd: number | null;
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    created_at: string;
  }>;
}
