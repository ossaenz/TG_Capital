'use strict';

// ════════════════════════════════════════════════════════
// JOURNAL RECORD — what the trader wrote, when, and what it replaced.
// Plans live on the order that opened a trade, reviews on the order that closed it.
// Every change goes through journalSet(), which keeps the earlier text and the date.
// ════════════════════════════════════════════════════════

const PLAN_FIELDS = {
  reason: 'Reason for entry', outlook: 'Market view', target: 'Profit target ($)', maxLoss: 'Maximum loss ($)',
  exitPlan: 'Exit plan', purpose: 'Held as',
};
const REVIEW_FIELDS = { exitReason: 'Reason for exit', followedPlan: 'Followed the plan', mistake: 'Mistake', lesson: 'Lesson' };
const JOURNAL_FIELDS = {
  ...PLAN_FIELDS, ...REVIEW_FIELDS, strategy: 'Strategy', notes: 'Notes', tags: 'Tags', screenshots: 'Screenshots',
  minutes: 'Minutes worked', taxpayer: 'Name', account: 'Account', b1099Proceeds: '1099-B proceeds', b1099Basis: '1099-B cost basis', b1099Wash: '1099-B wash sale loss disallowed',
};
const JOURNAL_NUMBERS = ['target', 'maxLoss', 'minutes', 'b1099Proceeds', 'b1099Basis', 'b1099Wash'];

/** Notes start with one app-written sentence on expired, assigned and called-away options. Split it from the user's own words. */
const AUTO_NOTE = /^Auto-note: .*?(?:kept full premium of \$[\d.]+ on \d+ contracts?\.|when the shares are sold\)\.|on the option leg\.)/;
function noteParts(e) {
  const text = String(e?.notes || ''), m = text.match(AUTO_NOTE);
  return m ? { auto: m[0], own: text.slice(m[0].length).trim() } : { auto: '', own: text.trim() };
}

function _journalGet(e, k) { return k === 'notes' ? noteParts(e).own : e[k] ?? ''; }
function _journalText(k, v) { return k === 'screenshots' ? (v?.length ? `${v.length} image${v.length === 1 ? '' : 's'}` : '') : String(v ?? ''); }

/** Change fields on a journal entry, recording the date and the earlier value of each. Returns true if anything changed. */
function journalSet(e, changes, at = new Date().toISOString()) {
  let changed = false;
  for (const [k, raw] of Object.entries(changes)) {
    const v = typeof raw === 'string' ? raw.trim() : raw ?? '', old = _journalGet(e, k);
    if (k === 'strategy' && v) e.strategyBy = 'you';   // saving a suggested strategy confirms it
    if (String(old) === String(v)) continue;
    (e.history ||= []).push({ at, field: k, from: _journalText(k, old) });
    const auto = k === 'notes' ? noteParts(e).auto : '';
    e[k] = auto ? (v ? auto + '\n' + v : auto) : v;
    changed = true;
  }
  if (changed) e.updatedAt = at;
  return changed;
}

/** True when the trader chose the strategy; imports fill in a guess. */
function strategyIsYours(e) {
  if (!e?.strategy) return false;
  return e.strategyBy === 'you' || (typeof inferStrategy === 'function' && e.strategy !== inferStrategy(e));
}

/** Two copies of one entry: keep the newest value of each field, and keep the text that lost in the history. */
function mergeJournalEntry(local, remote) {
  const win = newerEntry(local, remote), lose = win === local ? remote : local;
  if (!win.history?.length && !lose.history?.length) return win;
  const out = { ...win }, seen = new Set();
  const last = (e, k) => (e.history || []).reduce((m, h) => (h.field === k && h.at > m ? h.at : m), '');
  const history = [...(win.history || []), ...(lose.history || [])].filter(h => {
    const key = [h.at, h.field, h.from].join('|');
    return !seen.has(key) && seen.add(key);
  });
  for (const k of Object.keys(JOURNAL_FIELDS)) {
    const takeLoser = last(lose, k) > last(win, k), from = takeLoser ? lose : win, other = takeLoser ? win : lose;
    if (takeLoser) { out[k] = lose[k]; if (k === 'strategy') out.strategyBy = lose.strategyBy; }
    const lost = _journalText(k, _journalGet(other, k));
    if (lost && k !== 'screenshots' && lost !== _journalText(k, _journalGet(from, k)) && !history.some(h => h.field === k && h.from === lost))
      history.push({ at: last(from, k) || from.updatedAt || '', field: k, from: lost });
  }
  out.history = history.sort((a, b) => a.at.localeCompare(b.at));
  if ((lose.updatedAt || '') > (out.updatedAt || '')) out.updatedAt = lose.updatedAt;
  return out;
}

/** Restored files can hold anything in these fields. */
function cleanJournalFields(j) {
  for (const k of Object.keys(JOURNAL_FIELDS)) if (k in j && k !== 'tags' && k !== 'screenshots')
    j[k] = JOURNAL_NUMBERS.includes(k) ? _numOrNull(j[k]) : String(j[k] ?? '');
  if ('history' in j) j.history = (Array.isArray(j.history) ? j.history : []).filter(h => h && JOURNAL_FIELDS[h.field] && !Number.isNaN(Date.parse(h.at)))
    .map(h => ({ at: new Date(h.at).toISOString(), field: h.field, from: String(h.from ?? '') }));
  return j;
}

/** When a field was first written, compared with the trade's own dates. */
function writtenWhen(e, field, openDate, closeDate) {
  if (!String(_journalGet(e, field))) return null;
  const first = (e.history || []).find(h => h.field === field && !h.from);
  if (!first) return { date: '', late: true, text: 'date not recorded' };
  const date = localISO(new Date(first.at)), days = Math.round((Date.parse(date) - Date.parse(openDate)) / 86400000);
  if (date <= openDate) return { date, late: false, text: 'written by the day it was opened' };
  if (closeDate && date > closeDate) return { date, late: true, text: 'written after the trade closed' };
  return { date, late: true, text: `written ${days} day${days === 1 ? '' : 's'} after opening` };
}

/** The journal record of a closed trade, or of open lots: { openDate, symbol, lots }. idx is journalIndex(). */
function tradeRecord(t, idx) {
  const review = t.closeTxn ? idx.byTxn.get(t.closeTxn.id) || null : null;
  const linked = review ? [review.linkedOpenTransactionId, ...(review.linkedOpenTransactionIds || [])] : [];
  const opens = [...linked, ...(t.lots || []).map(l => l.txnId)].map(id => idx.byTxn.get(id)).filter(Boolean);
  // Fills of one order arrive as separate rows, and the plan may sit on any of them.
  for (const l of t.lots || []) for (const e of idx.byDaySym.get(`${l.date}|${t.symbol}`) || [])
    if (['Sell to Open', 'Buy to Open', 'Buy'].includes(e.action)) opens.push(e);
  const has = (e, fields) => !!e && Object.keys(fields).some(k => k !== 'purpose' && e[k] != null && e[k] !== '');
  const plan = opens.find(e => has(e, PLAN_FIELDS)) || opens.find(e => e.purpose) || opens[0] || review;
  const note = noteParts(review), openNote = plan && plan !== review ? noteParts(plan).own : '';
  const by = [review, plan].find(e => e?.strategyBy === 'you') || [review, plan].find(strategyIsYours);
  return {
    plan, review, autoNote: note.auto, notes: note.own, openNote,
    planned: has(plan, PLAN_FIELDS), reviewed: has(review, REVIEW_FIELDS) || !!note.own,
    strategy: by?.strategy || review?.strategy || plan?.strategy || '', strategyYours: !!by,
    purpose: plan?.purpose || '',
  };
}

/** Entries that are not about an order: a day's work log or a tax year's 1099-B figures. Created only when saved. */
function journalPage(kind, key, create) {
  const id = `${kind}_${key}`;
  let e = db.journalEntries.find(x => x.id === id);
  if (!e && create) {
    const now = new Date().toISOString();
    e = { id, kind, date: kind === 'day' ? key : `${key}-12-31`, symbol: '', action: '', notes: '', screenshots: [], createdAt: now, updatedAt: now };
    db.journalEntries.push(e);
  }
  return e || null;
}

// ════════════════════════════════════════════════════════
// CPA PACKAGE — the numbers behind the page, the print-out and the workbook
// ════════════════════════════════════════════════════════
/** Closed trades as Form 8949 lines. An option you sold is "acquired" when it closes (Pub. 550), and a sale
 *  that used shares bought on different days gets one line per purchase date, because each has its own term. */
function taxLines(trades) {
  const cents = x => Math.round((x + Number.EPSILON) * 100) / 100, lines = [];
  for (const t of trades) {
    if (t.basisDeferred) continue;
    const written = t.instrument === 'option' && t.openCredit > 0, closing = t.netPnl - t.openCredit;
    const byDate = new Map();
    if (!written) for (const l of t.lots) {
      const g = byDate.get(l.date) || byDate.set(l.date, { qty: 0, amount: 0 }).get(l.date);
      g.qty += l.qty; g.amount += l.amount;
    }
    for (const [date, g] of written ? [[t.openDate, { qty: t.qty, amount: t.openCredit }]] : byDate) {
      const proceeds = cents(written ? g.amount : closing * g.qty / t.qty), basis = cents(written ? -closing : -g.amount);
      lines.push({
        trade: t, qty: g.qty, written, proceeds, basis, gain: cents(proceeds - basis),
        acquired: written ? t.closeDate : date, sold: written ? date : t.closeDate,
        term: SEC1256_SYMBOLS.has((t.underlying || '').toUpperCase()) && t.instrument === 'option' ? '1256' : written ? 'ST' : taxTerm(date, t.closeDate),
      });
    }
  }
  return lines;
}

function cpaPackage(from, to) {
  const inRange = d => !!d && (!from || d >= from) && (!to || d <= to);
  const pos = buildPositions(), idx = journalIndex();
  const trades = pos.closedTrades.filter(t => inRange(t.closeDate)).sort((a, b) => a.closeDate.localeCompare(b.closeDate));
  const lines = taxLines(trades), sum = (a, k) => a.reduce((s, x) => s + (x[k] || 0), 0);
  const totals = ls => ({ n: ls.length, proceeds: sum(ls, 'proceeds'), basis: sum(ls, 'basis'), gain: sum(ls, 'gain') });
  const flags = detectWashSales(from || null, to || null);
  const orders = db.transactions.filter(t => inRange(t.date) && ['Buy', 'Sell', 'Buy to Open', 'Sell to Open', 'Buy to Close', 'Sell to Close'].includes(t.action))
    .sort((a, b) => a.date.localeCompare(b.date));
  const days = db.journalEntries.filter(e => e.kind === 'day' && inRange(e.date)).sort((a, b) => a.date.localeCompare(b.date));
  const months = new Map(), month = d => months.get(d.slice(0, 7)) || months.set(d.slice(0, 7), { orders: 0, days: new Set(), trades: 0, gain: 0, minutes: 0 }).get(d.slice(0, 7));
  for (const o of orders) { const m = month(o.date); m.orders++; m.days.add(o.date); }
  for (const t of trades) month(t.closeDate).trades++;
  for (const l of lines) month(l.trade.closeDate).gain += l.gain;
  for (const d of days) month(d.date).minutes += d.minutes || 0;
  const holds = trades.map(t => t.holdDays).filter(d => d != null).sort((a, b) => a - b);
  const income = new Map();
  for (const t of db.transactions) if (inRange(t.date) && (DIVIDEND_ACTIONS.has(t.action) || INTEREST_ACTIONS.has(t.action)) && t.amount) income.set(t.action, (income.get(t.action) || 0) + t.amount);
  const records = trades.map(t => ({ t, r: tradeRecord(t, idx) }));
  const dates = db.transactions.map(t => t.date).filter(Boolean).sort(), end = to && to < todayISO() ? to : todayISO();
  return {
    from, to, first: dates[0], last: dates[dates.length - 1],
    lateStart: !!from && dates[0] > addDaysISO(from, 7), earlyEnd: dates[dates.length - 1] < addDaysISO(end, -7),   // a week allows for quiet days
    trades, lines, total: totals(lines),
    terms: [['Short-term', 'ST'], ['Long-term', 'LT'], ['Section 1256 contracts', '1256']].map(([label, k]) => ({ label, ...totals(lines.filter(l => l.term === k)) })).filter(x => x.n || x.label !== 'Section 1256 contracts'),
    flags, flagged: new Set(flags.map(f => f.lossTxn.id)),
    deferred: trades.filter(t => t.basisDeferred),
    unmatched: pos.unmatchedCloses.filter(u => inRange(u.date)).sort((a, b) => a.date.localeCompare(b.date)),
    expiredOpen: pos.openPositions.filter(p => p.expiry && p.expiry < todayISO() && (!to || p.openDate <= to) && (!from || p.expiry >= from)),
    events: pos.corporateEvents.filter(e => !e.handled && inRange(e.date)),
    orders, days, minutes: sum(days, 'minutes'), months: [...months].sort((a, b) => a[0].localeCompare(b[0])),
    tradingDays: new Set(orders.map(o => o.date)).size, medianHold: holds.length ? holds[Math.floor((holds.length - 1) / 2)] : null,
    sameDay: holds.filter(d => d === 0).length, withinMonth: holds.filter(d => d <= 31).length, holdCount: holds.length,
    income: [...income], records, written: records.filter(x => x.r.planned || x.r.reviewed),
    purposes: { trading: records.filter(x => x.r.purpose === 'Trading').length, investment: records.filter(x => x.r.purpose === 'Investment').length },
  };
}
