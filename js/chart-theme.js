'use strict';

// ════════════════════════════════════════════════════════
// CHART THEME — one place that makes every Chart.js chart follow the
// active light/dark theme and the app typography. Charts call
// chartOptions() when they are (re)built; theme.js triggers a re-render
// when the theme is toggled.
// ════════════════════════════════════════════════════════

/** Push theme colours + fonts into Chart.js global defaults. Call before building a chart. */
function applyChartDefaults() {
  if (typeof Chart === 'undefined') return;
  const c = themeColors();
  Chart.defaults.font.family = "'JetBrains Mono', ui-monospace, monospace";
  Chart.defaults.font.size = 11;
  Chart.defaults.color = c.text1;
  Chart.defaults.borderColor = c.grid;
  Chart.defaults.animation = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? false : { duration: 350 };
  Chart.defaults.plugins.legend.labels.color = c.text1;
  Chart.defaults.plugins.legend.labels.boxWidth = 10;
  Chart.defaults.plugins.legend.labels.font = { family: "'Inter', system-ui, sans-serif", size: 11 };
  const tt = Chart.defaults.plugins.tooltip;
  tt.backgroundColor = c.raised; tt.titleColor = c.text0; tt.bodyColor = c.text1;
  tt.borderColor = c.border; tt.borderWidth = 1; tt.padding = 10; tt.cornerRadius = 6;
  tt.displayColors = false; tt.titleFont = { family: "'JetBrains Mono', monospace", size: 11, weight: '700' };
}

/**
 * Shared options. opts: { money: true → $ axis, legend: bool, extra: {merge into options},
 *                         tooltipLabel: fn(ctx), xTicks: n, indexAxis }
 */
function chartOptions(opts = {}) {
  applyChartDefaults();
  const c = themeColors();
  const money = opts.money !== false;
  const o = {
    responsive: true, maintainAspectRatio: false,
    interaction: { mode: 'index', intersect: false },
    indexAxis: opts.indexAxis || 'x',
    plugins: {
      legend: { display: !!opts.legend, position: 'bottom' },
      tooltip: { callbacks: { label: opts.tooltipLabel || (ctx => ' ' + (money ? fmtSigned(ctx.parsed[opts.indexAxis === 'y' ? 'x' : 'y']) : ctx.formattedValue)) } },
    },
    scales: {
      x: { grid: { color: c.grid, drawTicks: false }, border: { color: c.grid }, ticks: { color: c.text2, maxTicksLimit: opts.xTicks || 8, maxRotation: 0, autoSkip: true } },
      y: { grid: { color: c.grid, drawTicks: false }, border: { display: false }, ticks: { color: c.text2, callback: money ? (v => fmtCompact(v)) : undefined } },
    },
  };
  if (opts.indexAxis === 'y') { o.scales.x.ticks.callback = money ? (v => fmtCompact(v)) : undefined; o.scales.x.ticks.maxTicksLimit = 6; o.scales.y.ticks.callback = undefined; }
  return opts.extra ? mergeDeep(o, opts.extra) : o;
}

function mergeDeep(a, b) {
  for (const k of Object.keys(b)) {
    if (b[k] && typeof b[k] === 'object' && !Array.isArray(b[k]) && a[k] && typeof a[k] === 'object') mergeDeep(a[k], b[k]);
    else a[k] = b[k];
  }
  return a;
}

/** Green/red (with alpha) arrays for bar charts, keyed on sign. */
function pnlBarColors(values) {
  const c = themeColors();
  return {
    backgroundColor: values.map(v => (v >= 0 ? c.green : c.red) + 'b3'),
    borderColor: values.map(v => v >= 0 ? c.green : c.red),
  };
}

/** Destroy a chart held in a variable/registry slot, safely. */
function destroyChart(inst) { try { inst && inst.destroy(); } catch (e) { /* already gone */ } }
