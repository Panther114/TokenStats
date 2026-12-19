import assert from 'node:assert/strict';
import test from 'node:test';
import { dailySeries, MODEL_COLORS, OTHER_COLOR, TOP_MODEL_LIMIT } from '../src/daily.ts';
import type { Report } from '../src/types.ts';

type DayRow = Report['days'][number];

/** Tiny synthetic report: `rows` are [day, harness, modelName, tokens, cost]. */
function reportOf(rows: [number, number, string, number, number][], harnesses = ['A', 'B']): Report {
  const models: Report['models'] = [];
  const index = new Map<string, number>();
  const days: DayRow[] = rows.map(([d, h, name, tokens, cost]) => {
    let mi = index.get(name);
    if (mi === undefined) {
      mi = models.length;
      index.set(name, mi);
      models.push({ name, harness: h, provider: null, price_key: null, price: null, long: null, stored_cost: false, credited: false });
    }
    return [d, h, mi, [tokens / 2, tokens / 2, 0, 0, 0], cost, 1];
  });
  return {
    generated_at: 0, scan_ms: 0, parsed_files: 0, cached_files: 0, pricing_updated: '', epoch_day: '2026-12-01',
    harnesses: harnesses.map((label, i) => ({
      id: label.toLowerCase(), kind: label.toLowerCase(), label, icon: 'x', color: i === 0 ? '#111111' : '#222222',
      found: true, roots: [], files: 1, responses: 1, prompts: 0, errors: [],
    })),
    models, days, evernight_credits: [], activity: [], hourly: [], sessions: [],
  };
}

test('harness grouping keeps the configured harness series and slices to the window', () => {
  const r = reportOf([[0, 0, 'm1', 100, 1], [1, 1, 'm1', 50, 0.5], [3, 0, 'm2', 999, 9]]);
  const s = dailySeries(r, { start: 0, end: 1 }, 'tokens', 'harness');
  assert.deepEqual(s.map((x) => x.label), ['A', 'B']);
  assert.deepEqual(s[0].values, [100, 0]);
  assert.deepEqual(s[1].values, [0, 50]);
  assert.equal(s[0].color, '#111111');
  const cost = dailySeries(r, { start: 0, end: 1 }, 'cost', 'harness');
  assert.deepEqual(cost[0].values, [1, 0]);
  assert.deepEqual(cost[1].values, [0, 0.5]);
});

test('model grouping pools harnesses, keeps ten models and folds the rest into Others', () => {
  const rows: [number, number, string, number, number][] = [];
  // 13 models: mv0 is the largest, mv12 the smallest. mv1 also appears under harness B.
  for (let i = 0; i < 13; i++) rows.push([0, i % 2, `mv${String(i).padStart(2, '0')}`, (13 - i) * 1000, i + 1]);
  rows.push([0, 1, 'mv01', 500, 0]); // same model through another harness and a second row
  rows.push([1, 0, 'mv12', 100, 1]);
  const r = reportOf(rows);
  const s = dailySeries(r, { start: 0, end: 1 }, 'tokens', 'model');

  assert.equal(s.length, TOP_MODEL_LIMIT + 1);
  assert.equal(s.at(-1)!.label, 'Others');
  assert.equal(s.at(-1)!.color, OTHER_COLOR);
  assert.equal(new Set(s.map((x) => x.color)).size, TOP_MODEL_LIMIT + 1);
  assert.deepEqual(s.slice(0, TOP_MODEL_LIMIT).map((x) => x.color), [...MODEL_COLORS]);
  assert.equal(s[0].label, 'mv00');
  assert.equal(s[1].label, 'mv01');
  assert.equal(s[1].values[0], 12000 + 500, 'the same model is one series across harnesses');
  assert.equal(s.at(-1)!.values[0], 3000 + 2000 + 1000, 'Others holds the remaining three models');
  assert.equal(s.at(-1)!.values[1], 100);
  assert.match(s.at(-1)!.note ?? '', /3 more models/);

  // Conservation: stack heights match harness grouping day by day.
  const byHarness = dailySeries(r, { start: 0, end: 1 }, 'tokens', 'harness');
  for (const day of [0, 1]) {
    const total = byHarness.reduce((a, x) => a + x.values[day], 0);
    assert.equal(s.reduce((a, x) => a + x.values[day], 0), total);
  }
});

test('ten models do not create an Others series', () => {
  const rows: [number, number, string, number, number][] = [];
  for (let i = 0; i < 10; i++) rows.push([0, 0, `model-${i}`, 100 + i, 1 + i]);
  const r = reportOf(rows);
  const s = dailySeries(r, { start: 0, end: 0 }, 'tokens', 'model');
  assert.equal(s.length, 10);
  assert.equal(s.some((x) => x.label === 'Others'), false);
});

test('ranking follows the displayed metric and ignores models with no value in the window', () => {
  // By tokens, alpha leads; by cost, beta leads despite fewer tokens.
  const r = reportOf([
    [0, 0, 'alpha', 1000, 0.1],
    [0, 0, 'beta', 100, 5],
    [5, 0, 'outside-window', 999999, 999],
  ]);
  const byTokens = dailySeries(r, { start: 0, end: 0 }, 'tokens', 'model');
  assert.deepEqual(byTokens.map((x) => x.label), ['alpha', 'beta']);
  const byCost = dailySeries(r, { start: 0, end: 0 }, 'cost', 'model');
  assert.deepEqual(byCost.map((x) => x.label), ['beta', 'alpha']);
  assert.deepEqual(byCost.map((x) => x.values[0]), [5, 0.1]);
  assert.equal(byCost.some((x) => x.label === 'outside-window'), false);
});
