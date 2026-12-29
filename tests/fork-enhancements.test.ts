import { describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createJob, interleaveIndexes, runJob } from '../src/detector';
import { Gateway } from '../src/gateway';
import { startServer } from '../src/server';
import type { Model, RunConfig } from '../src/types';
import { cacheFixture } from './bank-fixture';

const validNumbers = Array.from({ length: 320 }, (_, i) => (i % 350) + 1).join(', ');

function sseSampleResponse(content: string, extraHeaders: Record<string, string> = {}) {
  const chunk = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
  return new Response(
    chunk({ choices: [{ delta: { content } }] }) +
      chunk({ choices: [{ delta: {}, finish_reason: 'stop' }] }) +
      'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream', ...extraHeaders } },
  );
}

describe('fork enhancements', () => {
  test('interleaves worker execution round-robin across providers while keeping display order', () => {
    const models: Model[] = [
      { id: 'alpha/m1', name: 'M1', provider: 'alpha', efforts: [], nativeEndpoints: [] },
      { id: 'alpha/m2', name: 'M2', provider: 'alpha', efforts: [], nativeEndpoints: [] },
      { id: 'beta/m3', name: 'M3', provider: 'beta', efforts: [], nativeEndpoints: [] },
      { id: 'gamma/m4', name: 'M4', provider: 'gamma', efforts: [], nativeEndpoints: [] },
    ];
    const job = createJob(
      {
        targets: [
          { model: 'alpha/m1' },
          { model: 'alpha/m2' },
          { model: 'beta/m3' },
          { model: 'gamma/m4' },
        ],
        api: 'auto',
        effort: '',
        serviceTier: 'default',
        strict: false,
        targetParallel: 4,
        sampleParallel: 3,
        deadlineSeconds: 30,
      },
      models,
      '2026-01-01',
    );
    expect(job.results.map((r) => r.target.model)).toEqual([
      'alpha/m1',
      'alpha/m2',
      'beta/m3',
      'gamma/m4',
    ]);
    const order = interleaveIndexes(job.results);
    expect(order.map((i) => job.results[i].target.model)).toEqual([
      'alpha/m1',
      'beta/m3',
      'gamma/m4',
      'alpha/m2',
    ]);
  });

  test('auto-retries only insufficient or failed rounds when maxRetries > 0', async () => {
    const model: Model = {
      id: 'vendor/model',
      name: 'Model',
      provider: 'vendor',
      efforts: [],
      nativeEndpoints: ['/v1/chat/completions'],
    };
    const cfg: RunConfig = {
      targets: [{ model: model.id }],
      api: 'chat_completions',
      effort: '',
      serviceTier: 'default',
      strict: false,
      targetParallel: 1,
      sampleParallel: 1,
      deadlineSeconds: 30,
      maxRetries: 2,
    };
    const job = createJob(cfg, [model], '2026-01-01');
    const callsPerChallenge = new Map<string, number>();

    await runJob(job, {
      detector: {
        analyze: (outputs: unknown[]) => ({ decision: 'scored', used_outputs: outputs.length }) as never,
      } as never,
      signal: new AbortController().signal,
      sampleEndpoint: () => ({ baseUrl: 'https://proxy.test', apiKey: 'secret' }),
      retryDelayMs: 1,
      sample: async (_cfg, challenge) => {
        const n = (callsPerChallenge.get(challenge.id) ?? 0) + 1;
        callsPerChallenge.set(challenge.id, n);
        // First challenge returns insufficient numbers on attempt 1, full on attempt 2.
        if (challenge.id === job.challenges[0].id && n === 1) {
          return {
            state: 'truncated',
            text: '1, 2, 3',
            raw_text: '1, 2, 3',
            count: 3,
            expected_count: challenge.expected_count,
            first_byte_ms: 10,
            response_model: model.id,
            response_id: 'r1',
            error: null,
          };
        }
        return {
          state: 'complete',
          text: validNumbers,
          raw_text: validNumbers,
          count: 320,
          expected_count: challenge.expected_count,
          first_byte_ms: 10,
          response_model: model.id,
          response_id: `r-${n}`,
          error: null,
        };
      },
      onUpdate: () => {},
    });

    expect(callsPerChallenge.get(job.challenges[0].id)).toBe(2);
    expect(callsPerChallenge.get(job.challenges[1].id)).toBe(1);
    expect(callsPerChallenge.get(job.challenges[2].id)).toBe(1);
    expect(job.results[0].retries).toBe(1);
    expect(job.results[0].state).toBe('completed');
    expect(job.results[0].samples[0].count).toBe(320);
    expect(job.state).toBe('completed');
  });

  test('discovers local/remote routing groups and directly routes pinned remote-magpie accounts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fingerprint-fork-remote-'));
    const configDir = join(dir, 'magpie-config');
    const dataDir = join(configDir, 'fingerprint');
    const uiDir = join(dir, 'ui');
    const remoteRequests: { model: string; account: string; auth: string }[] = [];
    let localSampleHits = 0;

    const remotePeer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/v1/magpie/accounts') {
          return Response.json({
            data: [
              { provider: 'codex', id: 'acct-enabled', user: 'alice@example.com', alias: 'Alice', on: true },
              { provider: 'codex', id: 'acct-disabled', user: 'bob@example.com', alias: 'Bob', on: false },
            ],
          });
        }
        if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
          const body = (await req.json()) as { model: string };
          remoteRequests.push({
            model: body.model,
            account: req.headers.get('x-magpie-account') || '',
            auth: req.headers.get('authorization') || '',
          });
          return sseSampleResponse(validNumbers, {
            'X-Magpie-Provider': 'codex',
            'X-Magpie-Model': 'codex/gpt-6.3-astra',
            'X-Magpie-Account': 'acct-enabled',
          });
        }
        if (url.pathname === '/v1/magpie/route') {
          return Response.json({ route: { model: 'codex/gpt-6.3-astra', account: 'acct-enabled' } });
        }
        return new Response('not found', { status: 404 });
      },
    });

    const localGateway = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/v1/models') {
          return Response.json({
            data: [
              { id: 'local/m1', display_name: 'Local M1', native_endpoints: ['/v1/chat/completions'] },
              { id: 'group/fast', display_name: 'Fast Group', native_endpoints: ['/v1/chat/completions'] },
              {
                id: 'peer-a/group/6.3astra',
                display_name: 'Astra Group',
                owned_by: 'peer-a',
                magpie_by: 'routing group',
                magpie_cards: ['peer-a/codex'],
                native_endpoints: ['/v1/chat/completions'],
              },
            ],
          });
        }
        if (url.pathname === '/v1/magpie/quotas' || url.pathname === '/v1/magpie/accounts') {
          return Response.json({ data: [] });
        }
        if (req.method === 'POST') {
          localSampleHits++;
          return new Response('should not hit local for pinned remote account', { status: 500 });
        }
        return Response.json({ data: [] });
      },
    });

    let service: Awaited<ReturnType<typeof startServer>> | undefined;
    try {
      await mkdir(configDir, { recursive: true });
      await mkdir(dataDir, { recursive: true });
      await mkdir(uiDir, { recursive: true });
      await writeFile(join(uiDir, 'index.html'), '<head></head>');
      await writeFile(join(dataDir, 'reference.bin'), cacheFixture());
      await writeFile(
        join(configDir, 'providers.json'),
        JSON.stringify({
          providers: [
            {
              id: 'peer-a',
              preset: 'remote-magpie',
              url: `http://127.0.0.1:${remotePeer.port}/v1`,
              key: 'remote-peer-secret-key',
            },
            { id: 'off-prov', disabled: true },
          ],
          groups: [
            {
              id: 'fast',
              name: 'Fast Local Group',
              routing: 'order',
              members: ['local/m1:high', 'off-prov/dead'],
            },
          ],
        }),
      );

      // Direct Gateway catalog check
      const gw = new Gateway(`http://127.0.0.1:${localGateway.port}`, '', configDir);
      const cat = await gw.catalog();
      expect(cat.models.map((m) => m.id)).toEqual(['local/m1']);
      expect(cat.accounts).toEqual([
        {
          id: 'acct-enabled',
          name: 'Alice',
          provider: 'peer-a/codex',
          pin: 'codex/acct-enabled',
          remote: true,
          remotePeer: 'peer-a',
          remoteDirect: true,
        },
      ]);
      const localGroup = cat.groups.find((g) => g.modelId === 'group/fast')!;
      expect(localGroup.activeMemberCount).toBe(1);
      expect(localGroup.members[0].effort).toBe('high');
      expect(localGroup.members[1].served).toBe(false);
      const remoteGroup = cat.groups.find((g) => g.modelId === 'peer-a/group/6.3astra')!;
      expect(remoteGroup.kind).toBe('remote');
      expect(remoteGroup.accounts.map((a) => a.id)).toEqual(['acct-enabled']);

      // End-to-end server run targeting remote routing group pinned to remote account
      service = await startServer({
        port: 0,
        dataDir,
        configDir,
        uiDir,
        gateway: `http://127.0.0.1:${localGateway.port}`,
        autoCheckBank: false,
      });
      const base = `http://127.0.0.1:${service.port}`;
      const html = await (await fetch(base)).text();
      const token = JSON.parse(html.match(/window\.__FINGERPRINT__=(.*?)<\/script>/)![1]).token;
      const api = (path: string, init: RequestInit = {}) =>
        fetch(`${base}/api/${path}`, {
          ...init,
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        });

      const created = await api('jobs', {
        method: 'POST',
        body: JSON.stringify({
          targets: [{ model: 'peer-a/group/6.3astra', isGroup: true, account: 'acct-enabled' }],
          api: 'auto',
          effort: '',
          serviceTier: 'default',
          strict: false,
          targetParallel: 1,
          sampleParallel: 3,
          deadlineSeconds: 20,
        }),
      });
      expect(created.status).toBe(202);
      const { id } = await created.json();
      let job: any;
      for (let i = 0; i < 400; i++) {
        job = await (await api(`jobs/${id}`)).json();
        if (!['queued', 'running'].includes(job.state)) break;
        await Bun.sleep(10);
      }

      expect(localSampleHits).toBe(0);
      expect(remoteRequests).toHaveLength(3);
      for (const req of remoteRequests) {
        expect(req.model).toBe('group/6.3astra');
        expect(req.account).toBe('acct-enabled');
        expect(req.auth).toBe('Bearer remote-peer-secret-key');
      }
      expect(job.state).toBe('completed');
      expect(job.results[0].state).toBe('completed');
      expect(job.results[0].provenance[0].directPeer).toBe('peer-a');
      expect(job.results[0].provenance[0].model).toBe('codex/gpt-6.3-astra');
      expect(job.results[0].provenance[0].mismatch).toBe(false);
    } finally {
      await service?.close();
      localGateway.stop(true);
      remotePeer.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('cancels a single target via API while allowing other targets in the job to complete', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fingerprint-target-cancel-'));
    const uiDir = join(dir, 'ui');
    let service: Awaited<ReturnType<typeof startServer>> | undefined;
    try {
      await mkdir(uiDir, { recursive: true });
      await writeFile(join(uiDir, 'index.html'), '<head></head>');
      service = await startServer({ port: 0, dataDir: dir, uiDir, demo: true });
      const base = `http://127.0.0.1:${service.port}`;
      const html = await (await fetch(base)).text();
      const token = JSON.parse(html.match(/window\.__FINGERPRINT__=(.*?)<\/script>/)![1]).token;
      const api = (path: string, init: RequestInit = {}) =>
        fetch(`${base}/api/${path}`, {
          ...init,
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        });

      const created = await api('jobs', {
        method: 'POST',
        body: JSON.stringify({
          targets: [{ model: 'openai/gpt-5.5' }, { model: 'anthropic/claude-sonnet-4.6' }],
          api: 'auto',
          effort: '',
          serviceTier: 'default',
          strict: false,
          targetParallel: 2,
          sampleParallel: 3,
          deadlineSeconds: 20,
        }),
      });
      expect(created.status).toBe(202);
      const job = await created.json();
      const cancelTargetRes = await api(`jobs/${job.id}/targets/${job.results[0].id}/cancel`, {
        method: 'POST',
      });
      expect(cancelTargetRes.status).toBe(200);

      let finished: any;
      for (let i = 0; i < 200; i++) {
        finished = await (await api(`jobs/${job.id}`)).json();
        if (!['queued', 'running'].includes(finished.state)) break;
        await Bun.sleep(40);
      }
      expect(finished.state).toBe('completed');
      expect(finished.results[0].state).toBe('cancelled');
      expect(finished.results[1].state).toBe('completed');
    } finally {
      await service?.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
