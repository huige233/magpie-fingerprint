import type { Analysis, Challenge, Sample, Api } from '../vendor/lmfpd-sdk/index.js';
export type { Analysis, Challenge, Sample, Api };
export interface Model {
  id: string;
  name: string;
  provider: string;
  efforts: string[];
  nativeEndpoints: string[];
}
export interface Account {
  id: string;
  name: string;
  provider: string;
  pin?: string;
  remote?: boolean;
  remotePeer?: string;
  remoteDirect?: boolean;
}
export interface GroupMember {
  raw: string;
  modelId: string;
  name: string;
  provider: string;
  effort: string;
  served: boolean;
  isGroup: boolean;
  efforts: string[];
  nativeEndpoints: string[];
  cards: string[];
  accounts: Account[];
  reason?: string;
}
export interface RoutingGroup {
  id: string;
  modelId: string;
  kind: 'local' | 'remote';
  name: string;
  provider: string;
  note?: string;
  routing: string;
  served: boolean;
  efforts: string[];
  nativeEndpoints: string[];
  cards: string[];
  accounts: Account[];
  members: GroupMember[];
  activeMemberCount: number;
  totalMemberCount: number;
}
export interface Target {
  model: string;
  /** The account the samples are pinned to: Magpie's own name for it (its user, an email or a login), which routing rests and matches it by. */
  account?: string;
  /** Its name as the page listed it, when the catalog had it. */
  accountName?: string;
  /** True when intentionally probing a Magpie routing group entry directly. */
  isGroup?: boolean;
  /** Optional per-target reasoning effort override (e.g. from a routing group member spec). */
  effort?: string;
  /** Remote Magpie peer ID when direct remote-account pinning is active. */
  remotePeer?: string;
  /** True when a pinned remote-magpie account will be routed directly to its peer. */
  remoteDirect?: boolean;
}
export interface RunConfig {
  targets: Target[];
  /** The account every target is pinned to, and its name; absent in jobs saved before 0.2.2 and when the targets differ. */
  account?: string;
  accountName?: string;
  api: Api | 'auto';
  effort: string;
  serviceTier: 'default' | 'flex' | 'fast' | 'ultrafast';
  strict: boolean;
  targetParallel: number;
  sampleParallel: number;
  deadlineSeconds: number;
  /** Maximum automatic retries per challenge round when a sample fails or has insufficient numbers (0–3). */
  maxRetries?: number;
  /** History records names only; header values stay in the active run. */
  headerNames?: string[];
}
export type RunRequest = RunConfig & { headers?: Record<string, string> };
export interface Provenance {
  session: string;
  requestedModel: string;
  provider?: string;
  model?: string;
  account?: string;
  directPeer?: string;
  route?: unknown;
  routeError?: string;
  mismatch?: boolean;
  streamNormalization?: 'chat-done-after-stop';
}
export interface TargetResult {
  id: string;
  target: Target;
  api: Api;
  state: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  samples: Sample[];
  provenance: Provenance[];
  analysis: Analysis | null;
  error: string | null;
  retries?: number;
}
export interface Job {
  id: string;
  createdAt: string;
  finishedAt?: string;
  state: 'queued' | 'running' | 'completed' | 'cancelled' | 'failed' | 'interrupted';
  config: RunConfig;
  challenges: Challenge[];
  results: TargetResult[];
  bank: { builtAt: string; sdk: string };
  error?: string;
  demo?: boolean;
}
export type BankUpdate =
  { state: 'idle' | 'local' | 'current' | 'updated' } | { state: 'failed'; error: string };
export interface Bootstrap {
  version: string;
  demo: boolean;
  models: Model[];
  groups?: RoutingGroup[];
  accounts: Account[];
  jobs: Job[];
  bank: { builtAt: string; modelCount?: number } | null;
  bankStatus: { state: 'missing' | 'cached' | 'ready' };
  bankUpdate: BankUpdate;
  localBank: boolean;
  autoCheckBank: boolean;
  gateway: { url: string; reachable: boolean; error?: string };
}
export type BankCheckResponse = Pick<Bootstrap, 'bank' | 'bankStatus' | 'bankUpdate'> & {
  checkAgainInMs: number | null;
};
