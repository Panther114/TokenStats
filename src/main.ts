import './styles.css';
import './diagnostics.css';
import { appReady, appVersion, getProviders, loadReport, refreshPricing, resetProviders, setProviders } from './api';
import { cumulativeChart, heatmap, hideTip, hourBars, stackedBars, widthHint, type Series } from './charts';
import { Analytics, RANGES, isoDay, parseDay, rangeWindow, type CustomRange, type Metric, type ModelRow, type RangeKey, type Totals, type Window } from './compute';
import { dailySeries, type DailyGroup } from './daily';
import { compact, dateShort, duration, esc, hourLabel, hourRange, int, pct, pct2, rate, relativeTime, usd } from './format';
import { DEFAULT_DIAG, chartCardHtml, controlsHtml, cycleChart, diagnose, overviewHtml, tableHtml, type DiagCfg } from './diagnostics';
import { icon } from './icons';
import type { CatalogEntry, ProviderConfig, Report } from './types';

/* --------------------------------------------------------------- settings */

interface Settings {
  theme: 'system' | 'light' | 'dark';
  range: RangeKey;
  metric: Metric;
  dailyMetric: 'tokens' | 'cost';
  dailyGroup: DailyGroup;
  spendScale: 'linear' | 'log';
  custom: CustomRange | null;
  weekStart: 0 | 1;
  heatmapColor: string | null;
  pricingCheckedAt: number;
  diagProvider: string;
  diagMetric: 'cost' | 'tokens';
  diagCfg: Record<string, DiagCfg>;
}

const DEFAULTS: Settings = { theme: 'system', range: '30d', metric: 'tokens', dailyMetric: 'tokens', dailyGroup: 'harness', spendScale: 'linear', custom: null, weekStart: 1, heatmapColor: null, pricingCheckedAt: 0, diagProvider: 'all', diagMetric: 'cost', diagCfg: {} };
const STORE_KEY = 'tokenstats.settings.v2';

function loadSettings(): Settings {
  try {
    const loaded = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(STORE_KEY) || '{}') } as Settings;
    if (loaded.dailyGroup !== 'harness' && loaded.dailyGroup !== 'model') loaded.dailyGroup = 'harness';
    return loaded;
  } catch {
    return { ...DEFAULTS };
  }
}

function saveSettings(): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(settings));
  } catch {
    /* storage unavailable: settings last for this session only */
  }
}

const settings = loadSettings();

const HEATMAP_PRESETS: { name: string; color: string | null }[] = [
  { name: 'Provider colors', color: null },
  { name: 'Contribution green', color: '#2da44e' },
  { name: 'Ember', color: '#eb6834' },
  { name: 'Ocean', color: '#2a78d6' },
  { name: 'Iris', color: '#7c5cff' },
  { name: 'Rose', color: '#e5487d' },
  { name: 'Graphite', color: '#7a7a80' },
];

/* ------------------------------------------------------------------ state */

let report: Report | null = null;
let A: Analytics | null = null;
let view: 'dashboard' | 'diagnostics' = 'dashboard';
let loading = false;
let lastLoad = 0;
let loadError: string | null = null;
let modelFilter: number | null = null;
let providers: ProviderConfig[] = [];
let catalog: CatalogEntry[] = [];
let version = '';
let providerError = '';
let editing: string | null = null;
type ModelSortKey = keyof ModelRow | 'combinedInput';
let modelSort: { key: ModelSortKey; dir: 1 | -1 } = { key: 'cost', dir: -1 };

const app = document.getElementById('app')!;

function color(h: number): string {
  return report?.harnesses[h]?.color ?? '#888888';
}

function applyTheme(): void {
  const root = document.documentElement;
  if (settings.theme === 'system') delete root.dataset.theme;
  else root.dataset.theme = settings.theme;
}

function providerIcon(id: string, c: string): string {
  return `<span class="picon" style="--c:${c}">${icon(id)}</span>`;
}

/* ------------------------------------------------------------------ icons */

const ICON = {
  logo: `<svg viewBox="0 0 64 64" aria-hidden="true"><rect x="2" y="2" width="60" height="60" rx="15" fill="currentColor" opacity=".07"/><g fill="#e07a52"><rect x="13" y="13" width="10" height="10" rx="2.6" opacity=".3"/><rect x="27" y="13" width="10" height="10" rx="2.6" opacity=".6"/><rect x="41" y="13" width="10" height="10" rx="2.6"/><rect x="13" y="27" width="10" height="10" rx="2.6" opacity=".6"/><rect x="27" y="27" width="10" height="10" rx="2.6"/><rect x="41" y="27" width="10" height="10" rx="2.6" opacity=".3"/><rect x="13" y="41" width="10" height="10" rx="2.6"/><rect x="27" y="41" width="10" height="10" rx="2.6" opacity=".3"/><rect x="41" y="41" width="10" height="10" rx="2.6" opacity=".6"/></g></svg>`,
  refresh: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>`,
  settings: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/></svg>`,
  close: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>`,
};

/* ---------------------------------------------------------------- render */

function currentWindow(): Window {
  return rangeWindow(settings.range, A!.cal, settings.custom ?? undefined);
}

function render(): void {
  hideTip();
  if (!report || !A) {
    app.innerHTML = `${topbar()}<main>${
      loadError ? `<div class="error-box"><b>Data could not be loaded.</b><div class="muted">${esc(loadError)}</div></div>` : `<div class="skeleton">Scanning local usage logs…</div>`
    }</main>${drawer()}`;
    bindChrome();
    return;
  }
  if (view === 'diagnostics') {
    app.innerHTML = `${topbar()}<main class="diag">${diagnosticsPage()}</main>${drawer()}`;
    bindChrome();
    drawDiagChart();
    return;
  }
  const w = currentWindow();
  const all = A.totals(-1, w);
  const per = report.harnesses.map((_, i) => A!.totals(i, w));
  app.innerHTML = `${topbar()}<main>
    ${overview(all, w)}
    ${harnessSection(per)}
    <section class="chart-row">
      <div class="card card-pad">
        <div class="card-title chart-controls">
          <div><h3>Cumulative API-equivalent spend</h3><div class="hint">List prices for the recorded token counts</div></div>
          <div class="segmented small" role="group" aria-label="Cumulative spend scale">
            <button data-spend-scale="linear" aria-pressed="${settings.spendScale === 'linear'}" aria-controls="cum-chart">Linear</button>
            <button data-spend-scale="log" aria-pressed="${settings.spendScale === 'log'}" aria-controls="cum-chart" title="Logarithmic scale">Log</button>
          </div>
        </div>
        <div class="chart-host" id="cum-chart"></div>
      </div>
      <div class="card card-pad">
        <div class="card-title"><h3>Activity by hour</h3><span class="hint">Messages per local hour</span></div>
        <div class="chart-host" id="hour-chart"></div>
        <div class="hour-meta"><span>Peak <b>${all.peakHour === null ? '–' : hourRange(all.peakHour)}</b></span><span class="num">${int(all.messages)} messages</span></div>
      </div>
    </section>
    ${dailySection(w)}
    ${modelsSection(w)}
    ${evernightCredits(w)}
    ${footer()}
  </main>${drawer()}`;
  bindChrome();
  drawCharts(w, all);
}

/* ------------------------------------------------------------- diagnostics */

function diagTarget(): { index: number; key: string } {
  const i = report!.harnesses.findIndex((h) => h.id === settings.diagProvider);
  return i < 0 ? { index: -1, key: 'all' } : { index: i, key: settings.diagProvider };
}

function diagCfg(): DiagCfg {
  return settings.diagCfg[diagTarget().key] ?? DEFAULT_DIAG;
}

function setDiagCfg(patch: Partial<DiagCfg>): void {
  settings.diagCfg[diagTarget().key] = { ...diagCfg(), ...patch };
  saveSettings();
}

function diagnosticsPage(): string {
  const t = diagTarget();
  const cfg = diagCfg();
  const providersList = report!.harnesses.map((h, index) => ({ index, label: h.label })).filter((p) => report!.harnesses[p.index].found);
  return `<section class="diag-head">
    <div class="section-head"><h2>Diagnostics</h2>${controlsHtml(providersList, String(t.index), cfg, settings.weekStart)}</div>
  </section>
  <div id="diag-body">${diagBody()}</div>`;
}

function diagBody(): string {
  const d = diagnose(A!, diagTarget().index, diagCfg());
  const empty = !d.firstData;
  if (empty) return `<div class="card card-pad notice">No usage has been recorded for this provider.</div>`;
  const unpriced = d.cycles.some((c) => c.tokens > 0) && !d.cycles.some((c) => c.cost >= 0.005);
  const notice = unpriced
    ? `<div class="card card-pad notice">No public API price applies to this provider's models, so costs read $0. Token counts are still complete.</div>`
    : '';
  return `${notice}${overviewHtml(d, diagCfg().price)}
    ${chartCardHtml(d, settings.diagMetric)}
    ${tableHtml(d, settings.diagMetric)}`;
}

function drawDiagChart(): void {
  const host = document.getElementById('diag-chart');
  if (!host || !A || !report) return;
  cycleChart(host, diagnose(A, diagTarget().index, diagCfg()), settings.diagMetric);
}

function refreshDiagBody(): void {
  hideTip();
  const body = document.getElementById('diag-body');
  if (!body) return;
  body.innerHTML = diagBody();
  drawDiagChart();
}

function bindDiagnostics(): void {
  const on = (id: string, ev: string, fn: (el: HTMLInputElement | HTMLSelectElement) => void) =>
    document.getElementById(id)?.addEventListener(ev, (e) => fn(e.target as HTMLInputElement));
  on('diag-provider', 'change', (el) => {
    settings.diagProvider = Number(el.value) < 0 ? 'all' : report!.harnesses[Number(el.value)].id;
    saveSettings();
    render();
  });
  on('diag-weekday', 'change', (el) => {
    setDiagCfg({ weekday: Number(el.value) });
    refreshDiagBody();
  });
  on('diag-hour', 'change', (el) => {
    setDiagCfg({ hour: Number(el.value) });
    refreshDiagBody();
  });
  on('diag-price', 'input', (el) => {
    const v = parseFloat(el.value);
    setDiagCfg({ price: Number.isFinite(v) && v >= 0 ? v : null });
    const d = diagnose(A!, diagTarget().index, diagCfg());
    if (document.getElementById('diag-overview')) swap('diag-overview', overviewHtml(d, diagCfg().price));
  });
}

function dailyTitle(): string {
  const by = settings.dailyGroup === 'model' ? 'model' : 'harness';
  return settings.dailyMetric === 'cost' ? `Daily API-equivalent cost by ${by}` : `Daily tokens by ${by}`;
}

function dailyHint(w: Window): string {
  const period = w.end - w.start + 1 > 120 ? 'Weekly totals' : 'Daily totals';
  return settings.dailyGroup === 'model'
    ? `${period} · top 10 models by ${settings.dailyMetric === 'cost' ? 'cost' : 'tokens'} · Others combined`
    : period;
}

function dailyLegendHtml(w: Window): string {
  return dailySeries(report!, w, settings.dailyMetric, settings.dailyGroup)
    .map((s) => `<span${s.note ? ` title="${esc(s.note)}"` : ''}><i style="background:${s.color}"></i>${esc(s.label)}</span>`)
    .join('');
}

function dailySection(w: Window): string {
  return `<section class="card card-pad" id="daily-section">
      <div class="card-title chart-controls">
        <div><h3 id="daily-title">${dailyTitle()}</h3><div class="hint" id="daily-hint">${esc(dailyHint(w))}</div></div>
        <div class="daily-controls">
          <div class="daily-control"><span class="control-label">Metric</span>
            <div class="segmented small" role="group" aria-label="Daily chart metric">${(['tokens', 'cost'] as const)
              .map((m) => `<button data-daily="${m}" aria-pressed="${settings.dailyMetric === m}" aria-controls="daily-chart">${m === 'cost' ? 'Cost' : 'Tokens'}</button>`)
              .join('')}</div></div>
          <div class="daily-control"><span class="control-label">Color by</span>
            <div class="segmented small" role="group" aria-label="Daily chart color grouping">${(['harness', 'model'] as const)
              .map((g) => `<button data-daily-group="${g}" aria-pressed="${settings.dailyGroup === g}" aria-controls="daily-chart">${g === 'model' ? 'Model' : 'Harness'}</button>`)
              .join('')}</div></div>
        </div></div>
      <div class="legend" id="daily-legend">${dailyLegendHtml(w)}</div>
      <div class="chart-host" id="daily-chart" style="margin-top:8px"></div>
    </section>`;
}

/** Updates the existing controls and legend in place so keyboard focus stays on the clicked button. */
function syncDailyChrome(w: Window): void {
  const title = document.getElementById('daily-title');
  if (title) title.textContent = dailyTitle();
  const hint = document.getElementById('daily-hint');
  if (hint) hint.textContent = dailyHint(w);
  const legend = document.getElementById('daily-legend');
  if (legend) legend.innerHTML = dailyLegendHtml(w);
  document.querySelectorAll<HTMLButtonElement>('[data-daily]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.daily === settings.dailyMetric)));
  document.querySelectorAll<HTMLButtonElement>('[data-daily-group]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.dailyGroup === settings.dailyGroup)));
}

/** Replaces one section in place, so a local toggle does not rebuild the whole page. */
function swap(id: string, html: string): void {
  const old = document.getElementById(id);
  if (!old) return render();
  const tpl = document.createElement('template');
  tpl.innerHTML = html.trim();
  hideTip();
  old.replaceWith(tpl.content);
}

function topbar(): string {
  const status = loading
    ? `<span class="status busy"><span class="dot"></span>Scanning…</span>`
    : report
      ? `<span class="status" title="${report.parsed_files} files parsed, ${report.cached_files} from cache, ${report.scan_ms} ms"><span class="dot"></span>Updated ${relativeTime(lastLoad)} · ${int(report.parsed_files + report.cached_files)} files · ${report.scan_ms} ms</span>`
      : '';
  return `<header class="topbar">
    <div class="brand">${ICON.logo}<span>TokenStats</span>${version ? `<span class="version num">v${esc(version)}</span>` : ''}</div>
    ${status}
    <div class="spacer"></div>
    <div class="segmented" role="group" aria-label="View">${(['dashboard', 'diagnostics'] as const)
      .map((v) => `<button data-view="${v}" aria-pressed="${view === v}">${v === 'dashboard' ? 'Dashboard' : 'Diagnostics'}</button>`)
      .join('')}</div>
    ${view === 'dashboard' ? `<div class="segmented" role="group" aria-label="Time range">${RANGES.map(
      (r) => `<button data-range="${r.key}" aria-pressed="${settings.range === r.key}">${r.label}</button>`,
    ).join('')}</div>
    ${settings.range === 'custom' ? customInputs() : ''}` : ''}
    <button class="icon-btn ${loading ? 'spin' : ''}" id="refresh" title="Refresh (rescan changed files)" aria-label="Refresh">${ICON.refresh}</button>
    <button class="icon-btn" id="open-settings" title="Settings" aria-label="Settings">${ICON.settings}</button>
  </header>`;
}

function customInputs(): string {
  const w = A ? currentWindow() : null;
  const from = w ? isoDay(A!.cal.date(w.start)) : settings.custom?.from ?? '';
  const to = w ? isoDay(A!.cal.date(w.end)) : settings.custom?.to ?? '';
  const max = A ? isoDay(A.cal.date(A.cal.today)) : '';
  return `<div class="date-range" role="group" aria-label="Custom date range">
    <input type="date" id="range-from" value="${from}" max="${max}" aria-label="From">
    <span class="muted">–</span>
    <input type="date" id="range-to" value="${to}" max="${max}" aria-label="To">
  </div>`;
}

function rangeText(w: Window): string {
  const r = RANGES.find((x) => x.key === settings.range) ?? RANGES[1];
  const days = w.end - w.start + 1;
  const label = r.key === 'all' ? 'All time' : r.key === 'custom' ? `Custom · ${days} ${days === 1 ? 'day' : 'days'}` : `Last ${r.days === 365 ? '12 months' : `${r.days} days`}`;
  return `${label} · ${dateShort(A!.cal.date(w.start))} – ${dateShort(A!.cal.date(w.end))}`;
}

function overview(t: Totals, w: Window): string {
  const parts = [
    { label: 'Input', v: t.input, c: 'var(--text)' },
    { label: 'Output', v: t.output, c: 'var(--text-2)' },
    { label: 'Cache read', v: t.cacheRead, c: 'var(--text-3)' },
    { label: 'Cache write', v: t.cacheWrite, c: 'color-mix(in oklab, var(--text-3) 45%, var(--surface-3))' },
  ];
  const sum = Math.max(1, t.tokens);
  const perDay = t.activeDays ? t.cost / t.activeDays : 0;
  const tile = (label: string, value: string, sub: string, extra = '', cls = '') =>
    `<div class="kpi"><div class="label">${label}</div><div class="value ${cls} num">${value}</div><div class="sub">${sub}</div>${extra}</div>`;
  return `<section>
    <div class="section-head">
      <div><h2>Overview</h2><p class="sub">All harnesses · ${rangeText(w)}</p></div>
    </div>
    <div class="card kpis">
      ${tile(
        'Total tokens',
        compact(t.tokens),
        `<span title="${parts.map((p) => `${p.label}: ${int(p.v)}`).join(' · ')}">In ${compact(t.input)} · Out ${compact(t.output)} · Cache ${compact(t.cacheRead + t.cacheWrite)}</span>`,
        `<div class="split-bar" title="${parts.map((p) => `${p.label}: ${int(p.v)}`).join(' · ')}">${parts.map((p) => `<span style="flex:${p.v / sum};background:${p.c}"></span>`).join('')}</div>`,
      )}
      ${tile('API-equivalent cost', usd(t.cost), t.activeDays ? `${usd(perDay)} per active day` : 'No activity')}
      ${tile('Sessions', int(t.sessions), t.sessions ? `Longest ${duration(t.longestSession)} · ${t.avgSessionMessages.toFixed(0)} msgs avg` : 'No sessions')}
      ${tile('Messages', compact(t.messages), `${int(t.prompts)} prompts · ${int(t.responses)} responses`)}
      ${tile('Active days', `${t.activeDays}<small> / ${t.rangeDays}</small>`, `${pct(t.activeDays / t.rangeDays)} of days in range`)}
      ${tile('Streak', `${t.currentStreak}<small> days</small>`, `Longest in range ${t.longestStreak} days`)}
      ${tile('Peak hour', t.peakHour === null ? '–' : hourLabel(t.peakHour), t.peakHour === null ? 'No activity' : `${hourRange(t.peakHour)} · ${pct(t.hours[t.peakHour] / Math.max(1, t.messages))} of messages`)}
      ${tile('Favorite model', esc(t.favoriteModel ?? '–'), t.favoriteModel ? `${pct(t.favoriteShare)} of tokens` : 'No activity', '', 'text')}
    </div>
  </section>`;
}

function harnessSection(per: Totals[]): string {
  const metricSel = `<div class="segmented small" role="group" aria-label="Heatmap metric">${(['tokens', 'cost', 'messages'] as Metric[])
    .map((m) => `<button data-metric="${m}" aria-pressed="${settings.metric === m}">${m === 'cost' ? 'Cost' : m === 'tokens' ? 'Tokens' : 'Messages'}</button>`)
    .join('')}</div>`;
  const cards = report!.harnesses.map((info, i) => {
    const t = per[i];
    const c = settings.heatmapColor ?? info.color;
    const path = info.roots[0] ?? 'Not found';
    const stat = (label: string, v: string, title = '') => `<div><div class="k">${label}</div><div class="v num" title="${esc(title || v)}">${v}</div></div>`;
    return `<article class="card harness ${info.found ? '' : 'empty'}" style="--c:${c}">
      <div class="harness-head">
        <div class="harness-name">
          ${providerIcon(info.icon, info.color)}
          <div style="min-width:0"><h3>${esc(info.label)}</h3><div class="path" title="${esc(info.roots.join('\n'))}">${esc(path)}</div></div>
        </div>
        <div class="harness-total"><div class="big num">${compact(t.tokens)}</div><div class="small num">${usd(t.cost)} · ${compact(t.messages)} msgs</div></div>
      </div>
      <div class="heatmap-wrap" id="hm-${i}"></div>
      <div class="harness-foot">
        <span>${info.found ? `${int(info.files)} ${info.files === 1 ? 'source' : 'files'} · ${int(info.responses)} responses total` : 'No data directory found'}${info.errors.length ? ` · ${info.errors.length} read errors` : ''}</span>
        <span class="legend-scale">Less<span></span><i class="lv0"></i><i class="lv1"></i><i class="lv2"></i><i class="lv3"></i><i class="lv4"></i><span></span>More</span>
      </div>
      <div class="mini-stats">
        ${stat('Sessions', int(t.sessions))}
        ${stat('Messages', compact(t.messages), `${int(t.prompts)} prompts, ${int(t.responses)} responses`)}
        ${stat('Cache hit rate', pct2(t.cacheHitRate), 'Average share of prompt tokens read from cache: cache read / (input + cache read + cache write)')}
        ${stat('Active days', `${t.activeDays}`)}
        ${stat('Peak hour', t.peakHour === null ? '–' : hourLabel(t.peakHour))}
        ${stat('Top model', esc(t.favoriteModel ?? '–'))}
      </div>
    </article>`;
  }).join('');
  return `<section id="providers-section">
    <div class="section-head">
      <div><h2>Providers</h2><p class="sub">Daily ${settings.metric} per provider · cells outside the selected range are dimmed</p></div>
      ${metricSel}
    </div>
    <div class="harness-grid">${cards || '<div class="card card-pad notice">No providers are enabled. Add one in Settings.</div>'}</div>
  </section>`;
}

function evernightCredits(w: Window): string {
  const credits = report!.evernight_credits ?? [];
  if (!credits.length) return '';
  const rows = credits.filter(([day]) => day >= w.start && day <= w.end).reverse();
  return `<section>
    <div class="section-head"><div><h2>Evernight credits</h2><p class="sub">${rangeText(w)}</p></div></div>
    <div class="card table-scroll"><table class="models">
      <thead><tr><th>Day</th><th>Model</th><th>Pool</th><th>Credits spent</th></tr></thead>
      <tbody>${rows.map(([day, model, pool, microcredits]) => `<tr><td>${dateShort(A!.cal.date(day))}</td>
        <td>${esc(report!.models[model].name)}</td><td>${pool === 'crimson' ? 'Crimson' : 'Normal'}</td>
        <td>${(microcredits / 1e6).toLocaleString(undefined, { maximumFractionDigits: 6 })}</td></tr>`).join('')
        || '<tr><td colspan="4">No Evernight credits in this range.</td></tr>'}</tbody>
    </table></div>
  </section>`;
}

function modelsSection(w: Window): string {
  const rows = A!.models(w, modelFilter);
  const totalTokens = rows.reduce((a, r) => a + r.tokens, 0) || 1;
  const k = modelSort.key;
  const sortValue = (r: ModelRow) => k === 'combinedInput' ? r.input + r.cacheWrite : r[k] ?? -1;
  rows.sort((a, b) => {
    const x = sortValue(a), y = sortValue(b);
    if (typeof x === 'number' && typeof y === 'number') return (x - y) * modelSort.dir;
    return String(x).localeCompare(String(y)) * modelSort.dir;
  });
  const th = (label: string, key: ModelSortKey | null, title = '') =>
    key
      ? `<th class="sortable" data-sort="${key}" ${modelSort.key === key ? `aria-sort="${modelSort.dir === 1 ? 'ascending' : 'descending'}"` : ''} title="${title}">${label}${modelSort.key === key ? (modelSort.dir === 1 ? ' ↑' : ' ↓') : ''}</th>`
      : `<th title="${title}">${label}</th>`;
  const filters = [`<button data-mfilter="" aria-pressed="${modelFilter === null}">All providers</button>`]
    .concat(report!.harnesses.map((h, i) => `<button data-mfilter="${i}" aria-pressed="${modelFilter === i}" style="--c:${h.color}"><i></i>${esc(h.label)}</button>`))
    .join('');
  const body = rows.length
    ? rows
        .map((r) => {
          const p = r.price;
          const ledgerOnly = r.credited;
          const pricedAs = ledgerOnly ? "Evernight ledger" : r.priceKey ? `Priced as ${r.priceKey}` : 'No public API price';
          const rates = ledgerOnly ? '<span class="muted">Evernight credits</span>' : p
            ? `<div class="rates num" title="Input ${rate(p[0])} · Output ${rate(p[1])} · Cache read ${rate(p[3])} · Cache write ${rate(p[2])}${r.long ? ` · Above ${compact(r.long[2])} context: input ${rate(r.long[0])}, output ${rate(r.long[1])}` : ''}">${rate(p[0])} / ${rate(p[1])} <span class="muted">${rate(p[3])} / ${rate(p[2])}${r.long ? ' · tiered' : ''}</span></div>`
            : r.storedCost
              ? `<span class="muted">Recorded by harness</span>`
              : `<span class="muted" title="No public API list price is published for this model (free, preview or local model).">No public price</span>`;
          return `<tr>
            <td title="${esc(r.name)} · ${esc(pricedAs)}"><div class="model-name">${esc(r.name)}</div></td>
            <td style="text-align:left"><span class="chips">${r.harnesses.map((h) => `<span class="chip" style="--c:${color(h)}">${esc(report!.harnesses[h].label)}</span>`).join('')}</span></td>
            <td>${int(r.responses)}</td>
            <td title="${int(r.input + r.cacheWrite)} total · ${int(r.input)} fresh input · ${int(r.cacheWrite)} cache write">${compact(r.input + r.cacheWrite)}</td>
            <td title="${int(r.output)}">${compact(r.output)}</td>
            <td title="${int(r.cacheRead)}">${compact(r.cacheRead)}</td>
            <td>${pct2(r.cacheHitRate)}</td>
            <td><div class="share" title="${int(r.tokens)} tokens"><span>${compact(r.tokens)}</span><span class="bar"><span style="width:${((r.tokens / totalTokens) * 100).toFixed(1)}%"></span></span></div></td>
            <td style="text-align:left">${rates}</td>
            <td><b>${ledgerOnly ? "—" : usd(r.cost)}</b></td>
          </tr>`;
        })
        .join('')
    : `<tr><td colspan="10" class="muted" style="text-align:center;padding:28px">No model usage in this range.</td></tr>`;
  return `<section id="models-section">
    <div class="section-head">
      <div><h2>Models</h2><p class="sub">Token usage and API-equivalent cost per model · rates in USD per million tokens</p></div>
      <div class="filter-row">${filters}</div>
    </div>
    <div class="card">
      <div class="table-scroll"><table class="models model-list">
        <thead><tr>
          ${th('Model', 'name')}<th style="text-align:left">Provider</th>${th('Responses', 'responses')}${th('Input', 'combinedInput', 'Fresh input and cache-write tokens')}${th('Output', 'output', 'Output tokens, including reasoning')}${th('Cache read', 'cacheRead')}${th('Hit rate', 'cacheHitRate', 'Cache read / (fresh input + cache read + cache write)')}${th('Total', 'tokens')}<th style="text-align:left" title="USD per million tokens: input / output · cache read / cache write">Price / 1M</th>${th('Cost', 'cost')}
        </tr></thead>
        <tbody>${body}</tbody>
      </table></div>
      <div class="table-foot">Cost is computed from public list prices (LiteLLM and models.dev, snapshot ${esc(report!.pricing_updated)}, refreshed daily and whenever a new model appears; models listed only by resellers use the most common listed price), including cache-read and cache-write rates and long-context tiers. A cost recorded by the harness itself is used where present. Free promotional variants are priced as their paid counterparts.</div>
    </div>
  </section>`;
}

function footer(): string {
  return `<footer class="sources">${report!.harnesses
    .map(
      (h) => `<div><b>${esc(h.label)}</b>${h.roots.length ? h.roots.map((r) => `<code>${esc(r)}</code>`).join('<br>') : 'Not detected'}</div>`,
    )
    .join('')}</footer>`;
}

function drawer(): string {
  const themes: [Settings['theme'], string][] = [['system', 'System'], ['light', 'Light'], ['dark', 'Dark']];
  return `<div class="scrim" id="scrim"></div>
  <aside class="drawer" id="drawer" aria-label="Settings" aria-hidden="true">
    <header><h2>Settings</h2><button class="icon-btn" id="close-settings" aria-label="Close settings">${ICON.close}</button></header>
    <div class="body">
      <div class="setting"><h4>Appearance</h4><p>Follows the Windows theme unless set explicitly.</p>
        <div class="segmented" role="group">${themes.map(([v, l]) => `<button data-theme-opt="${v}" aria-pressed="${settings.theme === v}">${l}</button>`).join('')}</div>
      </div>
      <div class="setting"><h4>Heatmap color</h4><p>One color for every heatmap, or each harness in its own color.</p>
        <div class="presets">${HEATMAP_PRESETS.map(
          (p) => `<button class="preset" data-preset="${p.color ?? ''}" aria-pressed="${settings.heatmapColor === p.color}"><span class="swatches">${
            p.color ? [0.3, 0.55, 0.8, 1].map((o) => `<i style="background:${p.color};opacity:${o}"></i>`).join('') : (report?.harnesses ?? []).slice(0, 4).map((h) => `<i style="background:${h.color}"></i>`).join('')
          }</span>${p.name}</button>`,
        ).join('')}
          <label class="preset" title="Custom heatmap color"><input type="color" id="custom-heat" value="${settings.heatmapColor ?? '#2da44e'}">Custom</label>
        </div>
      </div>
      ${providersSetting()}
      <div class="setting"><h4>Week starts on</h4>
        <div class="segmented" role="group"><button data-week="1" aria-pressed="${settings.weekStart === 1}">Monday</button><button data-week="0" aria-pressed="${settings.weekStart === 0}">Sunday</button></div>
      </div>
      <div class="setting"><h4>Pricing</h4><p>List prices from LiteLLM and models.dev, with long-context tiers. Refreshed automatically once a day, and within the hour when a new model without a price is used. Models listed only by resellers take the most common listed price.</p>
        <div class="btn-row"><button class="text-btn" id="update-pricing">Update prices now</button><span class="small-note" id="pricing-note">Snapshot ${esc(report?.pricing_updated ?? '–')}</span></div>
      </div>
      <div class="setting"><h4>Data</h4><p>Only new or changed log files are parsed on refresh. A full rescan rebuilds the cache.</p>
        <div class="btn-row"><button class="text-btn" id="full-rescan">Full rescan</button></div>
      </div>
      <div class="setting"><h4>About</h4><p>TokenStats ${esc(version)} · token usage from local coding-agent logs, read-only. Prices from LiteLLM and models.dev; icons from lobe-icons.</p></div>
    </div>
  </aside>`;
}

function toHex(c: string): string {
  if (/^#[0-9a-f]{6}$/i.test(c)) return c;
  const ctx = document.createElement('canvas').getContext('2d')!;
  ctx.fillStyle = c;
  return ctx.fillStyle as string;
}

/* ------------------------------------------------------------------ charts */

function drawCharts(w: Window, all: Totals): void {
  if (!report || !A) return;
  // One layout pass for every chart host, before any of them is written.
  for (const id of ['cum-chart', 'daily-chart', 'hour-chart']) {
    const h = document.getElementById(id);
    if (h) widthHint.set(h, h.clientWidth);
  }
  drawHeatmaps(w);
  drawDaily(w);
  drawSpend(w);
  const hours = document.getElementById('hour-chart');
  if (hours) hourBars(hours, all.hours, all.peakHour, 'var(--text-2)');
}

function drawSpend(w: Window): void {
  const cum = document.getElementById('cum-chart');
  if (!cum || !report || !A) return;
  const series: Series[] = report.harnesses.map((h, i) => ({ label: h.label, color: color(i), values: Array.from(A!.daySeries(i).cost.subarray(w.start, w.end + 1)) }));
  cumulativeChart(cum, A.cal, w, series, settings.spendScale);
}

function drawDaily(w: Window): void {
  const daily = document.getElementById('daily-chart');
  if (!daily || !report || !A) return;
  const m = settings.dailyMetric;
  const series: Series[] = dailySeries(report, w, m, settings.dailyGroup);
  stackedBars(daily, A.cal, w, series, m === 'cost' ? (v) => usd(v) : (v) => compact(v), `${dailyTitle()} — stacked bars`);
}

function drawHeatmaps(w: Window): void {
  if (!report || !A) return;
  const firstDay = report.days.length ? Math.min(...report.days.map((d) => d[0])) : A.cal.today;
  // Measure every host before drawing any, so the heatmaps cost one layout instead of one each.
  const hosts = report.harnesses.map((_, i) => document.getElementById(`hm-${i}`));
  const widths = hosts.map((h) => h?.clientWidth ?? 0);
  report.harnesses.forEach((_, i) => {
    const host = hosts[i];
    if (!host) return;
    const s = A!.daySeries(i);
    const values = s[settings.metric];
    heatmap(host, {
      cal: A!.cal,
      window: w,
      values,
      metric: settings.metric,
      weekStart: settings.weekStart,
      firstDay,
      width: widths[i],
      detail: (d) => {
        const rows: string[] = [];
        if (settings.metric !== 'tokens') rows.push(`<div class="tt-row">Tokens<b>${compact(s.tokens[d])}</b></div>`);
        if (settings.metric !== 'cost') rows.push(`<div class="tt-row">Cost<b>${usd(s.cost[d])}</b></div>`);
        if (settings.metric !== 'messages') rows.push(`<div class="tt-row">Messages<b>${int(s.messages[d])}</b></div>`);
        return rows.join('');
      },
    });
  });
}

/* ------------------------------------------------------------------ events */

function openDrawer(open: boolean): void {
  document.getElementById('drawer')?.classList.toggle('open', open);
  document.getElementById('drawer')?.setAttribute('aria-hidden', String(!open));
  document.getElementById('scrim')?.classList.toggle('open', open);
}

function bindChrome(): void {
  const onDate = () => {
    const f = (document.getElementById('range-from') as HTMLInputElement | null)?.value ?? '';
    const t = (document.getElementById('range-to') as HTMLInputElement | null)?.value ?? '';
    if (!parseDay(f) || !parseDay(t)) return;
    settings.custom = f <= t ? { from: f, to: t } : { from: t, to: f };
    saveSettings();
    render();
  };
  document.getElementById('range-from')?.addEventListener('change', onDate);
  document.getElementById('range-to')?.addEventListener('change', onDate);
  document.getElementById('refresh')?.addEventListener('click', () => refresh(false));
  document.getElementById('open-settings')?.addEventListener('click', () => openDrawer(true));
  document.getElementById('close-settings')?.addEventListener('click', () => openDrawer(false));
  document.getElementById('scrim')?.addEventListener('click', () => openDrawer(false));

  const rerenderKeepingDrawer = () => {
    render();
    openDrawer(true);
  };
  app.querySelectorAll<HTMLButtonElement>('[data-theme-opt]').forEach((b) =>
    b.addEventListener('click', () => {
      settings.theme = b.dataset.themeOpt as Settings['theme'];
      saveSettings();
      applyTheme();
      rerenderKeepingDrawer();
    }),
  );
  app.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach((b) =>
    b.addEventListener('click', () => {
      settings.heatmapColor = b.dataset.preset || null;
      saveSettings();
      rerenderKeepingDrawer();
    }),
  );
  document.getElementById('custom-heat')?.addEventListener('change', (e) => {
    settings.heatmapColor = (e.target as HTMLInputElement).value;
    saveSettings();
    rerenderKeepingDrawer();
  });
  bindProviders(rerenderKeepingDrawer);
  bindDiagnostics();
  app.querySelectorAll<HTMLButtonElement>('[data-week]').forEach((b) =>
    b.addEventListener('click', () => {
      settings.weekStart = Number(b.dataset.week) as 0 | 1;
      saveSettings();
      rerenderKeepingDrawer();
    }),
  );
  document.getElementById('update-pricing')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    const note = document.getElementById('pricing-note')!;
    btn.disabled = true;
    note.textContent = 'Downloading…';
    try {
      await updatePricing();
      note.textContent = `Updated · snapshot ${report?.pricing_updated ?? ''}`;
    } catch (err) {
      note.textContent = `Update failed: ${String(err)}`;
    } finally {
      btn.disabled = false;
    }
  });
  document.getElementById('full-rescan')?.addEventListener('click', () => {
    openDrawer(false);
    refresh(true);
  });
}

/** One delegated listener for the dashboard toggles; each updates only what it affects. */
app.addEventListener('click', (e) => {
  const t = (e.target as HTMLElement).closest<HTMLElement>('[data-view],[data-diag-metric],[data-range],[data-daily],[data-daily-group],[data-spend-scale],[data-metric],[data-mfilter],[data-sort]');
  if (!t || !report || !A) return;
  const d = t.dataset;
  if (d.view !== undefined) {
    view = d.view as typeof view;
    render();
    window.scrollTo(0, 0);
  } else if (d.diagMetric !== undefined) {
    settings.diagMetric = d.diagMetric as Settings['diagMetric'];
    saveSettings();
    refreshDiagBody();
  } else if (d.range !== undefined) {
    const next = d.range as RangeKey;
    // Entering custom mode starts from the range currently shown.
    if (next === 'custom' && !settings.custom) {
      const w = currentWindow();
      settings.custom = { from: isoDay(A.cal.date(w.start)), to: isoDay(A.cal.date(w.end)) };
    }
    settings.range = next;
    saveSettings();
    render();
  } else if (d.daily !== undefined || d.dailyGroup !== undefined) {
    if (d.daily !== undefined) settings.dailyMetric = d.daily as Settings['dailyMetric'];
    if (d.dailyGroup !== undefined) settings.dailyGroup = d.dailyGroup as DailyGroup;
    saveSettings();
    hideTip();
    const w = currentWindow();
    syncDailyChrome(w);
    drawDaily(w);
  } else if (d.spendScale !== undefined) {
    settings.spendScale = d.spendScale as Settings['spendScale'];
    saveSettings();
    t.parentElement?.querySelectorAll('button').forEach((button) => button.setAttribute('aria-pressed', String(button === t)));
    hideTip();
    drawSpend(currentWindow());
  } else if (d.metric !== undefined) {
    settings.metric = d.metric as Metric;
    saveSettings();
    const w = currentWindow();
    swap('providers-section', harnessSection(report.harnesses.map((_, i) => A!.totals(i, w))));
    drawHeatmaps(w);
  } else if (d.mfilter !== undefined) {
    modelFilter = d.mfilter === '' ? null : Number(d.mfilter);
    swap('models-section', modelsSection(currentWindow()));
  } else if (d.sort !== undefined) {
    const key = d.sort as ModelSortKey;
    modelSort = modelSort.key === key ? { key, dir: (modelSort.dir * -1) as 1 | -1 } : { key, dir: key === 'name' ? 1 : -1 };
    swap('models-section', modelsSection(currentWindow()));
  }
});

/* ----------------------------------------------------------------- loading */

async function refresh(full: boolean, quiet = false): Promise<void> {
  if (loading) return;
  loading = true;
  if (!quiet || !report) render();
  try {
    report = await loadReport(full);
    A = new Analytics(report);
    loadError = null;
    lastLoad = Date.now();
  } catch (e) {
    loadError = String(e);
  } finally {
    loading = false;
    render();
  }
}

async function updatePricing(): Promise<void> {
  await refreshPricing();
  settings.pricingCheckedAt = Date.now();
  saveSettings();
  await refresh(false, true);
}

let resizeTimer = 0;
let observedWidth = 0;
new ResizeObserver((entries) => {
  // Only a width change alters chart geometry; height changes come from re-renders.
  const wNow = Math.round(entries[0].contentRect.width);
  if (wNow === observedWidth) return;
  observedWidth = wNow;
  clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => {
    if (!report || !A) return;
    if (view === 'diagnostics') drawDiagChart();
    else drawCharts(currentWindow(), A.totals(-1, currentWindow()));
  }, 120);
}).observe(document.body);

// Rescan when the window regains focus, at most once a minute.
window.addEventListener('focus', () => {
  if (Date.now() - lastLoad > 60_000) refresh(false, true);
});
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => render());
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') openDrawer(false);
  if ((e.key === 'r' && (e.ctrlKey || e.metaKey)) || e.key === 'F5') {
    e.preventDefault();
    refresh(false);
  }
});
// The "Updated N min ago" label stays current without rescanning.
setInterval(() => {
  const s = document.querySelector('.status:not(.busy)');
  if (s && report) s.innerHTML = `<span class="dot"></span>Updated ${relativeTime(lastLoad)} · ${int(report.parsed_files + report.cached_files)} files · ${report.scan_ms} ms`;
}, 30_000);

applyTheme();
render();
requestAnimationFrame(() => appReady());
appVersion().then((v) => {
  version = v;
  render();
});
loadProviders();
/** Harness providers that run models locally; their models never carry an API price. */
const LOCAL_PROVIDERS = new Set(['localllm', 'ollama', 'lmstudio', 'llama.cpp', 'local']);

/** True when the report holds a paid-looking model that the price table does not know yet. */
function hasUnpricedModel(): boolean {
  return !!report?.models.some(
    (m) => !m.price && !m.stored_cost && !m.credited && !/-free$|^big-pickle$/.test(m.name) && !LOCAL_PROVIDERS.has((m.provider ?? '').toLowerCase()),
  );
}

/**
 * Keeps prices current without manual edits: a refresh runs once a day, and within the hour
 * when a newly used model has no price yet (LiteLLM and models.dev usually list a new model
 * within days of release). Also runs while the window stays open in the tray.
 */
function maybeUpdatePricing(): void {
  const age = Date.now() - settings.pricingCheckedAt;
  if (age > 86_400_000 || (age > 3_600_000 && hasUnpricedModel())) {
    updatePricing().catch(() => {
      /* offline: keep the current snapshot */
    });
  }
}

refresh(false).then(maybeUpdatePricing);
setInterval(maybeUpdatePricing, 3_600_000);

/* --------------------------------------------------------------- providers */

async function loadProviders(): Promise<void> {
  try {
    const st = await getProviders();
    providers = st.providers;
    catalog = st.catalog;
  } catch (e) {
    providerError = String(e);
  }
}

function providersSetting(): string {
  const kindOf = (k: string) => catalog.find((c) => c.key === k);
  const rows = providers
    .map((p) => {
      const k = kindOf(p.kind);
      const c = p.color ?? k?.color ?? '#888888';
      return `<div class="prov-row" data-pid="${esc(p.id)}">
        ${providerIcon(k?.icon ?? 'custom', c)}
        <div class="prov-main"><input class="prov-name" data-pname value="${esc(p.name)}" aria-label="Provider name">
          <input class="prov-path" data-ppath value="${esc(p.paths.join('; '))}" placeholder="${esc(k?.location ?? 'Default location')}" aria-label="Custom data path"></div>
        <input type="color" data-pcolor value="${toHex(c)}" title="Color">
        <label class="switch" title="Enabled"><input type="checkbox" data-penabled ${p.enabled ? 'checked' : ''}></label>
        <button class="text-btn" data-pdelete title="Remove provider">Remove</button>
      </div>`;
    })
    .join('');
  const options = catalog
    .map((c) => `<option value="${esc(c.key)}">${esc(c.name)}${c.detected ? ' (detected)' : ''}</option>`)
    .join('');
  return `<div class="setting"><h4>Providers</h4><p>Each provider reads one harness's local logs. Leave the path empty to use the default location.</p>
    <div class="prov-list">${rows || '<p class="muted">No providers configured.</p>'}</div>
    <div class="btn-row" style="margin-top:10px"><select id="add-kind">${options}</select><button class="text-btn" id="add-provider">Add</button>
      <button class="text-btn primary" id="save-providers">Save and rescan</button><button class="text-btn" id="reset-providers">Reset</button></div>
    ${providerError ? `<div class="small-note">${esc(providerError)}</div>` : ''}
  </div>`;
}

function readProviderRows(): void {
  document.querySelectorAll<HTMLElement>('.prov-row').forEach((row) => {
    const p = providers.find((x) => x.id === row.dataset.pid);
    if (!p) return;
    p.name = (row.querySelector('[data-pname]') as HTMLInputElement).value.trim() || p.name;
    const path = (row.querySelector('[data-ppath]') as HTMLInputElement).value;
    p.paths = path.split(';').map((x) => x.trim()).filter(Boolean);
    p.color = (row.querySelector('[data-pcolor]') as HTMLInputElement).value;
    p.enabled = (row.querySelector('[data-penabled]') as HTMLInputElement).checked;
  });
}

function bindProviders(rerender: () => void): void {
  document.querySelectorAll<HTMLButtonElement>('[data-pdelete]').forEach((b) =>
    b.addEventListener('click', () => {
      readProviderRows();
      const id = (b.closest('.prov-row') as HTMLElement).dataset.pid;
      providers = providers.filter((p) => p.id !== id);
      rerender();
    }),
  );
  document.getElementById('add-provider')?.addEventListener('click', () => {
    readProviderRows();
    const kind = (document.getElementById('add-kind') as HTMLSelectElement).value;
    const k = catalog.find((c) => c.key === kind);
    if (!k) return;
    let id = kind;
    for (let n = 2; providers.some((p) => p.id === id); n++) id = `${kind}-${n}`;
    providers.push({ id, kind, name: k.name, paths: [], enabled: true, color: null });
    rerender();
  });
  document.getElementById('save-providers')?.addEventListener('click', async () => {
    readProviderRows();
    try {
      await setProviders(providers);
      providerError = '';
      openDrawer(false);
      refresh(false);
    } catch (e) {
      providerError = String(e);
      rerender();
    }
  });
  document.getElementById('reset-providers')?.addEventListener('click', async () => {
    providers = await resetProviders();
    await loadProviders();
    refresh(false);
  });
  void editing;
}
