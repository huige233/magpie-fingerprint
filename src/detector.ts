import {
  generateChallenges,
  requestSample,
  type Detector,
  type DetectConfig,
  type Sample,
} from '../vendor/lmfpd-sdk/index.js';
import type {
  Account,
  Api,
  Challenge,
  Job,
  Model,
  RoutingGroup,
  RunConfig,
  Target,
  TargetResult,
} from './types.js';

const APIS: Api[] = ['responses', 'chat_completions', 'messages'];
const SDK_VERSION = '0.2.0';
export const MAX_TARGETS = 96;
export const MAX_TARGET_PARALLEL = 32;
export const MAX_RETRIES = 3;

type SampleRequest = (
  config: DetectConfig,
  challenge: Challenge,
  signal?: AbortSignal,
) => Promise<Sample>;

export interface RunDeps {
  detector: Detector;
  signal: AbortSignal;
  /** Optional per-target signal linked to job signal so individual targets can be cancelled. */
  targetSignal?: (result: TargetResult) => AbortSignal;
  sampleEndpoint: (result: TargetResult, index: number) => { baseUrl: string; apiKey: string };
  onUpdate: () => void | Promise<void>;
  /** Test hook; production uses the SDK requestSample implementation. */
  sample?: SampleRequest;
  /** Wait for proxy route/provenance collection after a sample response. */
  afterSample?: (result: TargetResult, index: number) => void | Promise<void>;
  /** Retry delay override for deterministic tests (ms). */
  retryDelayMs?: number;
}

function fail(message: string): never {
  throw new Error(message);
}

export function isSampleInsufficient(
  sample: Sample,
  challenge: Challenge,
  strict: boolean,
): boolean {
  if (sample.state === 'failed' || sample.state === 'truncated') return true;
  if (strict && sample.state !== 'complete') return true;
  const minRequired = Math.max(80, Math.ceil(0.55 * challenge.expected_count));
  return sample.count < minRequired;
}

function sampleRank(sample: Sample): number {
  if (sample.state === 'complete') return 3;
  if (sample.state === 'truncated') return 2;
  if (sample.state === 'failed') return 1;
  return 0;
}

function pickBetterSample(prev: Sample, next: Sample): Sample {
  const diff = sampleRank(next) - sampleRank(prev);
  if (diff > 0) return next;
  if (diff < 0) return prev;
  return next.count >= prev.count ? next : prev;
}

/**
 * Interleaves execution order round-robin by provider so one slow provider
 * does not saturate all parallel worker slots, while keeping job.results
 * in the user's selected display order.
 */
export function interleaveIndexes(results: TargetResult[]): number[] {
  const buckets = new Map<string, number[]>();
  for (let i = 0; i < results.length; i++) {
    const provider = results[i].target.model.split('/')[0] || '';
    const arr = buckets.get(provider);
    if (arr) arr.push(i);
    else buckets.set(provider, [i]);
  }
  const order: number[] = [];
  const queues = [...buckets.values()];
  let remaining = true;
  while (remaining) {
    remaining = false;
    for (const q of queues) {
      if (q.length > 0) {
        order.push(q.shift()!);
        if (q.length > 0) remaining = true;
      }
    }
  }
  return order;
}

function validate(config: RunConfig, models: Model[], groups: RoutingGroup[] = []): void {
  if (!Array.isArray(config.targets) || config.targets.length < 1 || config.targets.length > MAX_TARGETS)
    fail(`targets must contain 1 to ${MAX_TARGETS} items`);
  const keys = config.targets.map(
    (target) => `${target.model}\0${target.account ?? ''}\0${target.effort ?? ''}`,
  );
  if (new Set(keys).size !== keys.length) fail('duplicate targets are not allowed');
  if (
    !Number.isInteger(config.targetParallel) ||
    config.targetParallel < 1 ||
    config.targetParallel > MAX_TARGET_PARALLEL
  )
    fail(`targetParallel must be 1 to ${MAX_TARGET_PARALLEL}`);
  if (
    !Number.isInteger(config.sampleParallel) ||
    config.sampleParallel < 1 ||
    config.sampleParallel > 3
  )
    fail('sampleParallel must be 1 to 3');
  if (
    !Number.isFinite(config.deadlineSeconds) ||
    config.deadlineSeconds < 10 ||
    config.deadlineSeconds > 900
  )
    fail('deadlineSeconds must be 10 to 900');
  if (
    config.maxRetries !== undefined &&
    (!Number.isInteger(config.maxRetries) || config.maxRetries < 0 || config.maxRetries > MAX_RETRIES)
  )
    fail(`maxRetries must be 0 to ${MAX_RETRIES}`);
  if (typeof config.effort !== 'string' || config.effort.length > 64)
    fail('effort must be at most 64 characters');
  if (typeof config.strict !== 'boolean') fail('strict must be boolean');
  if (!['default', 'flex', 'fast', 'ultrafast'].includes(config.serviceTier))
    fail('unknown service tier');
  if (!['auto', ...APIS].includes(config.api)) fail('unknown API');
  if (
    config.account !== undefined &&
    (typeof config.account !== 'string' || config.account.length > 256)
  )
    fail('account must be at most 256 characters');
  for (const target of config.targets) {
    if (typeof target.model !== 'string' || !target.model.trim()) fail('target model must be text');
    if (
      target.account !== undefined &&
      (typeof target.account !== 'string' || target.account.length > 256)
    )
      fail('account must be at most 256 characters');
    if (
      target.effort !== undefined &&
      (typeof target.effort !== 'string' || target.effort.length > 64)
    )
      fail('target effort must be at most 64 characters');
    if (target.isGroup) {
      const group = groups.find((candidate) => candidate.modelId === target.model && candidate.served);
      if (!group) fail(`unknown routing group: ${target.model}`);
    } else {
      const model = models.find((candidate) => candidate.id === target.model);
      if (!model) fail(`unknown model: ${target.model}`);
    }
  }
}

function chooseApi(configured: RunConfig['api'], nativeEndpoints: string[]): Api {
  if (configured !== 'auto') return configured;
  const endpoints = (nativeEndpoints ?? []).map((value) => value.toLowerCase());
  for (const api of APIS) {
    if (
      endpoints.some(
        (endpoint) =>
          endpoint === api ||
          endpoint.includes(`/${api === 'chat_completions' ? 'chat/completions' : api}`) ||
          endpoint.includes(api),
      )
    )
      return api;
  }
  return 'chat_completions';
}

function queuedSample(challenge: Challenge): Sample {
  return {
    state: 'queued',
    text: '',
    raw_text: '',
    count: 0,
    expected_count: challenge.expected_count,
    first_byte_ms: null,
    response_model: null,
    response_id: null,
    error: null,
  };
}

/**
 * A target as the job keeps it: the account named (its own, else the
 * config's) as Magpie names it, by the catalog's id when the name matches
 * one of the model's provider's (or routing group's card's) accounts by id,
 * pin, or uniquely by its name, and that account's name beside it.
 */
function pinned(
  target: Target,
  fallback: string | undefined,
  provider: string,
  cards: string[],
  accounts: Account[],
): Target {
  const named = target.account || fallback;
  const base: Target = {
    model: target.model,
    ...(target.isGroup ? { isGroup: true } : {}),
    ...(target.effort ? { effort: target.effort } : {}),
  };
  if (!named) return base;
  const providerSet = new Set([provider, ...cards]);
  const mine = accounts.filter((a) => providerSet.has(a.provider));
  const byName = mine.filter((a) => a.name === named);
  const hit =
    mine.find((a) => a.id.toLowerCase() === named.toLowerCase()) ??
    mine.find((a) => a.pin && a.pin.toLowerCase() === named.toLowerCase()) ??
    (byName.length === 1 ? byName[0] : undefined);
  return {
    ...base,
    account: hit?.id ?? named,
    ...(hit ? { accountName: hit.name } : {}),
    ...(hit?.remotePeer ? { remotePeer: hit.remotePeer } : {}),
    ...(hit?.remoteDirect ? { remoteDirect: true } : {}),
  };
}

export function createJob(
  config: RunConfig,
  models: Model[],
  builtAt: string,
  accounts: Account[] = [],
  groups: RoutingGroup[] = [],
): Job {
  validate(config, models, groups);
  const targets: Target[] = config.targets.map((target) => {
    if (target.isGroup) {
      const group = groups.find((candidate) => candidate.modelId === target.model)!;
      return pinned(target, config.account, group.provider, group.cards, accounts);
    }
    const model = models.find((candidate) => candidate.id === target.model)!;
    return pinned(target, config.account, model.provider, [], accounts);
  });
  const keys = targets.map(
    (target) => `${target.model}\0${target.account ?? ''}\0${target.effort ?? ''}`,
  );
  if (new Set(keys).size !== keys.length) fail('duplicate targets are not allowed');
  // the account every target is pinned to, for a reader of the job file
  // that asks which seat it measured (plugins#615)
  const one =
    targets[0].account !== undefined && targets.every((t) => t.account === targets[0].account)
      ? targets[0]
      : undefined;
  const normalizedConfig: RunConfig = {
    targets,
    ...(one
      ? { account: one.account, ...(one.accountName ? { accountName: one.accountName } : {}) }
      : {}),
    api: config.api,
    effort: config.effort,
    serviceTier: config.serviceTier,
    strict: config.strict,
    targetParallel: config.targetParallel,
    sampleParallel: config.sampleParallel,
    deadlineSeconds: config.deadlineSeconds,
    ...(config.maxRetries && config.maxRetries > 0 ? { maxRetries: config.maxRetries } : {}),
  };
  const challenges = generateChallenges(3);
  const results: TargetResult[] = normalizedConfig.targets.map((target, index) => {
    const nativeEndpoints = target.isGroup
      ? groups.find((candidate) => candidate.modelId === target.model)?.nativeEndpoints ?? []
      : models.find((candidate) => candidate.id === target.model)?.nativeEndpoints ?? [];
    return {
      id: `target-${index + 1}-${crypto.randomUUID()}`,
      target,
      api: chooseApi(config.api, nativeEndpoints),
      state: 'queued',
      samples: challenges.map(queuedSample),
      provenance: challenges.map(() => ({ session: '', requestedModel: target.model })),
      analysis: null,
      error: null,
    };
  });
  return {
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    state: 'queued',
    config: normalizedConfig,
    challenges,
    results,
    bank: { builtAt, sdk: SDK_VERSION },
  };
}

function cancelledSample(
  challenge: Challenge,
  message = 'Cancelled. This round was not scored.',
): Sample {
  return { ...queuedSample(challenge), state: 'cancelled', error: message };
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function update(deps: RunDeps): Promise<void> {
  await deps.onUpdate();
}

export async function runJob(job: Job, deps: RunDeps): Promise<void> {
  job.state = 'running';
  await update(deps);
  const sampleFn = deps.sample ?? ((config, challenge) => requestSample(config, challenge));
  const maxRetries = Math.max(0, Math.min(MAX_RETRIES, job.config.maxRetries ?? 0));
  const runOrder = interleaveIndexes(job.results);
  let cursor = 0;

  const targetWorker = async () => {
    while (true) {
      const orderIdx = cursor++;
      if (orderIdx >= runOrder.length) return;
      const result = job.results[runOrder[orderIdx]];
      const signal = deps.targetSignal ? deps.targetSignal(result) : deps.signal;
      if (signal.aborted) {
        result.samples = job.challenges.map((c) => cancelledSample(c));
        result.state = 'cancelled';
        result.error =
          signal.reason instanceof Error
            ? signal.reason.message
            : 'Cancelled. This round was not scored.';
        await update(deps);
        continue;
      }

      result.state = 'running';
      await update(deps);
      let sampleCursor = 0;

      const sampleWorker = async () => {
        while (true) {
          const sampleIndex = sampleCursor++;
          if (sampleIndex >= job.challenges.length) return;
          const challenge = job.challenges[sampleIndex];
          if (signal.aborted) {
            result.samples[sampleIndex] = cancelledSample(challenge);
            await update(deps);
            continue;
          }

          let bestSample: Sample | null = null;
          for (let attempt = 0; attempt <= maxRetries; attempt++) {
            if (signal.aborted) {
              result.samples[sampleIndex] = cancelledSample(challenge);
              await update(deps);
              break;
            }
            if (attempt > 0) {
              result.retries = (result.retries ?? 0) + 1;
              await abortableSleep(deps.retryDelayMs ?? 400 * attempt, signal);
              if (signal.aborted) {
                result.samples[sampleIndex] = cancelledSample(challenge);
                await update(deps);
                break;
              }
            }
            try {
              // Credentials and the proxy route are scoped to each target/challenge.
              const endpoint = deps.sampleEndpoint(result, sampleIndex);
              const baseConfig: DetectConfig = {
                baseUrl: endpoint.baseUrl,
                apiKey: endpoint.apiKey,
                model: result.target.model,
                api: result.api,
                effort: result.target.effort || job.config.effort,
                serviceTier: job.config.serviceTier,
                strict: job.config.strict,
                count: 3,
                parallel: 1,
                stream: true,
              };
              result.samples[sampleIndex] = { ...queuedSample(challenge), state: 'waiting' };
              await update(deps);
              const sample = await sampleFn(baseConfig, challenge, signal);
              if (deps.afterSample) await deps.afterSample(result, sampleIndex);
              if (signal.aborted) {
                result.samples[sampleIndex] = cancelledSample(challenge);
                await update(deps);
                break;
              }
              bestSample = bestSample ? pickBetterSample(bestSample, sample) : sample;
              result.samples[sampleIndex] = bestSample;
              await update(deps);
              const hasMismatch = Boolean(!result.target.isGroup && result.provenance[sampleIndex]?.mismatch);
              if (hasMismatch || !isSampleInsufficient(sample, challenge, job.config.strict)) {
                break;
              }
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              const failedSample: Sample = {
                ...queuedSample(challenge),
                state: signal.aborted ? 'cancelled' : 'failed',
                error: message,
              };
              if (signal.aborted) {
                result.samples[sampleIndex] = failedSample;
                result.error ??= message;
                await update(deps);
                break;
              }
              bestSample = bestSample ? pickBetterSample(bestSample, failedSample) : failedSample;
              result.samples[sampleIndex] = bestSample;
              if (attempt >= maxRetries) {
                result.error ??= message;
              }
              await update(deps);
            }
          }
        }
      };

      await Promise.all(
        Array.from(
          { length: Math.min(job.config.sampleParallel, job.challenges.length) },
          sampleWorker,
        ),
      );

      const cancelled = result.samples.some((sample) => sample.state === 'cancelled');
      const aborted = signal.aborted;
      const mismatch = !result.target.isGroup && result.provenance.some((item) => item.mismatch);
      const scoreable = result.samples.filter(
        (sample) =>
          sample.state === 'complete' || (!job.config.strict && sample.state === 'truncated'),
      );
      const strictInvalid =
        job.config.strict &&
        (result.samples.length !== 3 ||
          result.samples.some((sample) => sample.state !== 'complete'));
      if (!aborted && !cancelled && !mismatch && !strictInvalid && scoreable.length > 0) {
        result.analysis = deps.detector.analyze(
          scoreable.map((sample) => ({ text: sample.text, expected_count: sample.expected_count })),
          { strict: job.config.strict },
        );
        if (!result.samples.some((sample) => sample.state === 'failed')) {
          result.error = null;
        }
      } else if (aborted || cancelled) {
        result.error =
          signal.reason instanceof Error
            ? signal.reason.message
            : 'Cancelled. This round was not scored.';
      } else if (mismatch) {
        result.error =
          'Provider/model response does not match the requested target; result was not scored.';
      } else if (strictInvalid) {
        result.error = 'Strict mode requires three complete, untruncated samples.';
      }
      result.state =
        aborted || cancelled
          ? 'cancelled'
          : mismatch || result.samples.some((sample) => sample.state === 'failed') || strictInvalid
            ? 'failed'
            : 'completed';
      await update(deps);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(job.config.targetParallel, job.results.length) }, targetWorker),
  );
  job.finishedAt = new Date().toISOString();
  const allCancelled = job.results.every((result) => result.state === 'cancelled');
  if (deps.signal.aborted || allCancelled) {
    job.state = 'cancelled';
    if (deps.signal.aborted)
      job.error = deps.signal.reason instanceof Error ? deps.signal.reason.message : 'Cancelled';
  } else if (job.results.some((result) => result.state === 'failed')) {
    job.state = 'failed';
  } else {
    job.state = 'completed';
  }
  await update(deps);
}
