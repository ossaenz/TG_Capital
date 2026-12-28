'use strict';

// ════════════════════════════════════════════════════════
// TRADE REPORT DRAWER
// Per-trade detail: P&L, R-multiple, premium capture, hold, tags and notes.
// Tags and notes are stored on the trade's CLOSING journal entry, so they
// survive re-imports and show up in the Insights tag report.
// ════════════════════════════════════════════════════════

const TR_TAGS = [
  'Setup: Trend', 'Setup: Range', 'Setup: Earnings', 'Setup: Reversal',
  'Mistake: FOMO', 'Mistake: Early exit', 'Mistake: Late exit', 'Mistake: Oversized',
  'Emotion: Calm', 'Emotion: Anxious', 'Emotion: Revenge',
];

const PREFS_KEY = 'tgcapital_prefs_v1';
function loadPrefs() {
  try { return Object.assign({ rValue: null, maxLossPerTrade: null }, JSON.parse(localStorage.getItem(PREFS_KEY) || '{}')); }
  catch (e) { return { rValue: null, maxLossPerTrade: null }; }
}
function savePrefs(p) { try { localStorage.setItem(PREFS_KEY, JSON.stringify(p)); } catch (e) { /* quota or private mode */ } }

/** Stable key for a closed trade: its closing transaction id. */
function trKey(t) {
  return t.closeTxn ? t.closeTxn.id : [t.symbol, t.openDate, t.closeDate, t.qty].join('|');
}
function trFind(key) {
  return buildPositions().closedTrades.find(t => trKey(t) === key) || null;
}

/** Days between two YYYY-MM-DD dates (calendar days). */
function trDaysBetween(a, b) {
  if (!a || !b) return null;
  const [ya, ma, da] = a.split('-').map(Number), [yb, mb, db_] = b.split('-').map(Number);
  return Math.round((Date.UTC(yb, mb - 1, db_) - Date.UTC(ya, ma - 1, da)) / 86400000);
}

/** Side of an option position from the opening credit sign; stock trades are long. */
function trSide(t) {
  if (t.instrument !== 'option') return 'long';
  return (t.openCredit || 0) > 0 ? 'short' : 'long';
}

/** R-multiple = net P&L ÷ $ risked per trade (set in the Insights tab). Null if unset. */
function trRMultiple(t) {
  const r = loadPrefs().rValue;
  return r && r > 0 ? (t.netPnl || 0) / r : null;
}

/** Premium capture for short options: share of the credit kept. */
function trPremiumCapture(t) {
  if (trSide(t) !== 'short' || !(t.openCredit > 0)) return null;
  return (t.netPnl || 0) / t.openCredit;
}

/** The closing journal entry for a trade, created if missing (so tags/notes always have a home). */
function trCloseEntry(t, create) {
  const id = t.closeTxn && t.closeTxn.id;
  if (!id) return null;
  let e = db.journalEntries.find(x => x.transactionId === id);
  if (!e && create) {
    const now = new Date().toISOString();
    e = { id: 'journal_' + id, transactionId: id, date: t.closeTxn.date || t.closeDate, symbol: t.symbol,
      action: t.closeTxn.action, quantity: t.closeTxn.quantity, price: t.closeTxn.price, underlying: t.underlying,
      strike: t.strike, expiry: t.expiry, instrument: t.instrument, strategy: '', notes: '', screenshots: [],
      createdAt: now, updatedAt: now };
    db.journalEntries.push(e);
  }
  return e;
}

/** Tags on a trade (from its closing entry). */
function trTags(t) {
  const e = trCloseEntry(t, false);
  return Array.isArray(e && e.tags) ? e.tags : [];
}

// ── Drawer ──────────────────────────────────────────────
let _trCurrentKey = null;

function openTradeReport(key) {
  const t = trFind(key);
  if (!t) { toast('That trade is no longer in the ledger.', 'warn'); return; }
  _trCurrentKey = key;
  renderTradeReport(t);
  document.getElementById('trScrim').classList.add('open');
  document.getElementById('trDrawer').classList.add('open');
  document.getElementById('trDrawer').setAttribute('aria-hidden', 'false');
  setTimeout(() => document.getElementById('trClose')?.focus(), 0);
}
function closeTradeReport() {
  document.getElementById('trScrim')?.classList.remove('open');
  document.getElementById('trDrawer')?.classList.remove('open');
  document.getElementById('trDrawer')?.setAttribute('aria-hidden', 'true');
  _trCurrentKey = null;
}

function renderTradeReport(t) {
  const body = document.getElementById('trBody');
  const pnl = t.netPnl || 0;
  const r = trRMultiple(t), cap = trPremiumCapture(t), hold = trDaysBetween(t.openDate, t.closeDate);
  const side = trSide(t), tags = trTags(t), entry = trCloseEntry(t, false);
  const outcome = pnl > 0 ? ['WIN', 'pill-win'] : pnl < 0 ? ['LOSS', 'pill-loss'] : ['FLAT', ''];
  const label = t.instrument === 'option'
    ? `${esc(t.underlying || t.symbol)} ${esc(t.optionType === 'call' ? 'Call' : 'Put')} ${esc(t.strike ?? '')} · exp ${esc(t.expiry || '—')}`
    : esc(t.symbol);
  const stat = (k, v, cls = '') => `<div class="tr-stat"><div class="stat-l">${k}</div><div class="tr-stat-v ${cls}">${v}</div></div>`;
  const tagChips = tags.map(g => `<span class="tag-chip">${esc(g)}<button type="button" class="tag-x" aria-label="Remove ${esc(g)}" onclick="trToggleTag(${jsq(g)})">×</button></span>`).join('') || '<span class="field-hint">No tags yet.</span>';
  const presets = TR_TAGS.map(g => `<button type="button" class="tag-chip tag-add ${tags.includes(g) ? 'on' : ''}" aria-pressed="${tags.includes(g)}" onclick="trToggleTag(${jsq(g)})">${esc(g)}</button>`).join('');

  body.innerHTML = `
    <div class="tr-head">
      <div>
        <div class="tr-sym">${esc(t.symbol)}</div>
        <div class="field-hint">${label}</div>
      </div>
      <div class="pill-row"><span class="pill ${side === 'short' ? 'pill-short' : 'pill-long'}">${side.toUpperCase()}</span><span class="pill ${outcome[1]}">${outcome[0]}</span></div>
    </div>
    <div class="tr-big ${pnlCls(pnl) === 'g' ? 'pos' : pnlCls(pnl) === 'r' ? 'neg' : ''}">${fmtSigned(pnl)}</div>
    <div class="tr-stats">
      ${stat('R multiple', r === null ? '—' : (r >= 0 ? '+' : '') + r.toFixed(2) + 'R', r === null ? '' : r >= 0 ? 'pos' : 'neg')}
      ${stat('Premium kept', cap === null ? '—' : fmtPct(cap, 0), cap === null ? '' : cap >= 0.5 ? 'pos' : '')}
      ${stat('Hold', hold === null ? '—' : hold + ' d')}
      ${stat('Qty', esc(t.qty ?? '—'))}
      ${stat('Opened', esc(t.openDate || '—'))}
      ${stat('Closed', esc(t.closeDate || '—'))}
      ${stat('Fees', fmtSigned(-(t.fees || 0)))}
      ${stat('How closed', esc(tradeCloseType(t)))}
    </div>
    <div class="ui-sep"></div>
    <div class="field-label">Tags</div>
    <div class="tag-row">${tagChips}</div>
    <div class="tag-row tag-presets">${presets}</div>
    <div class="field" style="margin-top:14px">
      <label for="trCustomTag">Custom tag</label>
      <div style="display:flex;gap:8px"><input id="trCustomTag" type="text" maxlength="40" placeholder="e.g. Setup: Breakout"><button class="btn btn-sm" type="button" onclick="trAddCustomTag()">Add</button></div>
    </div>
    <div class="field" style="margin-top:14px">
      <label for="trNotes">Notes &amp; reasoning</label>
      <textarea id="trNotes" rows="5" maxlength="5000" placeholder="Why you took it, what you'd change…">${esc(noteParts(entry).own)}</textarea>
      ${noteParts(entry).auto ? `<div class="field-hint">Written by the app: ${esc(noteParts(entry).auto.replace('Auto-note: ', ''))}</div>` : ''}
      <div style="display:flex;justify-content:flex-end;margin-top:8px"><button class="btn btn-sm btn-primary" type="button" onclick="trSaveNotes()">Save notes</button></div>
    </div>
    <div class="field-hint">Realized P&amp;L is from closed lots only. Open positions are not shown here. R multiple needs an R value set in Insights.</div>`;
}

function _trPersist(msg) {
  saveDB(db);
  if (typeof renderInsights === 'function' && document.getElementById('view-insights')?.classList.contains('active')) renderInsights();
  if (msg) toast(msg, 'ok', 1800);
}

function trToggleTag(tag) {
  const t = _trCurrentKey && trFind(_trCurrentKey); if (!t) return;
  const e = trCloseEntry(t, true);
  const set = new Set(Array.isArray(e.tags) ? e.tags : []);
  set.has(tag) ? set.delete(tag) : set.add(tag);
  journalSet(e, { tags: [...set].slice(0, 20) });
  _trPersist();
  renderTradeReport(t);
}

function trAddCustomTag() {
  const input = document.getElementById('trCustomTag');
  const v = (input.value || '').replace(/[<>"'`]/g, '').trim().slice(0, 40);
  if (!v) return;
  if (_trCurrentKey) { const t = trFind(_trCurrentKey); if (t) { const e = trCloseEntry(t, true); journalSet(e, { tags: [...new Set([...(e.tags || []), v])].slice(0, 20) }); _trPersist(); renderTradeReport(t); } }
  input.value = '';
}

function trSaveNotes() {
  const t = _trCurrentKey && trFind(_trCurrentKey); if (!t) return;
  const e = trCloseEntry(t, true);
  journalSet(e, { notes: (document.getElementById('trNotes').value || '').slice(0, 5000) });
  _trPersist('Notes saved.');
}

document.addEventListener('keydown', ev => { if (ev.key === 'Escape' && _trCurrentKey) closeTradeReport(); });
