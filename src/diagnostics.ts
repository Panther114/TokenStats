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

export function stamp(d: Date): string {
  return `${SHORT_DAYS[d.getDay()]} ${dateShort(d)}, ${hourLabel(d.getHours())}`;
}

function signed(v: number, digits = 0): string {
  const text = Math.abs(v * 100).toFixed(digits);
  return Number(text) === 0 ? `${text}%` : `${v > 0 ? '+' : '−'}${text}%`;
}

function countdown(ms: number): string {
  const h = Math.max(0, Math.round(ms / 3_600_000));
  const d = Math.floor(h / 24);
  return d ? `${d}d ${h % 24}h` : `${h}h`;
}

export function multiple(x: number): string {
  return `${x >= 100 ? x.toFixed(0) : x >= 10 ? x.toFixed(1) : x.toFixed(2)}×`;
}

/* -------------------------------------------------------------------- views */

export function controlsHtml(
  providers: { index: number; label: string }[],
  selected: string,
  cfg: DiagCfg,
  weekStart: number,
): string {
  const days = Array.from({ length: 7 }, (_, i) => (weekStart + i) % 7);
  const hours = Array.from({ length: 24 }, (_, h) => h);
  return `<div class="card diag-controls" id="diag-controls">
    <label class="field"><span>Provider</span>
      <select id="diag-provider">${[{ index: -1, label: 'All providers' }, ...providers]
        .map((p) => `<option value="${p.index}" ${String(p.index) === selected ? 'selected' : ''}>${esc(p.label)}</option>`)
        .join('')}</select></label>
    <div class="field"><span>Weekly reset</span>
      <div class="field-row">
        <select id="diag-weekday" aria-label="Reset weekday">${days.map((d) => `<option value="${d}" ${d === cfg.weekday ? 'selected' : ''}>${WEEKDAYS[d]}</option>`).join('')}</select>
        <span class="muted">at</span>
        <select id="diag-hour" aria-label="Reset hour">${hours.map((h) => `<option value="${h}" ${h === cfg.hour ? 'selected' : ''}>${hourLabel(h)}</option>`).join('')}</select>
      </div></div>
    <label class="field"><span>Plan price</span>
      <div class="field-row price"><span class="adorn">$</span><input id="diag-price" type="number" min="0" step="any" inputmode="decimal" placeholder="e.g. 200" value="${cfg.price ?? ''}" aria-label="Plan price in US dollars per month"><span class="muted">per month</span></div></label>
    <p class="field-note">Cycles are seven days long and start at the selected local weekday and hour. Usage is attributed by the hour of each response.</p>
  </div>`;
}

function kpi(label: string, value: string, sub: string, cls = ''): string {
  return `<div class="kpi"><div class="label">${label}</div><div class="value ${cls} num">${value}</div><div class="sub">${sub}</div></div>`;
}

export function kpisHtml(d: Diagnostic): string {
  const c = d.current;
  const left = d.nextReset.getTime() - Date.now();
  const arrow = d.trend === 'rising' ? '↗' : d.trend === 'falling' ? '↘' : d.trend === 'steady' ? '→' : '–';
  const trendValue = d.slopePct === null ? '–' : `${arrow} ${signed(d.slopePct, 1)}<small> / week</small>`;
  const trendLabel = { rising: 'Rising', falling: 'Falling', steady: 'Steady', unknown: 'Needs 3 complete weeks' }[d.trend];
  const shift = d.shift === null ? trendLabel : `${trendLabel} · last 4 vs prior ${Math.min(4, d.complete.length - 4)}: ${signed(d.shift)}`;
  const vsAvg = d.projected !== null && d.avgCost > 0 ? ` · ${signed(d.projected / d.avgCost - 1)} vs average` : '';
  return `<div class="card kpis diag-kpis">
    ${kpi('Current cycle', usd(c.cost), `${Math.round(d.elapsed * 100)}% elapsed · resets in ${countdown(left)}`)}
    ${kpi('Projected this cycle', d.projected === null ? '–' : usd(d.projected), d.projected === null ? 'Available after 10% of the cycle' : `At the current pace${vsAvg}`)}
    ${kpi('Average per week', d.complete.length ? usd(d.avgCost) : '–', d.complete.length ? `${d.complete.length} complete ${d.complete.length === 1 ? 'week' : 'weeks'} · median ${usd(d.medianCost)}` : 'No complete cycle yet')}
    ${kpi('Last 4 weeks average', d.recent.length ? usd(d.recentCost) : '–', d.recent.length ? `${d.recent.length} ${d.recent.length === 1 ? 'week' : 'weeks'} · ${compact(d.recentTokens)} tokens per week` : 'No complete cycle yet')}
    ${kpi('Spending trend', trendValue, shift, d.trend)}
    ${kpi('Peak week', d.peak ? usd(d.peak.cost) : '–', d.peak ? `${dateShort(d.peak.start)} – ${dateShort(new Date(d.peak.end.getTime() - 3_600_000))}` : 'No complete cycle yet')}
  </div>`;
}

export function subsidyHtml(d: Diagnostic, price: number | null): string {
  const s = subsidy(d, price);
  const body = s.weeks === 0
    ? `<p class="muted pad">A multiplier needs at least one complete reset week of usage.</p>`
    : price === null || price <= 0
      ? `<p class="muted pad">Enter the monthly plan price to estimate how much API value the plan returns.</p>
         <dl class="facts"><div><dt>Average weekly value (last ${s.weeks})</dt><dd class="num">${usd(s.weekly)}</dd></div>
         <div><dt>Monthly equivalent</dt><dd class="num">${usd(s.monthly)}</dd></div></dl>`
      : `<div class="mult"><div class="mult-value num">${multiple(s.multiplier!)}</div>
           <div class="mult-sub">API value returned per $1 paid</div></div>
         <div class="compare" role="img" aria-label="Plan price compared with API-equivalent value">
           <div class="cmp-row"><span>Plan price</span><span class="cmp-bar"><i style="width:${Math.max(1.5, 100 / Math.max(1, s.multiplier!))}%"></i></span><b class="num">${usd(price)}</b></div>
           <div class="cmp-row"><span>API value</span><span class="cmp-bar"><i class="value" style="width:100%"></i></span><b class="num">${usd(s.monthly)}</b></div>
         </div>
         <dl class="facts">
           <div><dt>Average weekly value (last ${s.weeks} ${s.weeks === 1 ? 'week' : 'weeks'})</dt><dd class="num">${usd(s.weekly)}</dd></div>
           <div><dt>Monthly equivalent (× 52 ÷ 12)</dt><dd class="num">${usd(s.monthly)}</dd></div>
           <div><dt>${s.saved! >= 0 ? 'Subsidy' : 'Overpayment'} per month</dt><dd class="num ${s.saved! >= 0 ? 'good' : 'bad'}">${usd(Math.abs(s.saved!))}</dd></div>
           <div><dt>Multiplier over all ${d.complete.length} complete ${d.complete.length === 1 ? 'week' : 'weeks'}</dt><dd class="num">${s.allTimeMultiplier === null ? '–' : multiple(s.allTimeMultiplier)}</dd></div>
         </dl>${s.weeks < 4 ? `<p class="field-note pad">Only ${s.weeks} complete ${s.weeks === 1 ? 'week is' : 'weeks are'} available, so the estimate is less reliable.</p>` : ''}`;
  return `<div class="card card-pad subsidy" id="diag-subsidy">
    <div class="card-title"><h3>Subsidy estimate</h3><span class="hint">Average of the last 4 complete weeks</span></div>${body}</div>`;
}

export function tableHtml(d: Diagnostic, metric: 'cost' | 'tokens'): string {
  const rows = d.cycles.slice(0, 26);
  const max = Math.max(1e-9, ...rows.map((c) => c[metric]));
  const byCycle = new Map(d.complete.map((c, i) => [c, d.complete[i - 1]]));
  const chip = (k: CycleKind) =>
    k === 'current' ? '<span class="chip st cur">In progress</span>' : k === 'partial' ? '<span class="chip st" title="Usage records begin inside this cycle">Partial</span>' : '<span class="chip st ok">Complete</span>';
  const body = rows
    .map((c) => {
      const prev = byCycle.get(c);
      const delta = prev && prev.cost > 0 && c.kind === 'complete' ? signed(c.cost / prev.cost - 1) : '–';
      const vs = d.avgCost > 0 && c.kind === 'complete' ? signed(c.cost / d.avgCost - 1) : '–';
      return `<tr class="${c.kind}">
        <td class="left"><b>${stamp(c.start)}</b> <span class="muted">→ ${stamp(c.end)}</span></td>
        <td class="left">${chip(c.kind)}</td>
        <td>${compact(c.tokens)}</td><td>${int(c.responses)}</td>
        <td><div class="share"><span class="num"><b>${usd(c.cost)}</b></span><span class="bar"><span style="width:${((c[metric] / max) * 100).toFixed(1)}%"></span></span></div></td>
        <td class="${vs.startsWith('+') ? 'up' : vs.startsWith('−') ? 'down' : ''}">${vs}</td>
        <td class="${delta.startsWith('+') ? 'up' : delta.startsWith('−') ? 'down' : ''}">${delta}</td>
      </tr>`;
    })
    .join('');
  return `<div class="card"><div class="table-scroll"><table class="models diag-table">
    <thead><tr><th class="left">Reset cycle</th><th class="left">Status</th><th>Tokens</th><th>Responses</th><th>API-equivalent cost</th><th title="Difference to the average of complete cycles">vs average</th><th title="Difference to the previous complete cycle">vs previous</th></tr></thead>
    <tbody>${body}</tbody></table></div>
    <div class="table-foot">Complete cycles are used for every average and for the trend. The in-progress cycle and a first cycle that begins before the usage records are excluded.</div></div>`;
}

/* -------------------------------------------------------------------- chart */

const SVG = 'http://www.w3.org/2000/svg';

function node<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const e = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  return e;
}

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  const f = v / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p;
}

/** Bar per reset cycle (oldest left) with the average of complete cycles, the fitted trend and the running cycle's projection. */
export function cycleChart(host: HTMLElement, d: Diagnostic, metric: 'cost' | 'tokens'): void {
  host.replaceChildren();
  const fmt = metric === 'cost' ? (v: number) => usd(v) : (v: number) => compact(v);
  const cycles = d.cycles.slice(0, 20).reverse();
  const n = cycles.length;
  const width = Math.max(320, host.clientWidth || 640);
  const height = 220;
  const m = { l: 56, r: 16, t: 12, b: 26 };
  const projected = metric === 'cost' ? d.projected : d.elapsed >= 0.1 ? d.current.tokens / d.elapsed : null;
  const values = cycles.map((c) => c[metric]);
  const avg = mean(d.complete.map((c) => c[metric]));
  const max = niceMax(Math.max(...values, projected ?? 0, avg) * 1.04);
  const plotW = width - m.l - m.r;
  const bw = plotW / n;
  const barW = Math.max(6, Math.min(44, bw - 6));
  const y = (v: number) => m.t + (1 - v / max) * (height - m.t - m.b);
  const svg = node('svg', { viewBox: `0 0 ${width} ${height}`, width, height, class: 'chart', role: 'img', 'aria-label': 'Usage per weekly reset cycle' });

  for (let i = 0; i <= 4; i++) {
    const v = (max * i) / 4;
    svg.appendChild(node('line', { x1: m.l, x2: width - m.r, y1: y(v), y2: y(v), class: i === 0 ? 'axis' : 'grid' }));
    const t = node('text', { x: m.l - 8, y: y(v) + 4, class: 'tick', 'text-anchor': 'end' });
    t.textContent = fmt(v);
    svg.appendChild(t);
  }
  const labelEvery = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(plotW / 64))));
  cycles.forEach((c, i) => {
    if ((n - 1 - i) % labelEvery) return;
    const t = node('text', { x: m.l + (i + 0.5) * bw, y: height - 7, class: 'tick', 'text-anchor': 'middle' });
    t.textContent = dateShort(c.start);
    svg.appendChild(t);
  });

  cycles.forEach((c, i) => {
    const x = m.l + (i + 0.5) * bw - barW / 2;
    const v = c[metric];
    const top = y(v);
    const h = Math.max(v > 0 ? 1 : 0, y(0) - top);
    const r = Math.min(4, barW / 2, h);
    if (c.kind === 'current' && projected !== null && projected > v) {
      const py = y(projected);
      svg.appendChild(node('rect', { x, y: py, width: barW, height: top - py, rx: 4, class: 'bar-proj' }));
    }
    if (h > 0) {
      svg.appendChild(node('path', {
        d: `M${x},${y(0)} V${top + r} Q${x},${top} ${x + r},${top} H${x + barW - r} Q${x + barW},${top} ${x + barW},${top + r} V${y(0)} Z`,
        class: `bar-${c.kind}`,
      }));
    }
  });

  const fit = d.complete.slice(-12);
  if (fit.length >= 3) {
    const [b0, b1] = fitLine(fit.map((c) => c[metric]));
    const first = cycles.indexOf(fit[0]);
    const pts = fit.map((_, k) => `${m.l + (first + k + 0.5) * bw},${y(Math.max(0, b0 + b1 * k))}`).join(' ');
    svg.appendChild(node('polyline', { points: pts, class: 'trend-line' }));
  }
  if (d.complete.length) {
    svg.appendChild(node('line', { x1: m.l, x2: width - m.r, y1: y(avg), y2: y(avg), class: 'avg-line' }));
    const t = node('text', { x: width - m.r - 2, y: y(avg) - 5, class: 'tick avg-label', 'text-anchor': 'end' });
    t.textContent = `Average ${fmt(avg)}`;
    svg.appendChild(t);
  }

  cycles.forEach((c, i) => {
    const hit = node('rect', { x: m.l + i * bw, y: m.t, width: bw, height: height - m.t - m.b, fill: 'transparent', class: 'bar-hit' });
    hit.addEventListener('mousemove', (ev) => {
      const status = c.kind === 'current' ? 'In progress' : c.kind === 'partial' ? 'Partial: records begin inside this cycle' : 'Complete';
      const rows = [
        `<div class="tt-row">API-equivalent cost<b>${usd(c.cost)}</b></div>`,
        `<div class="tt-row">Tokens<b>${compact(c.tokens)}</b></div>`,
        `<div class="tt-row">Responses<b>${int(c.responses)}</b></div>`,
        c.kind === 'complete' && d.avgCost > 0 ? `<div class="tt-row">Versus average<b>${signed(c.cost / d.avgCost - 1)}</b></div>` : '',
        c.kind === 'current' && d.projected !== null ? `<div class="tt-row">Projected total<b>${usd(d.projected)}</b></div>` : '',
      ].join('');
      showTip(`<div class="tt-title">${stamp(c.start)} → ${stamp(c.end)}</div><div class="tt-main">${status}</div>${rows}`, ev.clientX, ev.clientY);
    });
    hit.addEventListener('mouseleave', hideTip);
    svg.appendChild(hit);
  });
  host.appendChild(svg);
}

export function chartCardHtml(metric: 'cost' | 'tokens'): string {
  return `<div class="card card-pad" id="diag-chart-card">
    <div class="card-title chart-controls"><div><h3>Usage per reset cycle</h3><div class="hint">Most recent 20 cycles</div></div>
      <div class="segmented small" role="group" aria-label="Chart metric">${(['cost', 'tokens'] as const)
        .map((m) => `<button data-diag-metric="${m}" aria-pressed="${metric === m}">${m === 'cost' ? 'Cost' : 'Tokens'}</button>`)
        .join('')}</div></div>
    <div class="chart-host" id="diag-chart"></div>
    <div class="legend diag-legend">
      <span><i class="lg complete"></i>Complete</span><span><i class="lg current"></i>In progress</span><span><i class="lg partial"></i>Partial</span>
      <span><i class="lg proj"></i>Projection</span><span><i class="lg avg"></i>Average</span><span><i class="lg trend"></i>Trend</span>
    </div></div>`;
}
