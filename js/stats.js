'use strict';

// ════════════════════════════════════════════════════════
// STATS — pure trade-statistics functions (no DOM, no globals except
// the journal lookups noted below). Input is the array of closed-trade
// objects produced by buildPositions(); every number the Dashboard and
// Analytics tab show for expectancy / drawdown / breakdowns comes from here.
// ════════════════════════════════════════════════════════

/** Sort closed trades chronologically (close date, then open date) — stable. */
function sortByClose(trades) {
  return trades.map((t, i) => [t, i]).sort((a, b) =>
    (a[0].closeDate || '').localeCompare(b[0].closeDate || '') ||
    (a[0].openDate || '').localeCompare(b[0].openDate || '') || a[1] - b[1]).map(x => x[0]);
}

/**
 * Daily equity curve of REALIZED P&L: [{date, pnl, n, equity, peak, dd}]
 * equity is cumulative realized P&L starting at $0; dd is equity − running peak (≤ 0).
 * (Realized-P&L drawdown, not account-value drawdown — the journal has no deposit data.)
 */
function equitySeries(trades) {
  const byDay = new Map();
  for (const t of trades) {
    const d = t.closeDate; if (!d) continue;
    const r = byDay.get(d) || { date: d, pnl: 0, n: 0 };
    r.pnl += t.netPnl || 0; r.n += 1; byDay.set(d, r);
  }
  const days = [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date));
  let eq = 0, peak = 0;
  for (const r of days) {
    eq += r.pnl; if (eq > peak) peak = eq;
    r.equity = eq; r.peak = peak; r.dd = eq - peak;
  }
  return days;
}

/** Core statistics for a set of closed trades. Safe on an empty array. */
function tradeStats(trades) {
  const ordered = sortByClose(trades);
  const pnls = ordered.map(t => t.netPnl || 0);
  const n = pnls.length;
  const wins = pnls.filter(p => p > 0), losses = pnls.filter(p => p < 0);
  const sum = a => a.reduce((s, x) => s + x, 0);
  const grossWin = sum(wins), grossLoss = sum(losses);           // grossLoss ≤ 0
  const net = sum(pnls);
  const avgWin = wins.length ? grossWin / wins.length : 0;
  const avgLoss = losses.length ? grossLoss / losses.length : 0; // ≤ 0
  const winRate = n ? wins.length / n : null;
  const lossRate = n ? losses.length / n : null;

  // Expectancy = what an average trade is worth = winRate·avgWin + lossRate·avgLoss  (== net / n)
  const expectancy = n ? (winRate * avgWin + lossRate * avgLoss) : null;
  const profitFactor = grossLoss < 0 ? grossWin / Math.abs(grossLoss) : (grossWin > 0 ? Infinity : null);
  const payoff = avgLoss < 0 ? avgWin / Math.abs(avgLoss) : null; // avg win ÷ avg loss

  // Streaks (over chronological order; breakeven trades break both)
  let curW = 0, curL = 0, maxW = 0, maxL = 0;
  for (const p of pnls) {
    if (p > 0) { curW++; curL = 0; } else if (p < 0) { curL++; curW = 0; } else { curW = 0; curL = 0; }
    if (curW > maxW) maxW = curW; if (curL > maxL) maxL = curL;
  }

  // Max drawdown on the daily realized-P&L equity curve
  const eq = equitySeries(ordered);
  let maxDD = 0, ddEnd = null, ddPeakDate = null;
  let peakDate = null, peakVal = 0;
  for (const r of eq) {
    if (r.equity >= peakVal) { peakVal = r.equity; peakDate = r.date; }
    if (r.dd < maxDD) { maxDD = r.dd; ddEnd = r.date; ddPeakDate = peakDate; }
  }

  const best = n ? ordered.reduce((b, t) => ((t.netPnl || 0) > (b.netPnl || 0) ? t : b), ordered[0]) : null;
  const worst = n ? ordered.reduce((b, t) => ((t.netPnl || 0) < (b.netPnl || 0) ? t : b), ordered[0]) : null;

  const holds = ordered.filter(t => t.openDate && t.closeDate)
    .map(t => (Date.parse(t.closeDate + 'T00:00:00Z') - Date.parse(t.openDate + 'T00:00:00Z')) / 86400000)
    .filter(d => d >= 0);
  const avgHold = holds.length ? sum(holds) / holds.length : null;

  return {
    n, wins: wins.length, losses: losses.length, breakeven: n - wins.length - losses.length,
    net, grossWin, grossLoss, avgWin, avgLoss, winRate, expectancy, profitFactor, payoff,
    maxWinStreak: maxW, maxLossStreak: maxL,
    maxDrawdown: maxDD, maxDrawdownPeakDate: ddPeakDate, maxDrawdownTroughDate: ddEnd,
    best, worst, avgHold,
  };
}

/** Group trades by keyFn → rows [{key, n, net, wins, winRate, avg, profitFactor}] sorted by net desc. */
function groupStats(trades, keyFn) {
  const m = new Map();
  for (const t of trades) { const k = keyFn(t) || '—'; (m.get(k) || m.set(k, []).get(k)).push(t); }
  return [...m.entries()].map(([key, ts]) => {
    const s = tradeStats(ts);
    return { key, n: s.n, net: s.net, wins: s.wins, winRate: s.winRate, avg: s.n ? s.net / s.n : 0, profitFactor: s.profitFactor, avgWin: s.avgWin, avgLoss: s.avgLoss };
  }).sort((a, b) => b.net - a.net);
}

// ── Group key helpers ───────────────────────────────────────────────────
const VIA_LABEL = { closed: 'Bought to close', expired: 'Expired worthless', assigned: 'Assigned', exercised: 'Called away', sold: 'Sold' };
function tradeCloseType(t) { return VIA_LABEL[t.via] || t.via || 'Other'; }
function tradeTicker(t) { return t.underlying || (t.symbol || '').split(' ')[0] || '—'; }
function tradeWeekday(t) {
  if (!t.closeDate) return '—';
  const [y, m, d] = t.closeDate.split('-').map(Number);
  return ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][new Date(y, m - 1, d).getDay()];
}

/**
 * Strategy tag for a closed trade: the user's journal tag on the closing entry,
 * else on the opening entry, else the engine's inferred strategy. Pass a prebuilt
 * index (journalIndex()) when labelling many trades.
 */
function journalIndex() {
  const byTxn = new Map(), byDaySym = new Map();
  for (const e of db.journalEntries || []) {
    if (e.transactionId) byTxn.set(e.transactionId, e);
    const k = `${e.date}|${e.symbol}`;
    (byDaySym.get(k) || byDaySym.set(k, []).get(k)).push(e);
  }
  return { byTxn, byDaySym };
}
function tradeStrategy(t, idx) {
  idx = idx || journalIndex();
  const closeE = t.closeTxn ? idx.byTxn.get(t.closeTxn.id) : null;
  let openE = closeE && closeE.linkedOpenTransactionId ? idx.byTxn.get(closeE.linkedOpenTransactionId) : null;
  if (!openE && t.openDate && t.symbol) {
    const opens = (typeof JOURNAL_OPEN_ACTIONS !== 'undefined') ? JOURNAL_OPEN_ACTIONS : ['Sell to Open', 'Buy to Open', 'Buy'];
    openE = (idx.byDaySym.get(`${t.openDate}|${t.symbol}`) || []).find(e => opens.includes(e.action)) || null;
  }
  const inferred = (typeof _jtInferStrategy === 'function') ? _jtInferStrategy(t) : null;
  const yours = [closeE, openE].find(e => e && e.strategyBy === 'you' && e.strategy);   // a guess made at import never beats the trader's choice
  return (yours && yours.strategy) || (closeE && closeE.strategy) || (openE && openE.strategy) || inferred || 'Unassigned';
}

/** Map<'YYYY-MM-DD', {pnl, n, wins, losses, trades:[...]}> for the calendar. */
function dailyPnlMap(trades) {
  const m = new Map();
  for (const t of trades) {
    if (!t.closeDate) continue;
    const r = m.get(t.closeDate) || m.set(t.closeDate, { pnl: 0, n: 0, wins: 0, losses: 0, trades: [] }).get(t.closeDate);
    const p = t.netPnl || 0; r.pnl += p; r.n++; if (p > 0) r.wins++; if (p < 0) r.losses++; r.trades.push(t);
  }
  return m;
}

/** Short options still ahead, one row per expiration: [{expiry, cash, shares, contracts:[{label, cash}]}]
 *  cash = strike × 100 × contracts for puts (needed if assigned); shares = stock owed if calls are assigned. */
function expiryLadder(openPositions, today) {
  const rows = new Map();
  for (const p of openPositions) {
    if (p.instrument !== 'option' || p.direction !== 'short' || !p.expiry || p.expiry < today) continue;
    const row = rows.get(p.expiry) || rows.set(p.expiry, { expiry: p.expiry, cash: 0, shares: 0, contracts: [] }).get(p.expiry);
    const label = `${p.underlying} $${p.strike} ${p.optionType}`, cash = p.optionType === 'put' ? p.strike * p.qty * 100 : 0;
    row.cash += cash;
    if (p.optionType === 'call') row.shares += p.qty * 100;
    const same = row.contracts.find(c => c.label === label);
    if (same) { same.cash += cash; same.qty += p.qty; } else row.contracts.push({ label, cash, qty: p.qty });
  }
  for (const r of rows.values()) r.contracts.sort((a, b) => b.cash - a.cash);
  return [...rows.values()].sort((a, b) => a.expiry.localeCompare(b.expiry));
}
