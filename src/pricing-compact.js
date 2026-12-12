// Compacts LiteLLM and models.dev price tables into TokenStats' snapshot rows.
// Shared by scripts/build-pricing.mjs (build time) and the dashboard (automatic refresh).
// Row layout, USD per million tokens: [input, output, cacheWrite, cacheRead, inputAbove,
// outputAbove, cacheWriteAbove, cacheReadAbove, contextThreshold].
//
// New models usually reach routers and resellers before first-party tables. To price them
// without manual entries, both compactors also derive a consensus row from every listing
// of a model id that no first-party source carries: the most common (input, output) pair
// across providers, ties broken by the lower median input. Mark-ups and discounts of
// individual resellers therefore do not move the result.

/** Snapshot format; bumped when the compactors change, so older cached snapshots are ignored. */
export const SNAPSHOT_VERSION = 2;

// Provider prefixes worth keeping in addition to un-prefixed canonical keys.
export const KEEP_PREFIXES = [
  'anthropic', 'openai', 'deepseek', 'xiaomi_mimo', 'opencode_go', 'opencode', 'meta',
  'moonshot', 'zai', 'stepfun', 'gemini', 'xai', 'mistral', 'dashscope', 'minimax',
];
// models.dev providers that are first-party model vendors.
const MODELSDEV_VENDORS = new Set([
  'anthropic', 'openai', 'deepseek', 'xiaomi', 'google', 'moonshotai', 'zhipuai', 'stepfun',
  'xai', 'mistral', 'alibaba', 'minimax', 'meta', 'opencode', 'tencent-tokenhub',
]);
// models.dev providers whose listed prices are subscription quotas, not per-token list prices.
const PLAN_PROVIDER = /(plan|coding|free|subscription)/;

const per1m = (v) => (typeof v === 'number' && Number.isFinite(v) ? +(v * 1e6).toPrecision(6) : null);
const r6 = (x) => (typeof x === 'number' && Number.isFinite(x) ? +x.toPrecision(6) : null);
const paid = (row) => row && (row[0] > 0 || row[1] > 0);

/** Picks the consensus row among candidate rows for one model id. */
export function consensus(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = `${row[0]}|${row[1]}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  let best = null;
  for (const g of groups.values()) {
    if (!best || g.length > best.length || (g.length === best.length && g[0][0] < best[0][0])) best = g;
  }
  if (!best) return null;
  // Within the winning price pair, prefer the listing with the most cache/tier detail.
  const detail = (row) => row.filter((v) => v !== null).length;
  return best.slice().sort((a, b) => detail(b) - detail(a))[0];
}

/** Bare model id: drops a vendor path ("anthropic/claude-x") and a region suffix ("@us"). */
export function bareId(id) {
  const tail = id.toLowerCase().split('/').pop() || '';
  return tail.split('@')[0].replace(/:.*$/, '');
}

function litellmRow(v) {
  const i = per1m(v.input_cost_per_token);
  const o = per1m(v.output_cost_per_token);
  if (i === null || o === null) return null;
  return [
    i, o,
    per1m(v.cache_creation_input_token_cost),
    per1m(v.cache_read_input_token_cost),
    per1m(v.input_cost_per_token_above_200k_tokens),
    per1m(v.output_cost_per_token_above_200k_tokens),
    per1m(v.cache_creation_input_token_cost_above_200k_tokens),
    per1m(v.cache_read_input_token_cost_above_200k_tokens),
    null,
  ];
}

export function compactLiteLLM(raw) {
  const out = {};
  const others = new Map();
  for (const [key, v] of Object.entries(raw)) {
    if (!v || typeof v !== 'object' || key === 'sample_spec') continue;
    const row = litellmRow(v);
    if (!row) continue;
    const parts = key.split('/');
    if (parts.length > 2) continue;
    if (parts.length === 2 && !KEEP_PREFIXES.includes(parts[0])) {
      // Third-party hosts (github_copilot/, azure_ai/, ...): candidates for a bare key.
      if (!paid(row)) continue;
      const bare = bareId(key);
      if (!others.has(bare)) others.set(bare, []);
      others.get(bare).push(row);
      continue;
    }
    out[key.toLowerCase()] = row;
  }
  const known = new Set(Object.keys(out).map(bareId));
  for (const [bare, rows] of others) {
    if (known.has(bare) || bare.length < 3) continue;
    const row = consensus(rows);
    if (row) out[bare] = row;
  }
  return out;
}

function modelsDevRow(c) {
  if (!c || typeof c.input !== 'number' || typeof c.output !== 'number') return null;
  if (c.input === 0 && c.output === 0) return null;
  const tier = (c.tiers || [])
    .filter((t) => t.tier && t.tier.type === 'context')
    .sort((a, b) => a.tier.size - b.tier.size)[0];
  return [
    r6(c.input), r6(c.output), r6(c.cache_write), r6(c.cache_read),
    tier ? r6(tier.input) : null, tier ? r6(tier.output) : null,
    tier ? r6(tier.cache_write) : null, tier ? r6(tier.cache_read) : null,
    tier ? tier.tier.size : null,
  ];
}

export function compactModelsDev(raw) {
  const out = {};
  const others = new Map();
  for (const [provider, pv] of Object.entries(raw)) {
    const vendor = MODELSDEV_VENDORS.has(provider);
    if (!vendor && PLAN_PROVIDER.test(provider)) continue;
    for (const [id, m] of Object.entries(pv.models || {})) {
      const row = modelsDevRow(m.cost);
      if (!row) continue;
      if (vendor) {
        out[id.toLowerCase()] = row;
      } else {
        const bare = bareId(id);
        if (!others.has(bare)) others.set(bare, []);
        others.get(bare).push(row);
      }
    }
  }
  const known = new Set(Object.keys(out).map(bareId));
  for (const [bare, rows] of others) {
    if (known.has(bare) || bare.length < 3) continue;
    const row = consensus(rows);
    if (row) out[bare] = row;
  }
  return out;
}
