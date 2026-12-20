export type Tier = 'simple' | 'writing' | 'coding' | 'complex';
type Model = {id: string};
export function taskTier(text: string): Tier;
export function clientModel(agent: 'claude-code' | 'antigravity', text: string, ids: string[]): string;
export function chooseModel(tier: Tier, models?: Model[]): {id: string; sampleUsd: number} | null;
export function planModel(text: string, models: Model[], previousModel?: string): {
  tier: Tier; id?: string; sampleUsd?: number; reason: 'continue' | 'price' | 'default';
  alternatives?: {id: string; sampleUsd: number}[];
};
