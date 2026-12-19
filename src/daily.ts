import type { Report } from './types';

export type DailyMetric = 'tokens' | 'cost';
export type DailyGroup = 'harness' | 'model';

/** Ten categorical colors for the top models; all are readable on the light and dark themes. */
export const MODEL_COLORS = [
  '#3b82f6', '#f97316', '#10b981', '#8b5cf6', '#ef4444',
  '#06b6d4', '#d97706', '#ec4899', '#65a30d', '#64748b',
] as const;
export const TOP_MODEL_LIMIT = 10;
export const OTHER_COLOR = '#9ca3af';

export interface DailySeries {
  label: string;
  color: string;
  values: number[];
  /** Title attribute for a legend entry that aggregates several series. */
  note?: string;
}

export interface DayWindow {
  start: number;
  end: number;
}

/**
 * Series for the daily stacked bar chart.
 *
 * `harness` keeps one series per configured harness. `model` totals each model across all
 * harnesses, ranks them by the displayed metric inside the window, keeps the top ten in their
 * own colors and combines every remaining model into a single "Others" series. Total bar height
 * is the same in both modes because Others is the exact remainder.
 */
export function dailySeries(report: Report, w: DayWindow, metric: DailyMetric, group: DailyGroup): DailySeries[] {
  const n = Math.max(0, w.end - w.start + 1);
  const valueOf = (tok: Report['days'][number][3], cost: number): number =>
    metric === 'cost' ? cost : tok[0] + tok[1] + tok[2] + tok[3];

  if (group === 'harness') {
    const series: DailySeries[] = report.harnesses.map((h) => ({ label: h.label, color: h.color, values: new Array<number>(n).fill(0) }));
    for (const [d, hh, , tok, cost] of report.days) {
      if (d < w.start || d > w.end || hh >= series.length) continue;
      series[hh].values[d - w.start] += valueOf(tok, cost);
    }
    return series;
  }

  const byModel = new Map<string, { name: string; values: number[] }>();
  for (const [d, , m, tok, cost] of report.days) {
    if (d < w.start || d > w.end) continue;
    const info = report.models[m];
    if (!info) continue;
    const key = info.name.toLowerCase();
    let row = byModel.get(key);
    if (!row) byModel.set(key, (row = { name: info.name, values: new Array<number>(n).fill(0) }));
    row.values[d - w.start] += valueOf(tok, cost);
  }

  const ranked = [...byModel.entries()]
    .map(([key, row]) => ({ key, ...row, total: row.values.reduce((a, v) => a + v, 0) }))
    .filter((row) => row.total > 0)
    .sort((a, b) => b.total - a.total || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  const top = ranked.slice(0, TOP_MODEL_LIMIT);
  const rest = ranked.slice(TOP_MODEL_LIMIT);
  const series: DailySeries[] = top.map((row, i) => ({
    label: row.name,
    color: MODEL_COLORS[i],
    values: row.values,
  }));
  if (rest.length) {
    const values = new Array<number>(n).fill(0);
    for (const row of rest) for (let i = 0; i < n; i++) values[i] += row.values[i];
    series.push({
      label: 'Others',
      color: OTHER_COLOR,
      values,
      note: `${rest.length} more ${rest.length === 1 ? 'model' : 'models'} combined`,
    });
  }
  return series;
}
