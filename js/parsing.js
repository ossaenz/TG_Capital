let db = loadDB();

// ════════════════════════════════════════════════════════
// PARSING UTILITIES
// ════════════════════════════════════════════════════════

function parseMoney(s) {
  if (!s && s !== 0) return null;
  if (typeof s === 'number') return s;
  const clean = String(s).replace(/[$,\s]/g, '').trim();
  if (clean === '' || clean === '-') return null;
  return parseFloat(clean);
}

function parseDate(s) {
  if (!s) return null;
  // Handle "04/07/2026 as of 04/06/2026" — use settlement date (second)
  const asParts = String(s).match(/as of\s+(\d{2}\/\d{2}\/\d{4})/);
  const dateStr = asParts ? asParts[1] : String(s).trim();
  const m = dateStr.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!m) return null;
  return `${m[3]}-${m[1]}-${m[2]}`; // ISO
}

function parseQty(s) {
  if (s === null || s === undefined || s === '') return null;
  const v = parseFloat(String(s).replace(/,/g, ''));
  return isNaN(v) ? null : v;
}

// Parse Schwab option symbol: "SPY 04/09/2026 640.00 P"
function parseOptionSymbol(sym) {
  if (!sym) return null;
  const m = sym.trim().match(/^([A-Z0-9.]+)\s+(\d{2}\/\d{2}\/\d{4})\s+([\d.]+)\s+([CP])$/);
  if (!m) return null;
  return {
    underlying: m[1],
    expiry: parseDate(m[2]),
    strike: parseFloat(m[3]),
    optionType: m[4] === 'C' ? 'call' : 'put'
  };
}

const ETF_LIST = new Set([
  'SPY','QQQ','IWM','DIA','GLD','SLV','TLT','HYG','LQD','XLF','XLE','XLK','XLV','XLB',
  'XLP','XLI','XLY','XLU','XLRE','ARKK','ARKG','ARKQ','ARKF','ARKG','VTI','VOO','VEA',
  'VWO','VYM','VIG','VNQ','VGK','BND','AGG','EMB','SPLG','SPYM','TSLY','CONY','ULTY',
  'AMDY','NAIL','EWW','VGT','VOOG','VTWO',
]);

function classifyInstrument(sym, action) {
  if (!sym) return 'other';
  if (parseOptionSymbol(sym)) return 'option';
  if (ETF_LIST.has(sym.trim().toUpperCase())) return 'etf';
  return 'stock';
}

const RESERVED_ACTION_TOKENS = new Set([
  'BUY', 'SELL', 'BOT', 'SOLD', 'ASSIGNED', 'EXPIRED',
  'SELL TO OPEN', 'BUY TO CLOSE', 'BUY TO OPEN', 'SELL TO CLOSE',
]);

function normalizeAction(action) {
  return String(action || '').trim();
}

function sanitizeSymbol(rawSymbol, action) {
  const sym = String(rawSymbol || '').trim().toUpperCase();
  if (!sym) return '';
  if (RESERVED_ACTION_TOKENS.has(sym)) return '';

  const normalizedAction = normalizeAction(action).toUpperCase();
  if (normalizedAction === 'BOT' || normalizedAction === 'SOLD') return '';

  return sym;
}

function moneyKey(v) {
  if (v === null || v === undefined || Number.isNaN(v)) return '';
  return Number(v).toFixed(4);
}

// Income rows, by Schwab action name. "Qualified" is the broker's own classification.
const QUALIFIED_DIV_ACTIONS = new Set(['Qualified Dividend', 'Qual Div Reinvest', 'Special Qual Div', 'Long Term Cap Gain']);
const NONQUAL_DIV_ACTIONS = new Set(['Non-Qualified Div', 'Pr Yr Non-Qual Div', 'Pr Yr Cash Div', 'Short Term Cap Gain']);
const DIVIDEND_ACTIONS = new Set([...QUALIFIED_DIV_ACTIONS, ...NONQUAL_DIV_ACTIONS,
  'Cash Dividend', 'Special Dividend', 'Reinvest Dividend', 'Pr Yr Div Reinvest']);
const INTEREST_ACTIONS = new Set(['Credit Interest', 'Bank Interest', 'Bond Interest', 'Margin Interest']);

// Generate a stable row ID for deduplication
function rowId(t) {
  return [
    t.rawDate || '',
    t.date || '',
    normalizeAction(t.action),
    sanitizeSymbol(t.symbol, t.action),
    t.acctgRuleCd || '',
    t.quantity ?? '',
    moneyKey(t.price),
    moneyKey(t.fees),
    moneyKey(t.amount),
    String(t.description || '').trim(),
  ].join('|') + (t.occ > 1 ? '|#' + t.occ : '');
}

/** Two identical fills on one day are two trades. Number the repeats within a file so both are kept,
 *  while importing the same (or an overlapping) file again still matches row for row. */
function numberRepeats(txns) {
  const seen = new Map();
  for (const t of txns) {
    const n = (seen.get(t.id) || 0) + 1;
    seen.set(t.id, n);
    if (n > 1) { t.occ = n; t.id = rowId(t); }
  }
  return txns;
}

// Structured text fields (ticker, action, underlying) can never legitimately contain markup
// characters. Strip them at the boundary as defence-in-depth; free text (description) is escaped at render.
function _stripMarkup(v) { return v == null || typeof v === 'number' ? v : String(v).replace(/[<>"'`]/g, ''); }
const _numOrNull = v => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

function sanitizeTransaction(rawTxn) {
  const t = Object.assign({}, rawTxn || {});
  for (const k of ['action', 'symbol', 'underlying', 'optionType', 'instrument', 'rawDate', 'date', 'expiry', 'batchId', 'acctgRuleCd']) t[k] = _stripMarkup(t[k]);
  t.action = normalizeAction(t.action);
  t.symbol = sanitizeSymbol(t.symbol, t.action);
  t.rawDate = (t.rawDate || '').trim();
  t.date = t.date || parseDate(t.rawDate) || null;
  // Restored files can hold any type here, and views print these without escaping.
  for (const k of ['quantity', 'price', 'amount', 'strike']) t[k] = _numOrNull(t[k]);
  t.fees = Number(t.fees) || 0;
  t.description = (t.description || '').trim();
  t.acctgRuleCd = t.acctgRuleCd == null ? '' : String(t.acctgRuleCd).trim();
  if (t.instrument === 'stock' || t.instrument === 'etf') t.instrument = classifyInstrument(t.symbol);   // re-label rows saved under an older ETF list
  t.id = rowId(t);
  return t;
}

function dedupeTransactions(items) {
  const unique = [];
  const seen = new Set();
  for (const item of items || []) {
    const t = sanitizeTransaction(item);
    if (!t.action && !t.symbol) continue;
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    unique.push(t);
  }
  unique.sort((a, b) => (b.date || b.rawDate || '').localeCompare(a.date || a.rawDate || ''));
  return unique;
}

function sanitizeDB(rawDB) {
  const next = Object.assign(createEmptyDB(), rawDB || {});
  next.transactions = dedupeTransactions(next.transactions || []);

  const seenBatch = new Set();
  next.importBatches = (next.importBatches || []).filter(b => {
    if (!b || !b.id || seenBatch.has(b.id)) return false;
    seenBatch.add(b.id);
    return true;
  }).map(b => ({ ...b, id: _stripMarkup(b.id), fileName: _stripMarkup(b.fileName), importedAt: _stripMarkup(b.importedAt),
    total: _numOrNull(b.total), added: _numOrNull(b.added), dupes: _numOrNull(b.dupes) }));

  // Ids are left alone: they contain the broker's description text and link notes to trades, so views escape them.
  next.journalEntries = (next.journalEntries || []).filter(e => e && typeof e === 'object').map(e => {
    const j = { ...e };
    for (const k of ['quantity', 'price', 'strike']) if (k in j) j[k] = _numOrNull(j[k]);
    for (const k of ['date', 'symbol', 'underlying', 'action', 'expiry', 'instrument', 'optionType']) if (k in j) j[k] = _stripMarkup(j[k]);
    return cleanJournalFields(j);
  });
  next.version = 4;
  return next;
}

/** Same journal entry on both sides: the latest user edit wins. An entry nobody has edited (importing
 *  a CSV creates blank ones) never beats an edited one, however recent it is. */
function newerEntry(local, remote) {
  const editedAt = e => (Date.parse(e.updatedAt) - Date.parse(e.createdAt) > 1000 ? Date.parse(e.updatedAt) : 0);
  const l = editedAt(local), r = editedAt(remote);
  if (l !== r) return r > l ? remote : local;
  return !local.notes && remote.notes ? remote : local;
}

function mergeDatabases(localDB, remoteDB) {
  const left = sanitizeDB(localDB);
  const right = sanitizeDB(remoteDB);

  const merged = createEmptyDB();
  merged.transactions = dedupeTransactions([...(right.transactions || []), ...(left.transactions || [])]);

  const importBatches = [...(right.importBatches || []), ...(left.importBatches || [])];
  const seen = new Set();
  merged.importBatches = importBatches.filter(b => {
    if (!b || !b.id || seen.has(b.id)) return false;
    seen.add(b.id);
    return true;
  });

  const journalEntries = [...(right.journalEntries || []), ...(left.journalEntries || [])];
  const byId = new Map();
  for (const j of journalEntries) if (j && j.id) byId.set(j.id, byId.has(j.id) ? mergeJournalEntry(j, byId.get(j.id)) : j);
  merged.journalEntries = [...byId.values()];

  return merged;
}

// ════════════════════════════════════════════════════════
// CSV PARSER
// ════════════════════════════════════════════════════════
function parseCSV(text) {
  const lines = text.split('\n');
  const headerLine = lines.find(line => line.trim());
  if (!headerLine) return [];
  const headerIndex = lines.indexOf(headerLine);
  const headers = headerLine.split(',').map(h => h.trim().replace(/^"|"$/g, ''));
  const rows = [];
  for (let i = headerIndex + 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    // Simple CSV parse (handles quoted commas for Schwab)
    const cells = [];
    let inQ = false, cur = '';
    for (const ch of line) {
      if (ch === '"') { inQ = !inQ; }
      else if (ch === ',' && !inQ) { cells.push(cur.trim()); cur = ''; }
      else cur += ch;
    }
    cells.push(cur.trim());
    const row = {};
    headers.forEach((h, idx) => { row[h] = cells[idx] || ''; });
    rows.push(row);
  }
  return rows;
}

function looksLikeFidelityAccountsHistory(rows) {
  if (!rows || rows.length === 0) return false;
  const headers = Object.keys(rows[0] || {}).map(h => h.trim().toLowerCase());
  return headers.includes('run date') && headers.includes('account number') && headers.includes('settlement date');
}

function normalizeFidelityAction(actionText) {
  const text = String(actionText || '').trim().toUpperCase();
  if (!text) return '';
  if (text.startsWith('YOU BOUGHT ')) return 'Buy';
  if (text.startsWith('YOU SOLD ')) return 'Sell';
  if (text.includes('DIVIDEND')) return 'Cash Dividend';
  if (text.includes('INTEREST')) return 'Credit Interest';
  if (text.includes('EXCHANGE IN')) return 'Exchange In';
  if (text.includes('EXCHANGE OUT')) return 'Exchange Out';
  return String(actionText || '').trim();
}

function parseFidelitySymbol(actionText, description, fallbackSymbol) {
  const raw = `${actionText || ''} ${description || ''}`.toUpperCase();
  const match = raw.match(/\(([A-Z0-9.\-]+)\)/);
  if (match && match[1]) return match[1].trim();
  return String(fallbackSymbol || '').trim().toUpperCase();
}

function fidelityRowsToCanonical(rows) {
  const out = [];
  for (const row of rows || []) {
    const actionText = row['Action'] || row.action || '';
    const action = normalizeFidelityAction(actionText);
    if (!action || action === 'Exchange In' || action === 'Exchange Out') continue;

    const runDate = row['Run Date'] || row['Date'] || row.date || '';
    const settlementDate = row['Settlement Date'] || row['Settlement'] || '';
    const description = (row['Description'] || row.description || '').trim();
    const symbol = parseFidelitySymbol(actionText, description, row['Symbol'] || row.symbol || '');
    const quantity = parseQty(row['Quantity'] ?? row.quantity ?? '');
    const price = parseMoney(row['Price ($)'] ?? row['Price'] ?? row.price ?? '');
    const commission = parseMoney(row['Commission ($)'] ?? row['Fees ($)'] ?? row['Fees & Comm'] ?? row.fees ?? '') || 0;
    const amount = parseMoney(row['Amount ($)'] ?? row['Amount'] ?? row.amount ?? '');

    if (!symbol && !/DIVIDEND|INTEREST/i.test(action)) continue;

    out.push({
      rawDate: String(runDate || settlementDate || '').trim(),
      date: parseDate(runDate) || parseDate(settlementDate) || null,
      action,
      symbol,
      description,
      quantity,
      price,
      fees: commission,
      amount,
      acctgRuleCd: (row['Type'] || row.type || '').trim(),
    });
  }
  return out;
}

function normalizeImportedCsvRows(fileName, rows) {
  if (looksLikeFidelityAccountsHistory(rows)) {
    addLog(`  → detected Fidelity accounts history; normalizing rows`, 'info');
    return fidelityRowsToCanonical(rows);
  }
  return rows;
}

function normalizeRow(raw, batchId) {
  const action = normalizeAction(raw['Action']);
  const symbol = sanitizeSymbol(raw['Symbol'], action);
  const optInfo = parseOptionSymbol(symbol);
  const inst = classifyInstrument(symbol, action);
  const qty = parseQty(raw['Quantity']);
  const price = parseMoney(raw['Price']);
  const fees = parseMoney(raw['Fees & Comm']);
  const amount = parseMoney(raw['Amount']);
  const rawDate = (raw['Date'] || '').trim();
  const date = parseDate(rawDate);

  let direction = null;
  if (['Sell to Open','Buy to Close','Buy to Open','Sell to Close'].includes(action)) {
    direction = ['Sell to Open','Sell to Close'].includes(action) ? 'short' : 'long';
  } else if (action === 'Buy') { direction = 'long'; }
  else if (action === 'Sell') { direction = 'short'; }

  const t = {
    rawDate, date, action, symbol, description: (raw['Description'] || '').trim(),
    quantity: qty, price, fees: fees || 0, amount,
    acctgRuleCd: (raw['AcctgRuleCd'] || '').trim(),
    instrument: inst,
    optionType: optInfo ? optInfo.optionType : null,
    underlying: optInfo ? optInfo.underlying : (inst !== 'option' ? symbol : null),
    strike: optInfo ? optInfo.strike : null,
    expiry: optInfo ? optInfo.expiry : null,
    direction,
    batchId,
  };

  // Schwab records 'Exercised' (CC called away) with the underlying ticker as the
  // symbol rather than the full option symbol, so classifyInstrument returns 'stock'.
  // Override so the engine can find the matching option lot.
  if (action === 'Exercised' && !optInfo) {
    t.instrument = 'option';
    t.underlying = symbol; // symbol IS the underlying ticker in this case
  }

  return sanitizeTransaction(t);
}

function importRecords(rawRows, fileName, batchId) {
  setDB(sanitizeDB(db));
  const existingIds = new Set(db.transactions.map(t => t.id));
  let added = 0, dupes = 0;
  const newTxns = [];
  const parsed = rawRows.filter(raw => raw['Action'] || raw['Symbol']).map(raw => normalizeRow(raw, batchId));
  for (const t of numberRepeats(parsed)) {
    if (!t.symbol && !t.action) continue;
    if (existingIds.has(t.id)) { dupes++; continue; }
    existingIds.add(t.id);
    newTxns.push(t);
    added++;
  }
  db.transactions.push(...newTxns);
  db.transactions = dedupeTransactions(db.transactions);

  // Create journal entries for trade transactions (actions that represent actual trades)
  const tradeActions = ['Buy to Open', 'Sell to Open', 'Buy to Close', 'Sell to Close', 'Buy', 'Sell', 'Assigned', 'Expired', 'Exercised'];
  const now = new Date().toISOString();
  for (const txn of newTxns) {
    if (tradeActions.includes(txn.action)) {
      const entry = {
        id: 'journal_' + txn.id,
        transactionId: txn.id,
        date: txn.date || txn.rawDate,
        symbol: txn.symbol,
        action: txn.action,
        quantity: txn.quantity,
        price: txn.price,
        underlying: txn.underlying,
        strike: txn.strike,
        expiry: txn.expiry,
        instrument: txn.instrument,
        strategy: (typeof inferStrategy === 'function' ? inferStrategy(txn) : null) || '',
        notes: '',
        screenshots: [],
        createdAt: now,
        updatedAt: now,
      };
      db.journalEntries.push(entry);
    }
  }

  db.importBatches.push({ id: batchId, fileName: _stripMarkup(String(fileName || '')), importedAt: new Date().toISOString(), total: rawRows.length, added, dupes });
  saveDB(db);
  return { added, dupes, total: rawRows.length };
}
