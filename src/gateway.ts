import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Account, GroupMember, Model, Provenance, RoutingGroup } from './types';
import { boundedText } from './http';

const KNOWN_EFFORTS = new Set([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent',
]);

export interface RemotePeer {
  id: string;
  baseUrl: string;
  key: string;
}

/**
 * X-Magpie-Account's value for an account. A header value is ASCII on the
 * wire and fetch refuses to send any other, so a name that isn't (北冥,
 * plugins#615) goes percent-encoded, which Magpie reads back decoded. An
 * ASCII name goes as it is, as every Magpie before that reads it.
 */
export function accountHeader(account: string) {
  return /^[\x20-\x7e]*$/.test(account) ? account : encodeURIComponent(account);
}

const utf8Fatal = new TextDecoder('utf-8', { fatal: true });

/**
 * Magpie's Go gateway writes X-Magpie-Model and X-Magpie-Provider as raw UTF-8
 * bytes on the wire, while WHATWG fetch exposes response headers as ISO-8859-1
 * ByteStrings (one code unit per byte). Decode valid UTF-8 byte sequences back
 * to text so non-ASCII provider or model IDs match the UTF-8 JSON target.
 */
export function decodeHeaderValue(value: string | null): string | undefined {
  if (!value) return undefined;
  if (/^[\x00-\x7f]*$/.test(value)) return value;
  const bytes = new Uint8Array(value.length);
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code > 0xff) return value;
    bytes[i] = code;
  }
  try {
    return utf8Fatal.decode(bytes);
  } catch {
    return value;
  }
}

export function parseMemberSpec(rawSpec: string, liveIds: Set<string>) {
  const raw = String(rawSpec || '').trim();
  if (!raw) return { raw: '', modelId: '', effort: '' };
  if (liveIds.has(raw)) return { raw, modelId: raw, effort: '' };
  const lastColon = raw.lastIndexOf(':');
  if (lastColon > 0) {
    const suffix = raw.slice(lastColon + 1).trim().toLowerCase();
    const base = raw.slice(0, lastColon).trim();
    if (KNOWN_EFFORTS.has(suffix) && base) {
      return { raw, modelId: base, effort: suffix };
    }
  }
  return { raw, modelId: raw, effort: '' };
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

function normalizeRemotePeerUrl(providerObj: Record<string, any>): string {
  const raw =
    providerObj?.anthropic ||
    providerObj?.url ||
    providerObj?.chat ||
    providerObj?.responses ||
    '';
  const text = String(raw || '').trim();
  if (!/^https?:\/\//i.test(text)) return '';
  try {
    const url = new URL(text);
    const cleanedPath = url.pathname.replace(/\/v1\/?$/i, '').replace(/\/+$/, '');
    return `${url.origin}${cleanedPath}`;
  } catch {
    return '';
  }
}

function extractProvidersList(doc: any): Record<string, any>[] {
  if (Array.isArray(doc?.providers)) return doc.providers;
  if (doc?.providers && typeof doc.providers === 'object') {
    return Object.entries(doc.providers).map(([id, value]) => ({
      id,
      ...(typeof value === 'object' && value ? value : {}),
    }));
  }
  return [];
}

function extractRemotePeers(doc: any): Map<string, RemotePeer> {
  const peers = new Map<string, RemotePeer>();
  for (const p of extractProvidersList(doc)) {
    if (!p || p.disabled || p.off || p.enabled === false) continue;
    const id = String(p.id || '').trim();
    const key = String(p.key || '').trim();
    if (!id || !key || String(p.preset || '').toLowerCase() !== 'remote-magpie') continue;
    const baseUrl = normalizeRemotePeerUrl(p);
    if (!baseUrl) continue;
    peers.set(id, { id, baseUrl, key });
  }
  return peers;
}

function extractEfforts(m: Record<string, any>): string[] {
  return (
    Array.isArray(m.reasoning_levels)
      ? m.reasoning_levels
      : Array.isArray(m.supported_reasoning_levels)
        ? m.supported_reasoning_levels.map((v: any) => (typeof v === 'string' ? v : v?.effort))
        : []
  ).filter((v: unknown): v is string => typeof v === 'string');
}

function isTextCapable(m: Record<string, any>): boolean {
  if (m.kind === 'image') return false;
  if (/^(embedding|image|audio)(_|$)/.test(m.type || '')) return false;
  if (
    Array.isArray(m.modalities?.output) &&
    m.modalities.output.length > 0 &&
    !m.modalities.output.includes('text')
  )
    return false;
  const native = Array.isArray(m.native_endpoints) ? m.native_endpoints : [];
  if (
    native.length &&
    native.every(
      (endpoint: unknown) =>
        typeof endpoint === 'string' && /\/(images|embeddings|audio)\b/.test(endpoint),
    )
  )
    return false;
  return true;
}

function isConfirmedRoutingGroup(m: Record<string, any>, id: string): boolean {
  if (id.startsWith('group/')) return true;
  if (Array.isArray(m.magpie_cards)) return true;
  if (
    m.magpie_by === 'routing group' &&
    ((id.startsWith('auto/') && m.owned_by !== 'auto') ||
      id.includes('/group/') ||
      id.includes('/auto/'))
  )
    return true;
  return false;
}

type GatewayRawGroup = {
  id: string;
  name: string;
  provider: string;
  note: string;
  isLocal: boolean;
  efforts: string[];
  nativeEndpoints: string[];
  cards: string[];
};

export class Gateway {
  private remotePeers = new Map<string, RemotePeer>();

  constructor(
    readonly url: string,
    private key = '',
    private readonly configDir?: string,
  ) {}

  getRemotePeer(peerId: string): RemotePeer | undefined {
    return this.remotePeers.get(String(peerId || '').trim());
  }

  headers(extra: Record<string, string> = {}) {
    return {
      'content-type': 'application/json',
      ...(this.key ? { authorization: `Bearer ${this.key}` } : {}),
      ...extra,
    };
  }

  redact(message: unknown) {
    let text = String(message instanceof Error ? message.message : message);
    if (this.key) text = text.replaceAll(this.key, '[redacted]');
    for (const peer of this.remotePeers.values()) {
      if (peer.key) text = text.replaceAll(peer.key, '[redacted]');
    }
    return text.slice(0, 500);
  }

  private async readProvidersConfig(): Promise<any> {
    if (!this.configDir) return null;
    try {
      return JSON.parse(await readFile(join(this.configDir, 'providers.json'), 'utf8'));
    } catch {
      return null;
    }
  }

  async catalog(): Promise<{ models: Model[]; groups: RoutingGroup[]; accounts: Account[] }> {
    const [res, providersDoc] = await Promise.all([
      fetch(`${this.url}/v1/models`, {
        // Magpie's peer catalog keeps provider-qualified IDs even in Bare IDs Only mode.
        // The peer user agent also keeps routing-group metadata on remote gateway reads.
        headers: this.headers({ 'X-Magpie-Drawers': '1', 'User-Agent': 'magpie' }),
        signal: AbortSignal.timeout(5000),
        redirect: 'error',
      }),
      this.readProvidersConfig(),
    ]);
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`Magpie model catalog returned HTTP ${res.status}.`);
    }
    this.remotePeers = providersDoc ? extractRemotePeers(providersDoc) : new Map();

    const data = JSON.parse(await boundedText(res, 4 * 1024 * 1024)) as {
      data?: Record<string, any>[];
    };
    const raw = Array.isArray(data.data) ? data.data : [];
    const seen = new Set<string>();
    const models: Model[] = [];
    const gatewayGroups: GatewayRawGroup[] = [];

    for (const m of raw) {
      const id = m?.id;
      if (typeof id !== 'string' || seen.has(id)) continue;
      const separator = id.indexOf('/');
      if (separator < 1 || separator === id.length - 1) continue;
      if (!isTextCapable(m)) continue;
      seen.add(id);

      const native = (Array.isArray(m.native_endpoints) ? m.native_endpoints : []).filter(
        (v: unknown): v is string => typeof v === 'string',
      );
      const efforts = extractEfforts(m);
      const cards = Array.isArray(m.magpie_cards) ? m.magpie_cards.map(String) : [];

      if (isConfirmedRoutingGroup(m, id)) {
        gatewayGroups.push({
          id,
          name: String(m.display_name || m.name || id),
          provider: id.slice(0, separator),
          note: String(m.description || ''),
          isLocal: id.startsWith('group/'),
          efforts,
          nativeEndpoints: native,
          cards,
        });
        continue;
      }

      models.push({
        id,
        name: String(m.display_name || m.name || id),
        provider: id.slice(0, separator),
        efforts,
        nativeEndpoints: native,
      });
    }

    const accounts = await this.fetchAccounts();
    const groups = this.buildRoutingGroups(models, gatewayGroups, accounts, providersDoc);
    return { models, groups, accounts };
  }

  private async fetchAccounts(): Promise<Account[]> {
    const accounts: Account[] = [];
    const byKey = new Map<string, Account>();
    const peersWithLiveAccounts = new Set<string>();

    const addAccount = (entry: Account) => {
      const key = `${entry.provider}\0${entry.id.toLowerCase()}`;
      if (byKey.has(key)) {
        const existing = byKey.get(key)!;
        if ((!existing.name || existing.name === existing.id) && entry.name)
          existing.name = entry.name;
        if (!existing.pin && entry.pin) existing.pin = entry.pin;
        if (entry.remoteDirect) {
          existing.remoteDirect = true;
          existing.remotePeer = entry.remotePeer;
        }
        return;
      }
      byKey.set(key, entry);
      accounts.push(entry);
    };

    const peerList = [...this.remotePeers.values()];
    const [quotasRes, localAccRes, ...peerResults] = await Promise.all([
      // kept=1 reads Magpie's cached report; opening this page must never probe
      // upstream accounts just to populate a selector.
      fetch(`${this.url}/v1/magpie/quotas?kept=1`, {
        headers: this.headers(),
        signal: AbortSignal.timeout(2500),
        redirect: 'error',
      }).catch(() => null),
      fetch(`${this.url}/v1/magpie/accounts`, {
        headers: this.headers(),
        signal: AbortSignal.timeout(2500),
        redirect: 'error',
      }).catch(() => null),
      ...peerList.map(async (peer) => {
        try {
          const res = await fetch(`${peer.baseUrl}/v1/magpie/accounts`, {
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${peer.key}`,
            },
            signal: AbortSignal.timeout(3500),
            redirect: 'error',
          });
          if (!res.ok) {
            await res.body?.cancel();
            return { peer, rows: null as Record<string, any>[] | null };
          }
          const report = JSON.parse(await boundedText(res, 1024 * 1024));
          return { peer, rows: Array.isArray(report?.data) ? report.data : [] };
        } catch {
          return { peer, rows: null as Record<string, any>[] | null };
        }
      }),
    ]);

    // 1. Live remote-magpie peer accounts (authoritative enabled state + direct pinning)
    for (const { peer, rows } of peerResults) {
      if (!Array.isArray(rows)) continue;
      peersWithLiveAccounts.add(peer.id);
      for (const item of rows) {
        if (item?.on === false) continue;
        const subProvider = String(item?.provider || '').trim();
        const rawId = String(item?.id || '').trim();
        const user = String(item?.user || '').trim();
        const pin = String(item?.pin || '').trim();
        const alias = String(item?.alias || '').trim();
        const label = String(item?.label || '').trim();
        const id = rawId || user;
        if (!subProvider || !id) continue;
        addAccount({
          id,
          name: alias || user || label || id,
          provider: `${peer.id}/${subProvider}`,
          pin: pin || `${subProvider}/${id}`,
          remote: true,
          remotePeer: peer.id,
          remoteDirect: true,
        });
      }
    }

    // 2. Local cached quotas (preserves exact upstream shape for local subscription accounts)
    if (quotasRes?.ok) {
      try {
        const report = JSON.parse(await boundedText(quotasRes, 1024 * 1024));
        for (const item of report.data || []) {
          if (
            typeof item?.provider !== 'string' ||
            typeof item?.user !== 'string' ||
            !item.user
          )
            continue;
          const isRemote = item.provider.includes('/');
          const peerPrefix = isRemote ? item.provider.split('/')[0] : '';
          if (isRemote && peersWithLiveAccounts.has(peerPrefix)) {
            // Enrich alias on already-fetched live remote accounts without re-adding disabled ones.
            const pin = String(item.pin || '');
            const pinSuffix = pin.startsWith(`${item.provider}/`)
              ? pin.slice(item.provider.length + 1)
              : '';
            const match =
              byKey.get(`${item.provider}\0${(pinSuffix || item.user).toLowerCase()}`) ||
              accounts.find(
                (a) =>
                  a.provider === item.provider &&
                  a.name.toLowerCase() === item.user.toLowerCase(),
              );
            if (match && item.alias) match.name = String(item.alias);
            continue;
          }
          if (!isRemote && item.kind && item.kind !== 'subscription') continue;
          const pin = String(item.pin || '');
          const pinSuffix =
            isRemote && pin.startsWith(`${item.provider}/`)
              ? pin.slice(item.provider.length + 1)
              : '';
          const entry: Account = {
            id: pinSuffix || item.user,
            name: String(item.alias || item.user),
            provider: item.provider,
          };
          if (isRemote) {
            entry.remote = true;
            entry.remotePeer = peerPrefix;
            if (this.remotePeers.has(peerPrefix)) entry.remoteDirect = true;
            if (pin) entry.pin = pin;
          }
          addAccount(entry);
        }
      } catch {
        /* Account enumeration is optional and may be denied by a scoped key. */
      }
    } else if (quotasRes) {
      await quotasRes.body?.cancel();
    }

    // 3. Local /v1/magpie/accounts (only accepts true account records that carry an `id` field)
    if (localAccRes?.ok) {
      try {
        const report = JSON.parse(await boundedText(localAccRes, 1024 * 1024));
        for (const item of report.data || []) {
          if (item?.on === false) continue;
          if (typeof item?.provider !== 'string' || typeof item?.id !== 'string') continue;
          const provider = item.provider.trim();
          const rawId = item.id.trim();
          if (!provider || !rawId) continue;
          const user = typeof item.user === 'string' ? item.user.trim() : '';
          const alias = typeof item.alias === 'string' ? item.alias.trim() : '';
          const label = typeof item.label === 'string' ? item.label.trim() : '';
          // Avoid duplicating a quota entry already recorded under `user`
          if (user && byKey.has(`${provider}\0${user.toLowerCase()}`)) continue;
          const entry: Account = {
            id: rawId,
            name: alias || label || user || rawId,
            provider,
          };
          if (typeof item.pin === 'string' && item.pin) entry.pin = item.pin;
          addAccount(entry);
        }
      } catch {
        /* Optional endpoint on older Magpie versions. */
      }
    } else if (localAccRes) {
      await localAccRes.body?.cancel();
    }

    return accounts;
  }

  private buildRoutingGroups(
    models: Model[],
    gatewayGroups: GatewayRawGroup[],
    accounts: Account[],
    providersDoc: any,
  ): RoutingGroup[] {
    const modelMap = new Map(models.map((m) => [m.id, m]));
    const gwGroupMap = new Map(gatewayGroups.map((g) => [g.id, g]));
    const liveIds = new Set<string>([...modelMap.keys(), ...gwGroupMap.keys()]);

    const accountsByProvider = new Map<string, Account[]>();
    for (const acc of accounts) {
      const list = accountsByProvider.get(acc.provider) || [];
      list.push(acc);
      accountsByProvider.set(acc.provider, list);
    }

    const resolveAccounts = (provider: string, cards: string[], isRemoteGroup: boolean): Account[] => {
      const out: Account[] = [];
      const seen = new Set<string>();
      const push = (list?: Account[]) => {
        for (const a of list || []) {
          const k = `${a.provider}\0${a.id}`;
          if (seen.has(k)) continue;
          seen.add(k);
          out.push(a);
        }
      };
      if (isRemoteGroup && cards.length > 0) {
        for (const card of cards) push(accountsByProvider.get(card));
      }
      if (out.length === 0 && provider) push(accountsByProvider.get(provider));
      return out;
    };

    const providerDisabled = new Set<string>();
    for (const p of extractProvidersList(providersDoc)) {
      const id = String(p?.id || p?.name || '').trim();
      if (id && (p.disabled || p.off || p.enabled === false)) providerDisabled.add(id);
    }

    const configGroups = new Map<string, any>();
    if (Array.isArray(providersDoc?.groups)) {
      for (const g of providersDoc.groups) {
        if (!g || g.hidden || typeof g.id !== 'string' || !g.id.trim()) continue;
        configGroups.set(g.id.trim(), g);
      }
    }

    const resolveMembers = (specs: any[], visited: Set<string>): GroupMember[] => {
      const out: GroupMember[] = [];
      for (const item of specs) {
        const rawSpec = typeof item === 'string' ? item : String(item?.id || item?.model || '');
        const parsed = parseMemberSpec(rawSpec, liveIds);
        if (!parsed.modelId) continue;

        if (parsed.modelId.startsWith('group/')) {
          const subId = parsed.modelId.slice('group/'.length);
          const sub = configGroups.get(subId);
          if (sub && !visited.has(subId)) {
            const nextVisited = new Set(visited);
            nextVisited.add(subId);
            for (const nested of resolveMembers(Array.isArray(sub.members) ? sub.members : [], nextVisited)) {
              out.push({ ...nested, effort: nested.effort || parsed.effort });
            }
            continue;
          }
        }

        if (parsed.modelId.includes('*')) {
          const rx = globToRegex(parsed.modelId);
          const matched = models.filter((m) => rx.test(m.id));
          if (matched.length > 0) {
            for (const m of matched) {
              out.push({
                raw: parsed.raw,
                modelId: m.id,
                name: m.name,
                provider: m.provider,
                effort: parsed.effort,
                served: true,
                isGroup: false,
                efforts: m.efforts,
                nativeEndpoints: m.nativeEndpoints,
                cards: [],
                accounts: resolveAccounts(m.provider, [], false),
              });
            }
          } else {
            out.push({
              raw: parsed.raw,
              modelId: parsed.modelId,
              name: parsed.modelId,
              provider: parsed.modelId.split('/')[0] || '',
              effort: parsed.effort,
              served: false,
              isGroup: false,
              efforts: [],
              nativeEndpoints: [],
              cards: [],
              accounts: [],
              reason: 'No live models matched wildcard',
            });
          }
          continue;
        }

        const liveModel = modelMap.get(parsed.modelId);
        const liveGroup = gwGroupMap.get(parsed.modelId);
        const provider = parsed.modelId.includes('/') ? parsed.modelId.split('/')[0] : '';
        if (liveModel) {
          out.push({
            raw: parsed.raw,
            modelId: liveModel.id,
            name: liveModel.name,
            provider: liveModel.provider,
            effort: parsed.effort,
            served: true,
            isGroup: false,
            efforts: liveModel.efforts,
            nativeEndpoints: liveModel.nativeEndpoints,
            cards: [],
            accounts: resolveAccounts(liveModel.provider, [], false),
          });
        } else if (liveGroup) {
          out.push({
            raw: parsed.raw,
            modelId: liveGroup.id,
            name: liveGroup.name,
            provider: liveGroup.provider,
            effort: parsed.effort,
            served: true,
            isGroup: true,
            efforts: liveGroup.efforts,
            nativeEndpoints: liveGroup.nativeEndpoints,
            cards: liveGroup.cards,
            accounts: resolveAccounts(liveGroup.provider, liveGroup.cards, !liveGroup.isLocal),
          });
        } else {
          out.push({
            raw: parsed.raw,
            modelId: parsed.modelId,
            name: parsed.modelId,
            provider,
            effort: parsed.effort,
            served: false,
            isGroup: parsed.modelId.includes('/group/'),
            efforts: [],
            nativeEndpoints: [],
            cards: [],
            accounts: [],
            reason: providerDisabled.has(provider)
              ? `Provider ${provider} is disabled`
              : 'Not served by gateway',
          });
        }
      }
      return out;
    };

    const groups: RoutingGroup[] = [];
    const seenIds = new Set<string>();

    // 1. Local groups from providers.json
    for (const [gid, g] of configGroups.entries()) {
      const fullId = `group/${gid}`;
      seenIds.add(fullId);
      const liveEntry = gwGroupMap.get(fullId);
      const members = resolveMembers(Array.isArray(g.members) ? g.members : [], new Set([gid]));
      const activeMemberCount = members.filter((m) => m.served).length;
      groups.push({
        id: gid,
        modelId: fullId,
        kind: 'local',
        name: String(g.name || liveEntry?.name || gid),
        provider: 'group',
        ...(g.note || liveEntry?.note ? { note: String(g.note || liveEntry?.note) } : {}),
        routing: String(g.routing || 'order'),
        served: Boolean(liveEntry),
        efforts: liveEntry?.efforts || (Array.isArray(g.levels) ? g.levels : []),
        nativeEndpoints: liveEntry?.nativeEndpoints || [],
        cards: liveEntry?.cards || [],
        accounts: [],
        members,
        activeMemberCount,
        totalMemberCount: members.length,
      });
    }

    // 2. Gateway-exposed groups (local groups absent from providers.json + remote groups)
    for (const gw of gatewayGroups) {
      if (seenIds.has(gw.id)) continue;
      seenIds.add(gw.id);
      const isLocal = gw.isLocal;
      const groupAccounts = resolveAccounts(gw.provider, gw.cards, !isLocal);
      groups.push({
        id: isLocal ? gw.id.slice('group/'.length) : gw.id,
        modelId: gw.id,
        kind: isLocal ? 'local' : 'remote',
        name: gw.name,
        provider: gw.provider,
        ...(gw.note ? { note: gw.note } : {}),
        routing: isLocal ? 'gateway' : 'remote',
        served: true,
        efforts: gw.efforts,
        nativeEndpoints: gw.nativeEndpoints,
        cards: gw.cards,
        accounts: groupAccounts,
        members: isLocal
          ? []
          : [
              {
                raw: gw.id,
                modelId: gw.id,
                name: gw.name,
                provider: gw.provider,
                effort: '',
                served: true,
                isGroup: true,
                efforts: gw.efforts,
                nativeEndpoints: gw.nativeEndpoints,
                cards: gw.cards,
                accounts: groupAccounts,
              },
            ],
        activeMemberCount: isLocal ? 0 : 1,
        totalMemberCount: isLocal ? 0 : 1,
      });
    }

    return groups;
  }

  async route(provenance: Provenance, peer?: RemotePeer) {
    try {
      const base = peer ? peer.baseUrl : this.url;
      const reqHeaders = peer
        ? { 'content-type': 'application/json', authorization: `Bearer ${peer.key}` }
        : this.headers();
      const res = await fetch(
        `${base}/v1/magpie/route?session=${encodeURIComponent(provenance.session)}`,
        { headers: reqHeaders, signal: AbortSignal.timeout(2500), redirect: 'error' },
      );
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error(`Route metadata HTTP ${res.status}`);
      }
      provenance.route = JSON.parse(await boundedText(res, 256 * 1024));
      const route = (provenance.route as any)?.route ?? (provenance.route as any);
      if (route?.model && typeof route.model === 'string') {
        provenance.model ??= route.model;
        if (!provenance.directPeer && route.model !== provenance.requestedModel)
          provenance.mismatch = true;
      }
      if (route?.account && typeof route.account === 'string') {
        provenance.account ??= route.account;
      }
    } catch (e) {
      provenance.routeError = this.redact(e);
    }
  }
}
