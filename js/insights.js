'use strict';

// ════════════════════════════════════════════════════════
// INSIGHTS TAB
//  • KPI strip (incl. R-multiple and rule breaches when configured)
//  • Strategy evaluator — side-by-side table, best value per column highlighted
//  • Peak performance — by weekday, month, and holding period
//  • Tag report — how your mistake / emotion / setup tags performed
//  • Rule-based insights — plain-language observations computed from your data
//  • Trade reports — open the per-trade drawer
// Everything is computed locally from buildPositions(); no third-party services.
// ════════════════════════════════════════════════════════

const INS = { trades: [], list: [] };

function insHoldBucket(d) {
  if (d == null) return '—';
  if (d <= 1) return '0–1 days';
  if (d <= 7) return '2–7 days';
  if (d <= 21) return '8–21 days';
  if (d <= 45) return '22–45 days';
  return '46+ days';
}
const INS_HOLD_ORDER = ['0–1 days', '2–7 days', '8–21 days', '22–45 days', '46+ days', '—'];

function insScope() {
  // Same instrument scope as Analytics (the Analytics "instrument" toggle is reused so the two tabs agree).
  return typeof anInstrumentTrades === 'function' ? anInstrumentTrades() : buildPositions().closedTrades;
}

/** Table cell with a bar behind the number (for peak-performance rows). */
function insBar(v, max) {
  const w = max ? Math.min(100, Math.abs(v) / max * 100) : 0;
  return `<div class="ins-bar ${v >= 0 ? 'g' : 'r'}" style="--w:${w.toFixed(1)}%"><span>${fmtSigned(v)}</span></div>`;
}

function insGroupTable(rows, label) {
  if (!rows.length) return '<div class="chart-empty">Not enough closed trades yet.</div>';
  const max = Math.max(...rows.map(r => Math.abs(r.net)), 1);
  return `<div class="table-wrap"><table class="ins-tbl"><thead><tr><th>${esc(label)}</th><th class="r">Trades</th><th class="r">Win %</th><th>Net P&amp;L</th><th class="r">Avg / trade</th></tr></thead><tbody>${
    rows.map(r => `<tr><td>${esc(r.key)}</td><td class="r">${r.n}</td><td class="r">${fmtPct(r.winRate, 0)}</td><td>${insBar(r.net, max)}</td><td class="r ${pnlCls(r.avg)}">${fmtSigned(r.avg)}</td></tr>`).join('')
  }</tbody></table></div>`;
}

// ── Sections ────────────────────────────────────────────
function insEvaluator(trades) {
  const groups = groupStats(trades, t => tradeStrategy(t)).map(g => ({ ...g, s: tradeStats(trades.filter(t => tradeStrategy(t) === g.key)) }));
  if (!groups.length) return '<div class="chart-empty">Tag trades with a strategy in the Journal to compare them here.</div>';
  const cols = [
    ['Trades', g => g.s.n, false, v => v],
    ['Win %', g => g.s.winRate, true, v => fmtPct(v, 0)],
    ['Net P&L', g => g.s.net, true, v => fmtSigned(v)],
    ['Expectancy', g => g.s.expectancy, true, v => fmtSigned(v)],
    ['Profit factor', g => (Number.isFinite(g.s.profitFactor) ? g.s.profitFactor : 0), true, v => (v == null ? '—' : v.toFixed(2))],
    ['Avg win', g => g.s.avgWin, true, v => fmtSigned(v)],
    ['Avg loss', g => g.s.avgLoss, true, v => fmtSigned(v)],
    ['Avg hold', g => g.s.avgHold, false, v => (v == null ? '—' : v.toFixed(1) + ' d')],
  ];
  // best = highest (or for avg loss, least negative is best, which is also the highest value)
  const best = cols.map(([, get, higher]) => {
    const vals = groups.filter(g => g.s.n >= 3).map(get);
    return vals.length ? (higher ? Math.max(...vals) : null) : null;
  });
  const head = `<tr><th>Strategy</th>${cols.map(c => `<th class="r">${c[0]}</th>`).join('')}</tr>`;
  const body = groups.map(g => `<tr><td>${esc(g.key)}</td>${cols.map(([, get, higher, fmt], i) => {
    const v = get(g);
    const isBest = higher && g.s.n >= 3 && best[i] != null && v === best[i] && groups.filter(x => x.s.n >= 3).length > 1;
    return `<td class="r ${isBest ? 'ins-best' : ''}">${fmt(v)}</td>`;
  }).join('')}</tr>`).join('');
  return `<div class="table-wrap"><table class="ins-tbl ins-eval"><thead>${head}</thead><tbody>${body}</tbody></table></div>
    <div class="field-hint">Highlighted = best of the strategies with at least 3 trades. Profit factor is shown as 0 when a strategy has no losses.</div>`;
}

function insPeak(trades) {
  const byMonth = groupStats(trades, t => (t.closeDate || '').slice(0, 7) || '—').sort((a, b) => a.key.localeCompare(b.key));
  const byDay = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'].map(d => {
    const ts = trades.filter(t => tradeWeekday(t) === d); const s = tradeStats(ts);
    return { key: d, n: s.n, net: s.net, winRate: s.winRate, avg: s.n ? s.net / s.n : 0 };
  });
  const byHold = INS_HOLD_ORDER.map(b => {
    const ts = trades.filter(t => insHoldBucket(trDaysBetween(t.openDate, t.closeDate)) === b); const s = tradeStats(ts);
    return { key: b, n: s.n, net: s.net, winRate: s.winRate, avg: s.n ? s.net / s.n : 0 };
  }).filter(r => r.n);
  return `<div class="ins-3">
    <div><div class="field-label">Weekday (close)</div>${insGroupTable(byDay.filter(r => r.n), 'Day')}</div>
    <div><div class="field-label">Holding period</div>${insGroupTable(byHold, 'Held')}</div>
    <div><div class="field-label">By month</div>${insGroupTable(byMonth.map(m => ({ ...m, key: m.key })), 'Month')}</div>
  </div>`;
}

function insTagReport(trades) {
  const rows = new Map();
  let mistakeCost = 0, mistakeN = 0;
  for (const t of trades) {
    for (const tag of trTags(t)) {
      if (!rows.has(tag)) rows.set(tag, []);
      rows.get(tag).push(t);
    }
    if (trTags(t).some(x => x.startsWith('Mistake:'))) { mistakeCost += t.netPnl || 0; mistakeN++; }
  }
  if (!rows.size) return '<div class="chart-empty">No tags yet. Open a trade report below and tag it.</div>';
  const list = [...rows.entries()].map(([tag, ts]) => { const s = tradeStats(ts); return { key: tag, n: s.n, net: s.net, winRate: s.winRate, avg: s.n ? s.net / s.n : 0 }; }).sort((a, b) => b.net - a.net);
  return `${insGroupTable(list, 'Tag')}<div class="field-hint">Trades tagged as a mistake: ${mistakeN}, combined ${fmtSigned(mistakeCost)}.</div>`;
}

/** Plain-language observations. Descriptive only — not trading advice. */
function insRules(trades) {
  const out = [];
  const s = tradeStats(trades);
  if (s.n < 10) return ['Close at least 10 trades to see reliable patterns.'];
  const byDay = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'].map(d => { const x = tradeStats(trades.filter(t => tradeWeekday(t) === d)); return { d, n: x.n, net: x.net }; }).filter(x => x.n >= 5);
  if (byDay.length >= 2) {
    const hi = byDay.reduce((a, b) => (b.net > a.net ? b : a)), lo = byDay.reduce((a, b) => (b.net < a.net ? b : a));
    out.push(`Best close day: ${hi.d} (${fmtSigned(hi.net)} over ${hi.n} trades). Weakest: ${lo.d} (${fmtSigned(lo.net)}).`);
  }
  const strat = groupStats(trades, t => tradeStrategy(t)).filter(g => g.n >= 10);
  if (strat.length >= 2) {
    const top = strat[0], bottom = strat[strat.length - 1];
    out.push(`${esc(top.key)} is your largest contributor (${fmtSigned(top.net)}). ${esc(bottom.key)} is the weakest (${fmtSigned(bottom.net)}).`);
  }
  const shorts = trades.filter(t => trSide(t) === 'short'), longs = trades.filter(t => trSide(t) === 'long' && t.instrument === 'option');
  if (shorts.length >= 10 && longs.length >= 10) {
    const a = tradeStats(shorts), b = tradeStats(longs);
    out.push(`Short premium: ${fmtPct(a.winRate, 0)} win rate, ${fmtSigned(a.expectancy)} expectancy. Long options: ${fmtPct(b.winRate, 0)} win rate, ${fmtSigned(b.expectancy)} expectancy.`);
  }
  const w = trades.filter(t => t.netPnl > 0).map(t => trDaysBetween(t.openDate, t.closeDate)).filter(x => x != null);
  const l = trades.filter(t => t.netPnl < 0).map(t => trDaysBetween(t.openDate, t.closeDate)).filter(x => x != null);
  if (w.length >= 5 && l.length >= 5) {
    const avg = a => a.reduce((x, y) => x + y, 0) / a.length;
    out.push(`Winners are held ${avg(w).toFixed(1)} days on average, losers ${avg(l).toFixed(1)} days.${avg(l) > avg(w) * 1.5 ? ' Losers run much longer than winners, a common sign of holding losses too long.' : ''}`);
  }
  const mistakes = trades.filter(t => trTags(t).some(x => x.startsWith('Mistake:')));
  if (mistakes.length) {
    const cost = mistakes.reduce((x, t) => x + (t.netPnl || 0), 0);
    out.push(`Trades you tagged as mistakes: ${mistakes.length} of ${trades.length}, net ${fmtSigned(cost)}.`);
  }
  const prefs = loadPrefs();
  if (prefs.maxLossPerTrade) {
    const br = trades.filter(t => (t.netPnl || 0) < -prefs.maxLossPerTrade);
    out.push(br.length ? `${br.length} trade${br.length === 1 ? '' : 's'} lost more than your ${fmtSigned(-prefs.maxLossPerTrade)} per-trade limit.` : `No trades broke your ${fmtSigned(-prefs.maxLossPerTrade)} per-trade loss limit.`);
  }
  return out.length ? out : ['No strong patterns yet. Keep logging trades.'];
}

function insRiskPanel(trades) {
  const p = loadPrefs();
  const rs = trades.map(trRMultiple).filter(x => x != null);
  const avgR = rs.length ? rs.reduce((a, b) => a + b, 0) / rs.length : null;
  return `<div class="ins-risk">
    <div class="field"><label for="insR">$ risked per trade (1R)</label><input id="insR" type="number" min="1" step="any" value="${p.rValue ?? ''}" placeholder="e.g. 500"></div>
    <div class="field"><label for="insMax">Max loss per trade (rule)</label><input id="insMax" type="number" min="1" step="any" value="${p.maxLossPerTrade ?? ''}" placeholder="e.g. 1000"></div>
    <div style="display:flex;align-items:flex-end"><button class="btn btn-primary btn-sm" type="button" onclick="insSaveRisk()">Save</button></div>
    <div class="ins-risk-out">${avgR == null ? 'Set 1R to see R-multiples.' : `Average <strong class="${avgR >= 0 ? 'pos' : 'neg'}">${avgR >= 0 ? '+' : ''}${avgR.toFixed(2)}R</strong> per trade across ${rs.length} trades.`}</div>
  </div>`;
}

function insSaveRisk() {
  const r = parseFloat(document.getElementById('insR').value), m = parseFloat(document.getElementById('insMax').value);
  savePrefs({ rValue: r > 0 ? r : null, maxLossPerTrade: m > 0 ? m : null });
  renderInsights();
  toast('Risk settings saved.', 'ok', 1500);
}

function insTradeList(trades) {
  INS.list = [...trades].sort((a, b) => (b.closeDate || '').localeCompare(a.closeDate || '')).slice(0, 150);
  if (!INS.list.length) return '<div class="chart-empty">No closed trades in this scope.</div>';
  return `<div class="table-wrap"><table class="ins-tbl"><thead><tr><th>Closed</th><th>Symbol</th><th>Side</th><th>Strategy</th><th class="r">Net P&amp;L</th><th class="r">R</th><th>Tags</th><th></th></tr></thead><tbody>${
    INS.list.map((t, i) => {
      const r = trRMultiple(t), tags = trTags(t);
      return `<tr><td>${esc(t.closeDate || '')}</td><td style="font-weight:700">${esc(t.symbol)}</td>
        <td><span class="pill ${trSide(t) === 'short' ? 'pill-short' : 'pill-long'}">${trSide(t)}</span></td>
        <td>${esc(tradeStrategy(t))}</td><td class="r ${pnlCls(t.netPnl)}">${fmtSigned(t.netPnl)}</td>
        <td class="r">${r == null ? '—' : (r >= 0 ? '+' : '') + r.toFixed(1) + 'R'}</td>
        <td>${tags.slice(0, 2).map(x => `<span class="tag-chip sm">${esc(x)}</span>`).join('')}${tags.length > 2 ? ` <span class="field-hint">+${tags.length - 2}</span>` : ''}</td>
        <td class="r"><button class="btn btn-sm" type="button" onclick="openInsightTrade(${i})">Report</button></td></tr>`;
    }).join('')
  }</tbody></table></div>`;
}

function openInsightTrade(i) {
  const t = INS.list[i]; if (t) openTradeReport(trKey(t));
}

// ── Render ──────────────────────────────────────────────
function renderInsights() {
  const root = document.getElementById('insRoot'); if (!root) return;
  const trades = insScope();
  if (!trades.length) {
    root.innerHTML = '<div class="empty-state"><h3>No closed trades yet</h3><p>Import a Schwab export or add a trade manually, then come back to see your patterns.</p><button class="btn btn-primary" type="button" onclick="showView(\'import\')">Go to Import</button></div>';
    return;
  }
  const s = tradeStats(trades);
  const rs = trades.map(trRMultiple).filter(x => x != null);
  const avgR = rs.length ? rs.reduce((a, b) => a + b, 0) / rs.length : null;
  const kpi = (l, v, cls = '', sub = '') => `<div class="stat ${cls}"><div class="stat-l">${l}</div><div class="stat-v">${v}</div>${sub ? `<div class="stat-s">${sub}</div>` : ''}</div>`;
  root.innerHTML = `
    <div class="stat-strip">
      ${kpi('Net P&amp;L', fmtSigned(s.net), s.net >= 0 ? 'g' : 'r', `${s.n} trades`)}
      ${kpi('Win rate', fmtPct(s.winRate, 1), 'b', `${s.wins} wins`)}
      ${kpi('Expectancy', fmtSigned(s.expectancy), (s.expectancy || 0) >= 0 ? 'g' : 'r', 'per trade')}
      ${kpi('Profit factor', s.profitFactor == null ? '—' : Number.isFinite(s.profitFactor) ? s.profitFactor.toFixed(2) : '∞', 'a', 'gross win ÷ gross loss')}
      ${kpi('Avg R', avgR == null ? '—' : (avgR >= 0 ? '+' : '') + avgR.toFixed(2) + 'R', avgR == null ? '' : avgR >= 0 ? 'g' : 'r', avgR == null ? 'set 1R below' : '')}
      ${kpi('Max drawdown', fmtSigned(s.maxDrawdown || 0), 'r', 'realized P&amp;L')}
    </div>
    <section class="card ins-card"><div class="card-head"><h3>Rule-based insights</h3><span class="field-hint">Computed from your own trades. Descriptive, not advice.</span></div>
      <ul class="ins-list">${insRules(trades).map(x => `<li>${x}</li>`).join('')}</ul></section>
    <div class="ins-2">
      <section class="card ins-card"><div class="card-head"><h3>Strategy evaluator</h3></div>${insEvaluator(trades)}</section>
      <section class="card ins-card"><div class="card-head"><h3>Tag report</h3><span class="field-hint">Mistakes, emotions and setups</span></div>${insTagReport(trades)}</section>
    </div>
    <section class="card ins-card"><div class="card-head"><h3>Peak performance</h3><span class="field-hint">When you make and lose money</span></div>${insPeak(trades)}</section>
    <section class="card ins-card"><div class="card-head"><h3>Risk settings</h3><span class="field-hint">Stored in this browser only</span></div>${insRiskPanel(trades)}</section>
    <section class="card ins-card"><div class="card-head"><h3>Trade reports</h3><span class="field-hint">Most recent 150 closed trades · open one to tag it or add notes</span></div>${insTradeList(trades)}</section>`;
}

/** Dashboard coach widget: the top rule-based observations, computed from the same trades as Insights. */
function renderDashCoach() {
  const list = document.getElementById('dashCoachList'); if (!list) return;
  const trades = insScope();
  if (!trades.length) { list.innerHTML = '<li>Import trades to get your coaching notes.</li>'; return; }
  list.innerHTML = insRules(trades).slice(0, 5).map(x => `<li>${x}</li>`).join('');
}
