import type {Tier} from '../core/model-choice.mjs';

export type Language = 'system' | 'en' | 'zh';
export type Mode = 'observe' | 'balanced' | 'strict';
export type Policy = {
  root: string; mode: Mode; paused: boolean; language: Language;
  authorizeRepeat: boolean; authorizeRetryGuard: boolean; authorizeScope: boolean; authorizeInterrupt: boolean; authorizeTestIntegrity: boolean;
  allowed: string[]; forbidden: string[];
  repeat: number; failures: number; maxInterventions: number; cooldownSeconds: number;
  maxFiles: number; maxDeps: number; reserve: number; maxTokens: number;
  maxRequests: number; maxMinutes: number; dailyTokens: number; weeklyTokens: number;
};
export type Activity = {
  id: number; at: number; event: string; source: string; code: string; session: string; turn: string;
  details: Record<string, unknown>;
};
export type Usage = {total: number | null; input: number | null; cached: number | null; output: number | null; reasoning: number | null};
export type ReceiptUsage = Usage & {
  apiCost: {
    usd: number | null; uncachedUsd: number | null; cachedUsd: number | null; outputUsd: number | null;
    priced: number; assumed: number; unsupported: number; incomplete: number; noModel: number;
    groups: {model: string; long: boolean; inputRate: number; cacheRate: number; outputRate: number; requests: number; usd: number}[];
  };
  records: number; measured: number; uncached: number | null; paired: number;
  fieldsObserved: Record<keyof Usage, number>;
};
export type Quota = {pool: string; poolId: string; kind: string; used: number; minutes: number | null; reset: number | null;
  observedAt: number; forecast: {percentPerHour: number; minutesToReserve: number | null; observations: number} | null};
export type Approval = {id: number | string; method: string; command: string; cwd: string; reason: string; acceptable: boolean};
export type Finding = {code: string; path?: string; line?: number; value?: number; related?: string[]};
export type State = {
  policy: Policy; version: string; platform: string; locale: string; busy: boolean; healthy: boolean;
  cli: {path: string | null; version: string}; listener: {at: number; event: string} | null;
  install: {path: string; backup: string | null; version: string; events: string[]; tasks: boolean} | null;
  tasks: {id: string; at: number; event: string; tool?: string; status?: string; tier?: Tier; lastModel?: string; tools: number;
    repeats: number; failures: number; requests: number; tokens: number | null; missingUsage: number}[];
  codexUsage?: {pricing: {fallback: string; models: string[]; date: string}; today: ReceiptUsage; turns: Record<string, {
    usage: ReceiptUsage; end: {event: 'Stop' | 'Interrupt'; at: number} | null;
  }>};
  claudeInstall: State['install']; gravityInstall: State['install'];
  claudeTasks: State['tasks']; gravityTasks: State['tasks'];
  gravityHealthy: boolean; gravityListener: State['listener'];
  claudeHealthy: boolean; claudeListener: {at: number; event: string} | null;
  watch: boolean; scanError: string; otherProject: boolean; userHooks: boolean; savedFolder: string;
  checkpoint: {at: number; root: string; kind: 'folder' | 'git'; goal: string; criteria: string; dirty: string[]; count: number; partial: boolean;
    scope: {allowed: string[]; forbidden: string[]; maxFiles: number; maxDeps: number} | null} | null;
  check: {at: number; changed: string[]; addedDependencies: string[]; findings: Finding[]; count: number; partial: boolean; skipped: string[]; revision: string} | null;
  verification: {at: number; elapsed: number; code: number | null; signal: string | null; timedOut: boolean;
    truncated: boolean; failure: string; output: string; revision: string; stable: boolean} | null;
  acceptance: {at: number; revision: string; findings: number; verified: boolean} | null;
  recovery: {files: number; omitted: number} | null;
  evidence: {status: string; changed: number | null; findings: number | null; unresolved: number; partial: boolean | null;
    matchedCheck: boolean; checkExit: number | null; lastScan: number | null};
  events: Activity[]; totals: {source: string; event: string; code: string; count: number}[];
  latestHookUsage: {at: number; usage: Usage} | null;
  history: {turn: string; at: number; tokens: number; details: Usage}[];
  managed: {connected: boolean; connecting: boolean; active: boolean; windows: Quota[]; quotaAt: number | null; quotaError: string;
    selection: {model: string | null; reason: string; tier?: Tier} | null;
    models: {id: string; label: string}[]; thread: string | null; turn: string | null; message: string;
    failure: string; usage: Usage | null; approvals: Approval[]; sessions: {id: string; model?: string; at: number}[]};
  log: {path: string; counts: Usage | null; error: string};
  resource: {pid: number | null; memory: number | null; at: number | null; error: string};
};
export type Translate = (en: string, zh: string) => string;
export type Act = <T = unknown>(name: string, input?: unknown, success?: string) => Promise<T | undefined>;

declare global {
  interface Window {
    bgent: {invoke: (name: string, input?: unknown) => Promise<{ok: true; result: unknown} | {ok: false; error: string}>};
  }
}

