import { hideTip, showTip } from './charts';
import type { Analytics } from './compute';
import { compact, dateShort, esc, hourLabel, int, usd } from './format';

/** Weekly plan reset: local weekday (0 = Sunday), local hour and the optional monthly plan price in USD. */
export interface DiagCfg {
  weekday: number;
  hour: number;
  price: number | null;
}

export const DEFAULT_DIAG: DiagCfg = { weekday: 1, hour: 0, price: null };

export type CycleKind = 'complete' | 'current' | 'partial';

export interface Cycle {
  start: Date;
  end: Date;
  startIx: number;
  endIx: number;
  tokens: number;
  cost: number;
  responses: number;
  kind: CycleKind;
}

export interface Diagnostic {
  /** Newest first. */
  cycles: Cycle[];
  /** Complete cycles, oldest first. */
  complete: Cycle[];
  current: Cycle;
  elapsed: number;
  nextReset: Date;
  firstData: Date | null;
  avgCost: number;
  avgTokens: number;
  medianCost: number;
  recent: Cycle[];
  recentCost: number;
  recentTokens: number;
  slope: number;
  slopePct: number | null;
  trend: 'rising' | 'falling' | 'steady' | 'unknown';
  shift: number | null;
  forecast: number | null;
  projected: number | null;
  peak: Cycle | null;
}

const WEEK_MS = 7 * 86_400_000;
const HOUR_MS = 3_600_000;
const WEEKS_PER_MONTH = 52 / 12;
const MAX_CYCLES = 104;
const TREND_WINDOW = 12;
const STEADY_BAND = 0.05;
export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Index of the local hour containing `d`, counted from the report's epoch day. */
function hourIx(A: Analytics, d: Date): number {
  return A.cal.indexOf(d) * 24 + d.getHours();
}

function sum(a: number[]): number {
  return a.reduce((x, y) => x + y, 0);
}

function mean(a: number[]): number {
  return a.length ? sum(a) / a.length : 0;
}

function median(a: number[]): number {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Least-squares slope of y against 0..n-1. */
function slopeOf(y: number[]): number {
  const n = y.length;
  if (n < 2) return 0;
  const mx = (n - 1) / 2;
  const my = mean(y);
  let num = 0;
  let den = 0;
  y.forEach((v, i) => {
    num += (i - mx) * (v - my);
    den += (i - mx) ** 2;
  });
  return den ? num / den : 0;
}

/** Least-squares fit of the last `TREND_WINDOW` complete cycles, as `[intercept, slope]` over index 0..n-1. */
export function fitLine(values: number[]): [number, number] {
  const slope = slopeOf(values);
  return [mean(values) - slope * ((values.length - 1) / 2), slope];
}

/**
 * Splits the hourly usage of one provider (or all, with -1) into weekly reset cycles and derives
 * averages, the trend and a projection of the running cycle.
 */
export function diagnose(A: Analytics, harness: number, cfg: DiagCfg, now = new Date()): Diagnostic {
  const hs = A.hourSeries(harness);
  const nowIx = Math.min(hourIx(A, now), hs.tokens.length - 1);
  let firstIx = -1;
  for (let i = 0; i < hs.tokens.length; i++) {
    if (hs.tokens[i] > 0 || hs.responses[i] > 0) {
      firstIx = i;
      break;
    }
  }

  const start0 = new Date(now.getFullYear(), now.getMonth(), now.getDate(), cfg.hour);
  while (start0.getDay() !== cfg.weekday || start0.getTime() > now.getTime()) start0.setDate(start0.getDate() - 1);

  const cycles: Cycle[] = [];
  for (let i = 0; i < MAX_CYCLES; i++) {
    const start = new Date(start0);
    start.setDate(start.getDate() - 7 * i);
    const end = new Date(start);
    end.setDate(end.getDate() + 7);
    const startIx = hourIx(A, start);
    const endIx = hourIx(A, end);
    if (i > 0 && (firstIx < 0 || endIx <= firstIx)) break;
    let tokens = 0;
    let cost = 0;
    let responses = 0;
    for (let k = Math.max(0, startIx); k < Math.min(endIx, nowIx + 1); k++) {
      tokens += hs.tokens[k];
      cost += hs.cost[k];
      responses += hs.responses[k];
    }
    const kind: CycleKind = i === 0 ? 'current' : startIx < firstIx ? 'partial' : 'complete';
    cycles.push({ start, end, startIx, endIx, tokens, cost, responses, kind });
  }

  const current = cycles[0];
  const nextReset = current.end;
  const elapsed = Math.min(1, Math.max(0, (now.getTime() - current.start.getTime()) / WEEK_MS));
  const complete = cycles.filter((c) => c.kind === 'complete').reverse();
  const costs = complete.map((c) => c.cost);
  const recent = complete.slice(-4);
  const recentCost = mean(recent.map((c) => c.cost));
  const recentTokens = mean(recent.map((c) => c.tokens));

  const window = costs.slice(-TREND_WINDOW);
  const avgCost = mean(costs);
  const slope = window.length >= 3 ? slopeOf(window) : 0;
  const base = mean(window);
  const slopePct = window.length >= 3 && base > 0 ? slope / base : null;
  const trend = slopePct === null ? 'unknown' : slopePct > STEADY_BAND ? 'rising' : slopePct < -STEADY_BAND ? 'falling' : 'steady';
  const earlier = complete.slice(-8, -4).map((c) => c.cost);
  const shift = earlier.length >= 2 && mean(earlier) > 0 ? recentCost / mean(earlier) - 1 : null;
  const [intercept, k] = fitLine(window);

  return {
    cycles,
    complete,
    current,
    elapsed,
    nextReset,
    firstData: firstIx < 0 ? null : A.cal.date(Math.floor(firstIx / 24)),
    avgCost,
    avgTokens: mean(complete.map((c) => c.tokens)),
    medianCost: median(costs),
    recent,
    recentCost,
    recentTokens,
    slope,
    slopePct,
    trend,
    shift,
    forecast: window.length >= 3 ? Math.max(0, intercept + k * window.length) : complete.length ? avgCost : null,
    projected: elapsed >= 0.1 ? current.cost / elapsed : null,
    peak: complete.reduce<Cycle | null>((best, c) => (!best || c.cost > best.cost ? c : best), null),
  };
}

/** Value of the plan relative to its price, using the monthly equivalent of the recent weekly average. */
export function subsidy(d: Diagnostic, price: number | null) {
  const weekly = d.recent.length ? d.recentCost : 0;
  const monthly = weekly * WEEKS_PER_MONTH;
  const allTime = d.avgCost * WEEKS_PER_MONTH;
  return {
    weeks: d.recent.length,
    weekly,
    monthly,
    multiplier: price && price > 0 ? monthly / price : null,
    allTimeMultiplier: price && price > 0 && d.complete.length ? allTime / price : null,
    saved: price !== null ? monthly - price : null,
  };
}

/* --------------------------------------------------------------- formatting */

const SHORT_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Weekday, date and hour, for example "Mon Dec 1, 12 AM". */
export function stamp(d: Date): string {
  return `${SHORT_DAYS[d.getDay()]} ${dateShort(d)}, ${hourLabel(d.getHours())}`;
}

/** Inclusive date range of a cycle: its first day through the day of its last hour. */
function periodLabel(c: Cycle): string {
  return `${dateShort(c.start)} – ${dateShort(new Date(c.end.getTime() - HOUR_MS))}`;
}

function signed(v: number, digits = 0): string {
  const text = Math.abs(v * 100).toFixed(digits);
  return Number(text) === 0 ? `${text}%` : `${v > 0 ? '+' : '−'}${text}%`;
}

function countdown(ms: number): string {
  const h = Math.max(0, Math.round(ms / HOUR_MS));
  const d = Math.floor(h / 24);
  return d ? `${d}d ${h % 24}h` : `${h}h`;
}

export function multiple(x: number): string {
  return `${x >= 100 ? x.toFixed(0) : x >= 10 ? x.toFixed(1) : x.toFixed(2)}×`;
}

/** Show a change against a reference: red when spending rose, green when it fell. */
function costChange(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '<span class="delta none">–</span>';
  const tone = Math.abs(v) < 0.005 ? 'flat' : v > 0 ? 'up' : 'down';
  return `<span class="delta ${tone}">${signed(v)}</span>`;
}

/** Inline sparkline of the values, scaled to their own range. */
function sparkline(values: number[], w = 116, h = 36): string {
  if (values.length < 2) return '';
  const lo = Math.min(...values);
  const span = Math.max(...values) - lo || 1;
  const pts = values.map((v, i): [number, number] => [(i / (values.length - 1)) * (w - 6) + 3, h - 4 - ((v - lo) / span) * (h - 9)]);
  const line = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('');
  const last = pts[pts.length - 1];
  const area = `${line}L${last[0].toFixed(1)},${h}L${pts[0][0].toFixed(1)},${h}Z`;
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true">
    <path class="spark-area" d="${area}"/><path class="spark-line" d="${line}"/>
    <circle class="spark-dot" cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="2.8"/></svg>`;
}

/* -------------------------------------------------------------------- views */

/** Header controls: provider, weekly reset and plan price, inline with the page title. */
export function controlsHtml(
  providers: { index: number; label: string }[],
  selected: string,
  cfg: DiagCfg,
  weekStart: number,
): string {
  const days = Array.from({ length: 7 }, (_, i) => (weekStart + i) % 7);
  const hours = Array.from({ length: 24 }, (_, h) => h);
  return `<div class="diag-bar" id="diag-controls" role="group" aria-label="Diagnostics settings">
    <label class="field"><span>Provider</span>
      <span class="pill-select"><select id="diag-provider" aria-label="Provider">${[{ index: -1, label: 'All providers' }, ...providers]
        .map((p) => `<option value="${p.index}" ${String(p.index) === selected ? 'selected' : ''}>${esc(p.label)}</option>`)
        .join('')}</select></span></label>
    <span class="field" title="Seven-day cycles start at this local time; each response counts toward the hour it was produced."><span>Weekly reset</span>
      <span class="pill-select"><select id="diag-weekday" aria-label="Reset weekday">${days
        .map((d) => `<option value="${d}" ${d === cfg.weekday ? 'selected' : ''}>${WEEKDAYS[d]}</option>`)
        .join('')}</select></span>
      <span class="pill-select"><select id="diag-hour" aria-label="Reset hour">${hours
        .map((h) => `<option value="${h}" ${h === cfg.hour ? 'selected' : ''}>${hourLabel(h)}</option>`)
        .join('')}</select></span></span>
    <label class="field"><span>Monthly plan</span>
      <span class="pill-input"><span class="adorn">$</span><input id="diag-price" type="number" min="0" step="any" inputmode="decimal" placeholder="Price" value="${cfg.price ?? ''}" aria-label="Plan price in US dollars per month"><span class="unit">/ mo</span></span></label>
  </div>`;
}

function stat(label: string, value: string, sub: string, opts: { tone?: string; visual?: string; title?: string } = {}): string {
  return `<div class="stat"${opts.title ? ` title="${esc(opts.title)}"` : ''}><div class="stat-label">${label}</div>
    <div class="stat-row"><div class="stat-value num ${opts.tone ?? ''}">${value}</div>${opts.visual ?? ''}</div>
    <div class="stat-sub">${sub}</div></div>`;
}

/**
 * The running cycle (spend, projection and a meter against the average) followed
 * by the weekly average, trend, peak week and plan value. Each figure appears once.
 */
export function overviewHtml(d: Diagnostic, price: number | null): string {
  const n = d.complete.length;
  const spent = d.current.cost;
  const projected = d.projected;
  const avg = n ? d.avgCost : null;
  const vsAvg = projected !== null && avg !== null && avg > 0 ? projected / avg - 1 : null;
  const scale = Math.max(spent, projected ?? 0, avg ?? 0) * 1.08 || 1;
  const at = (v: number) => `${Math.min(100, (v / scale) * 100).toFixed(2)}%`;
  const projWidth = projected !== null && projected > spent ? ((projected - spent) / scale) * 100 : 0;
  const left = d.nextReset.getTime() - Date.now();
  const meter = `<div class="meter-track" role="img" aria-label="Spent ${usd(spent)}${projected === null ? '' : `, projected ${usd(projected)}`}${avg === null ? '' : `, average week ${usd(avg)}`}">
      <span class="meter-fill" style="width:${at(spent)}"></span>
      ${projWidth > 0 ? `<span class="meter-proj" style="left:${at(spent)};width:${projWidth.toFixed(2)}%"></span>` : ''}
      ${avg === null ? '' : `<span class="meter-avg" style="left:${at(avg)}" title="Average week ${usd(avg)}"></span>`}
    </div>`;
  const current = `<section class="card cycle-now">
    <div class="card-title"><h3>Current cycle</h3><span class="hint">${periodLabel(d.current)}</span></div>
    <div class="cycle-amount">
      <div class="stat-label">API-equivalent cost</div>
      <strong class="num">${usd(spent)}</strong>
      ${meter}
    </div>
    <dl>
      <div><dt>Projected total</dt><dd class="num">${projected === null ? 'After 10% elapsed' : usd(projected)}</dd></div>
      ${vsAvg === null ? '' : `<div><dt>Projection vs. average</dt><dd class="num ${vsAvg > 0.005 ? 'bad' : vsAvg < -0.005 ? 'good' : ''}">${signed(vsAvg)}</dd></div>`}
      <div><dt>Tokens</dt><dd class="num" title="${int(d.current.tokens)}">${compact(d.current.tokens)}</dd></div>
      <div><dt>Responses</dt><dd class="num">${int(d.current.responses)}</dd></div>
    </dl>
    <div class="cycle-reset" title="Resets ${stamp(d.nextReset)}"><span>${Math.round(d.elapsed * 100)}% elapsed</span><b>Resets in ${countdown(left)}</b></div>
  </section>`;

  const arrow = d.trend === 'rising' ? '↗' : d.trend === 'falling' ? '↘' : '→';
  const tone = d.trend === 'rising' ? 'bad' : d.trend === 'falling' ? 'good' : '';
  const s = subsidy(d, price);
  const plan =
    s.weeks === 0
      ? stat('Plan value', '–', 'Needs one complete week')
      : s.multiplier === null
        ? stat('Monthly API value', usd(s.monthly), `Last ${s.weeks} weeks · ${usd(s.weekly)} a week`, { title: 'Enter the plan price to see the multiplier' })
        : stat('Plan multiplier', multiple(s.multiplier), `${usd(s.monthly)} a month for ${usd(price!)}`, { tone: s.multiplier >= 1 ? 'good' : 'bad', title: `Last ${s.weeks} complete weeks${s.allTimeMultiplier === null ? '' : ` · all ${n} weeks ${multiple(s.allTimeMultiplier)}`}` });

  return `<section class="diag-overview" id="diag-overview" aria-label="Summary">
    ${current}
    <div class="card benchmarks">
    ${stat('Average week', n ? usd(d.avgCost) : '–', n ? `Median ${usd(d.medianCost)} · ${n} ${n === 1 ? 'week' : 'weeks'}` : 'Needs one complete week')}
    ${stat('Weekly cost trend', d.slopePct === null ? '–' : `${arrow} ${signed(d.slopePct, 1)}`, d.slopePct === null ? 'Needs 3 complete weeks' : `Last ${Math.min(TREND_WINDOW, n)} weeks · ${d.trend}`, { tone, visual: sparkline(d.complete.slice(-TREND_WINDOW).map((c) => c.cost)) })}
    ${stat('Peak week', d.peak ? usd(d.peak.cost) : '–', d.peak ? `${periodLabel(d.peak)}${d.avgCost > 0 ? ` · ${multiple(d.peak.cost / d.avgCost)} avg` : ''}` : 'No complete week yet')}
    ${plan}
    </div>
  </section>`;
}

type Metric = 'cost' | 'tokens';

function cycleTone(c: Cycle, metric: Metric, avg: number): string {
  if (c.kind !== 'complete') return c.kind;
  if (c[metric] < avg * 0.9) return 'low';
  if (c[metric] > avg * 1.1) return 'high';
  return 'typical';
}

/** Every reset cycle with status, usage, cost and the change against average and previous week. */
export function tableHtml(d: Diagnostic, metric: Metric): string {
  const avg = metric === 'cost' ? d.avgCost : d.avgTokens;
  const rows = d.cycles.slice(0, 26);
  const max = Math.max(1e-9, ...rows.map((c) => c[metric]));
  const previousOf = new Map(d.complete.map((c, i) => [c, d.complete[i - 1]]));
  const status = (k: CycleKind) =>
    k === 'current'
      ? '<span class="status cur">In progress</span>'
      : k === 'partial'
        ? '<span class="status partial" title="Usage records begin inside this cycle">Partial</span>'
        : '<span class="status ok">Complete</span>';
  const body = rows
    .map((c) => {
      const prev = previousOf.get(c);
      const vsAvg = d.avgCost > 0 && c.kind === 'complete' ? c.cost / d.avgCost - 1 : null;
      const vsPrev = prev && prev.cost > 0 && c.kind === 'complete' ? c.cost / prev.cost - 1 : null;
      const share = (c[metric] / max) * 100;
      const bar = `<span class="cost-bar ${cycleTone(c, metric, avg)}" aria-hidden="true"><i style="width:${share.toFixed(1)}%"></i></span>`;
      return `<tr class="${c.kind}">
        <td class="left">${periodLabel(c)}</td>
        <td class="left">${status(c.kind)}</td>
        <td class="num" title="${int(c.tokens)} tokens"><div class="cost-cell">${metric === 'tokens' ? bar : ''}<span class="cycle-tokens">${compact(c.tokens)}</span></div></td>
        <td class="num">${int(c.responses)}</td>
        <td class="num per-response">${c.responses ? compact(c.tokens / c.responses) : '–'}</td>
        <td><div class="cost-cell num">${metric === 'cost' ? bar : ''}<span class="cost-value">${usd(c.cost)}</span></div></td>
        <td>${c.kind === 'complete' ? costChange(vsAvg) : '<span class="delta none">–</span>'}</td>
        <td>${c.kind === 'complete' ? costChange(vsPrev) : '<span class="delta none">–</span>'}</td>
      </tr>`;
    })
    .join('');
  return `<section class="card card-pad diag-table-card">
    <div class="card-title"><h3>Weekly cycles</h3><span class="hint">Cost comparisons use complete weeks only</span></div>
    <div class="table-scroll"><table class="models diag-table">
      <thead><tr>
        <th class="left">Cycle</th><th class="left">Status</th><th>Tokens</th><th>Responses</th><th class="per-response">Tokens / response</th>
        <th>API-equivalent cost</th>
        <th title="Change against the average of complete cycles">vs. average</th>
        <th title="Change against the previous complete cycle">vs. previous</th>
      </tr></thead>
      <tbody>${body}</tbody>
    </table></div>
  </section>`;
}

/* -------------------------------------------------------------------- chart */

const SVG = 'http://www.w3.org/2000/svg';

function node<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const e = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  return e;
}

/** Smallest round step (1, 2, 2.5 or 5 times a power of ten) not below `v`. */
function niceStep(v: number): number {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  const f = v / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p;
}

/** Bar per reset cycle (oldest left) with direct labels when space permits. */
export function cycleChart(host: HTMLElement, d: Diagnostic, metric: Metric): void {
  host.replaceChildren();
  const fmt = metric === 'cost' ? (v: number) => usd(v) : (v: number) => compact(v);
  const cycles = d.cycles.slice(0, 20).reverse();
  const n = cycles.length;
  const width = Math.max(340, host.clientWidth || 880);
  const height = 164;
  const values = cycles.map((c) => c[metric]);
  const avg = metric === 'cost' ? d.avgCost : d.avgTokens;
  const labels = values.map(fmt);
  const direct = width / n >= Math.max(48, ...labels.map((label) => label.length * 7 + 8));
  const m = { l: direct ? 0 : 52, r: direct ? 0 : 16, t: 18, b: 22 };
  const peak = Math.max(...values);
  const step = niceStep(peak / 3);
  const ticks = Math.max(1, Math.ceil(peak / step));
  const max = direct ? peak || 1 : step * ticks;
  const tick = metric === 'cost' ? (v: number) => (v >= 1000 ? `$${compact(v)}` : `$${step < 1 ? v.toFixed(2) : Math.round(v)}`) : (v: number) => compact(v);
  const plotW = width - m.l - m.r;
  const plotH = height - m.t - m.b;
  const bw = plotW / n;
  const barW = Math.min(96, bw - Math.min(12, bw * 0.2));
  const y = (v: number) => m.t + (1 - v / max) * plotH;
  const svg = node('svg', { viewBox: `0 0 ${width} ${height}`, width, height, class: 'chart diag-chart', role: 'img', 'aria-label': `Usage per weekly reset cycle, ${fmt(avg)} average` });

  const defs = node('defs', {});
  const hatch = node('pattern', { id: 'diag-hatch', width: 7, height: 7, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' });
  hatch.appendChild(node('rect', { width: 7, height: 7, class: 'hatch-bg' }));
  hatch.appendChild(node('line', { x1: 0, y1: 0, x2: 0, y2: 7, class: 'hatch-ink' }));
  defs.appendChild(hatch);
  svg.appendChild(defs);

  for (let i = 0; !direct && i <= ticks; i++) {
    const v = step * i;
    svg.appendChild(node('line', { x1: m.l, x2: width - m.r, y1: y(v), y2: y(v), class: i === 0 ? 'axis' : 'grid' }));
    const t = node('text', { x: m.l - 8, y: y(v) + 3.5, class: 'tick', 'text-anchor': 'end' });
    t.textContent = tick(v);
    svg.appendChild(t);
  }
  const labelEvery = direct ? 1 : Math.max(1, Math.ceil(n / Math.max(1, Math.floor(plotW / 56))));
  cycles.forEach((c, i) => {
    if ((n - 1 - i) % labelEvery) return;
    const t = node('text', { x: m.l + (i + 0.5) * bw, y: height - 6, class: 'tick', 'text-anchor': 'middle' });
    t.textContent = dateShort(c.start);
    svg.appendChild(t);
  });

  cycles.forEach((c, i) => {
    const x = m.l + (i + 0.5) * bw - barW / 2;
    const v = c[metric];
    const h = v ? Math.max(2, y(0) - y(v)) : 0;
    const top = y(0) - h;
    const r = Math.min(4, barW / 2, h);
    if (direct) {
      const label = node('text', { x: x + barW / 2, y: top - 6, class: 'bar-label', 'text-anchor': 'middle' });
      label.textContent = labels[i];
      svg.appendChild(label);
    }
    if (h > 0) {
      svg.appendChild(node('path', {
        d: `M${x},${y(0)} V${top + r} Q${x},${top} ${x + r},${top} H${x + barW - r} Q${x + barW},${top} ${x + barW},${top + r} V${y(0)} Z`,
        class: `cycle-bar ${cycleTone(c, metric, avg)}`,
      }));
    }
  });

  cycles.forEach((c, i) => {
    const hit = node('rect', { x: m.l + i * bw, y: m.t, width: bw, height: plotH, class: 'bar-hit' });
    hit.addEventListener('mousemove', (ev) => {
      const status = c.kind === 'current' ? 'In progress' : c.kind === 'partial' ? 'Partial: records begin inside this cycle' : 'Complete';
      const rows = [
        `<div class="tt-row">API-equivalent cost<b>${usd(c.cost)}</b></div>`,
        `<div class="tt-row">Tokens<b>${compact(c.tokens)}</b></div>`,
        `<div class="tt-row">Responses<b>${int(c.responses)}</b></div>`,
        c.kind === 'complete' && avg > 0 ? `<div class="tt-row">Versus average<b>${signed(c[metric] / avg - 1)}</b></div>` : '',
        c.kind === 'current' && d.projected !== null ? `<div class="tt-row">Projected total<b>${usd(d.projected)}</b></div>` : '',
      ].join('');
      showTip(`<div class="tt-title">${stamp(c.start)} → ${stamp(c.end)}</div><div class="tt-main">${status}</div>${rows}`, ev.clientX, ev.clientY);
    });
    hit.addEventListener('mouseleave', hideTip);
    svg.appendChild(hit);
  });
  host.appendChild(svg);
}

/** Chart panel: metric switch, plot area and a legend listing only the series present. */
export function chartCardHtml(d: Diagnostic, metric: Metric): string {
  const fmt = metric === 'cost' ? (v: number) => usd(v) : (v: number) => compact(v);
  const shown = d.cycles.slice(0, 20);
  const projected = metric === 'cost' ? d.projected : d.elapsed >= 0.1 ? d.current.tokens / d.elapsed : null;
  const avg = metric === 'cost' ? d.avgCost : d.avgTokens;
  const recent = d.complete.slice(-TREND_WINDOW).map((c) => c[metric]);
  const baseline = mean(recent);
  const trend = recent.length >= 3 && baseline > 0 ? signed(slopeOf(recent) / baseline, 1) : null;
  const items = [
    d.complete.length ? `<span>Average <b>${fmt(avg)}</b></span>` : '',
    trend ? `<span title="Weekly trend over the last ${recent.length} complete cycles">Trend <b>${trend} / wk</b></span>` : '',
    projected !== null ? `<span>Projected <b>${fmt(projected)}</b></span>` : '',
  ].join('');
  const key = [
    d.complete.length ? '<span><i class="lg low"></i>Over 10% below</span><span><i class="lg typical"></i>Within 10% of average</span><span><i class="lg high"></i>Over 10% above</span>' : '',
    '<span><i class="lg current"></i>In progress</span>',
    shown.some((c) => c.kind === 'partial') ? '<span><i class="lg partial"></i>Partial</span>' : '',
  ].join('');
  return `<section class="card card-pad diag-chart-card" id="diag-chart-card">
    <div class="card-title">
      <h3>Usage per cycle</h3>
      <div class="chart-summary num">${items}</div>
      <div class="segmented small" role="group" aria-label="Chart metric">${(['cost', 'tokens'] as const)
        .map((m) => `<button data-diag-metric="${m}" aria-pressed="${metric === m}">${m === 'cost' ? 'Cost' : 'Tokens'}</button>`)
        .join('')}</div>
    </div>
    <div class="chart-host diag-chart-host" id="diag-chart"></div>
    <div class="legend diag-legend">${key}</div>
  </section>`;
}
