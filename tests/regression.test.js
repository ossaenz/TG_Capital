// Regression checks for the money math and the save/merge paths. Run: node tests/regression.test.js
// Loads the real app scripts (plain globals, no modules) into a sandbox with a minimal fake browser.
const vm = require('vm'), fs = require('fs'), path = require('path'), assert = require('assert');

function app() {
  const store = {};
  const c = {
    console, URL, URLSearchParams, Blob, setTimeout: () => 0, clearTimeout() {}, addEventListener() {}, addLog() {}, refreshAll() {},
    localStorage: { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = v; } },
    document: { getElementById: () => null, addEventListener() {}, querySelectorAll: () => [], documentElement: {} }, MutationObserver: class { observe() {} },
  };
  c.window = c;
  vm.createContext(c);
  for (const f of ['util', 'journal-record', 'storage', 'parsing', 'engine', 'analytics', 'stats', 'table', 'date-presets', 'views/journal', 'views/journal-report'])
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../js', f + '.js'), 'utf8'), c, { filename: f + '.js' });
  vm.runInContext("var dashboardInstruments = 'all'", c);
  c.run = src => vm.runInContext(src, c);
  c.run('toast = () => {}');
  c.imp = rows => { c._rows = rows; return c.run("importRecords(_rows, 'f.csv', 'b' + Math.random())"); };
  return c;
}
const row = (Date, Action, Symbol, Quantity, Price, Amount) =>
  ({ Date, Action, Symbol, Quantity: String(Quantity), Price: String(Price), 'Fees & Comm': '0', Amount: String(Amount), Description: '' });
const PUT = 'SPY 01/16/2026 500.00 P', CALL = 'IBM 01/16/2026 110.00 C';
const net = c => c.run('buildPositions().closedTrades.reduce((s, t) => s + t.netPnl, 0)');

const tests = {
  'every journal change keeps its date and the earlier text; app-written text never counts as the trader\'s'() {
    const c = app();
    c.imp([row('01/05/2026', 'Sell to Open', PUT, 1, 1, 100), row('01/16/2026', 'Expired', PUT, 1, '', '')]);
    const rec = () => c.run('tradeRecord(buildPositions().closedTrades[0], journalIndex())');
    c.run("var e = db.journalEntries.find(e => e.action === 'Expired'); e.notes = _autoNoteForOutcome(e, buildPositions().closedTrades)");
    assert.match(rec().autoNote, /expired worthless/); assert.equal(rec().reviewed, false); assert.equal(rec().strategyYours, false);
    c.run("journalSet(e, { notes: 'Held too long', strategy: 'Cash-Secured Put' }, '2026-01-17T15:00:00.000Z'); journalSet(e, { notes: 'Held to expiry' }, '2026-02-01T15:00:00.000Z')");
    assert.equal(rec().notes, 'Held to expiry'); assert.match(rec().autoNote, /expired worthless/); assert.equal(rec().strategyYours, true);
    assert.deepEqual(JSON.parse(c.run('JSON.stringify(e.history.map(h => h.from))')), ['', 'Held too long']);
    assert.equal(c.run("journalSet(e, { notes: 'Held to expiry' })"), false);
    c.run("var o = db.journalEntries.find(e => e.action === 'Sell to Open'); journalSet(o, { reason: 'Support at 500' }, '2026-01-05T15:00:00.000Z'); journalSet(o, { exitPlan: 'Close at 50%' }, '2026-03-01T15:00:00.000Z')");
    assert.equal(rec().planned, true);
    assert.equal(c.run("writtenWhen(o, 'reason', '2026-01-05', '2026-01-16').late"), false);
    assert.equal(c.run("writtenWhen(o, 'exitPlan', '2026-01-05', '2026-01-16').text"), 'written after the trade closed');
  },
  'journal report counts trades, not orders, and only what the trader wrote'() {
    const c = app();
    c.imp([row('01/05/2026', 'Sell to Open', PUT, 1, 1, 100), row('01/16/2026', 'Expired', PUT, 1, '', ''), row('01/06/2026', 'Buy to Open', CALL, 1, 2, -200), row('01/16/2026', 'Expired', CALL, 1, '', '')]);
    c.run("for (const e of db.journalEntries) if (e.action === 'Expired') e.notes = _autoNoteForOutcome(e, buildPositions().closedTrades)");
    const g = () => c.run("journalGroups(_jtRows().filter(x => !x.t.open), () => 'all')[0]");
    assert.deepEqual([g().n, g().wins, g().net, g().reviewed], [2, 1, -100, 0]);
    c.run("journalSet(db.journalEntries.find(e => e.action === 'Expired'), { lesson: 'Smaller size' })");
    assert.equal(g().reviewed, 1);
  },
  async 'text written after a Drive save is kept, and a slow save never overwrites a newer one'() {
    const c = app(); c.imp([row('01/05/2026', 'Sell to Open', PUT, 1, 1, 100)]);
    c.run(`var toasts = [], remote = JSON.parse(JSON.stringify(db)), waits = [40, 0]; toast = m => toasts.push(m);
      storageMeta.driveFileId = 'x'; ensureDriveToken = async () => {}; createDriveBackup = async () => {};
      downloadDriveData = async () => JSON.parse(JSON.stringify(remote));
      uploadDriveData = async (id, d) => { const s = JSON.stringify(d), ms = waits.shift() || 0; await new Promise(r => later(r, ms)); remote = JSON.parse(s); };
      var held = db.journalEntries[0];`.replace('later', 'window.later'));
    c.later = setTimeout;
    c.run("journalSet(held, { reason: 'first' }); saveDB(db)"); const slow = c.run("syncToGoogleDrive('auto')");
    await new Promise(r => setTimeout(r, 10));
    c.run("journalSet(held, { reason: 'second' }); saveDB(db)"); const fast = c.run("syncToGoogleDrive('auto')");
    await slow; assert.equal(c.run('unsaved'), true);
    await fast; assert.equal(c.run('unsaved'), false);
    assert.equal(c.run('db.journalEntries[0] === held'), true);
    assert.equal(c.run('remote.journalEntries[0].reason'), 'second');
    assert.equal(c.run('missingCopies().join()'), 'file');   // Drive has it, this computer does not
    c.run("downloadDriveData = async () => { throw new Error('offline'); }; saveDB(db)"); await c.run("syncToGoogleDrive('auto')");
    assert.equal(c.run('unsaved'), true); assert.match(c.run('toasts.at(-1)'), /Not saved to Drive yet/);
  },
  'journal edits made on two devices are both kept'() {
    const c = app(), m = (a, b) => { c._a = a; c._b = b; return JSON.parse(c.run('JSON.stringify(mergeJournalEntry(_a, _b))')); };
    const h = (at, field, from = '') => ({ at: `2026-01-${at}T00:00:00.000Z`, field, from }), base = { id: 'j', createdAt: '2026-01-01T00:00:00.000Z' };
    const a = { ...base, updatedAt: '2026-01-03T00:00:00.000Z', reason: 'A', lesson: 'old lesson', history: [h('02', 'reason'), h('03', 'lesson')] };
    const b = { ...base, updatedAt: '2026-01-05T00:00:00.000Z', lesson: 'new lesson', history: [h('05', 'lesson')] };
    for (const r of [m(a, b), m(b, a)]) {
      assert.equal(r.reason, 'A'); assert.equal(r.lesson, 'new lesson');
      assert.ok(r.history.some(x => x.from === 'old lesson'));
      assert.deepEqual(m(r, b), r);   // merging again adds nothing
    }
  },
  'tax lines: sold options, split holding periods, and totals that equal the ledger'() {
    const c = app();
    c.imp([row('01/02/2024', 'Buy', 'IBM', 50, 100, -5000), row('01/05/2026', 'Buy', 'IBM', 50, 120, -6000), row('02/06/2026', 'Sell', 'IBM', 100, 130, 13000),
      row('01/05/2026', 'Sell to Open', PUT, 1, 1, 100), row('01/16/2026', 'Expired', PUT, 1, '', ''), row('01/06/2026', 'Buy to Open', CALL, 1, 2, -200), row('01/16/2026', 'Expired', CALL, 1, '', '')]);
    const d = c.run("cpaPackage('2026-01-01', '2026-12-31')"), by = f => d.lines.find(f);
    assert.equal(d.lines.filter(l => l.trade.symbol === 'IBM').length, 2);
    assert.deepEqual([by(l => l.term === 'LT').gain, by(l => l.acquired === '2026-01-05' && !l.written).gain], [1500, 500]);
    const put = by(l => l.written); assert.deepEqual([put.acquired, put.sold, put.proceeds, put.basis], ['2026-01-16', '2026-01-05', 100, 0]);
    assert.equal(by(l => l.trade.symbol === CALL).gain, -200);
    assert.equal(d.total.gain, net(c)); assert.equal(d.total.gain, 1900);
    assert.equal(d.lateStart, false); assert.equal(c.run("cpaPackage('2026-01-01', '2026-12-31')").last, '2026-02-06');
    assert.equal(c.run("cpaPackage('2025-01-01', '2026-01-31')").earlyEnd, false); assert.equal(c.run("cpaPackage('2026-01-01', '2026-03-31')").earlyEnd, true);
  },
  'a lot closed in pieces pays its premium once'() {
    const c = app();
    c.imp([row('01/05/2026', 'Sell to Open', PUT, 3, 1, 300), row('01/06/2026', 'Buy to Close', PUT, 1, .5, -50), row('01/07/2026', 'Buy to Close', PUT, 1, .5, -50)]);
    assert.equal(net(c), 100);
    assert.equal(c.run('buildPositions().openPositions[0].premiumRcvd'), 100);
    assert.equal(c.run('buildPositions().openPositions[0].avgCost'), 100);
  },
  'closing more than was opened books only the matched part'() {
    const c = app();
    c.imp([row('01/05/2026', 'Sell to Open', PUT, 1, 1, 100), row('01/06/2026', 'Buy to Close', PUT, 3, .5, -150)]);
    assert.equal(net(c), 50);
    const u = c.run('buildPositions().unmatchedCloses[0]');
    assert.equal(u.qty, 2); assert.equal(u.amount, -100);
  },
  'identical fills are kept, re-import adds nothing'() {
    const c = app(), rows = [row('01/05/2026', 'Sell to Open', PUT, 1, 1, 99), row('01/05/2026', 'Sell to Open', PUT, 1, 1, 99)];
    assert.equal(c.imp(rows).added, 2);
    assert.equal(c.imp(rows).added, 0);
    assert.equal(c.run('sanitizeDB(JSON.parse(JSON.stringify(db))).transactions.length'), 2);
  },
  'stock bought last year and sold this year is realized this year, taxed by holding period'() {
    const c = app();
    c.imp([row('01/02/2025', 'Buy', 'IBM', 100, 100, -10000), row('02/06/2026', 'Sell', 'IBM', 100, 110, 11000)]);
    const s = c.run("computeStatsByDateRange('2026-01-01', '2026-12-31')");
    assert.equal(s.realized, 1000); assert.equal(s.taxStock, 200);
  },
  'stock sales use the oldest shares first, even against a same-day buy'() {
    const c = app();
    c.imp([row('01/05/2026', 'Buy', 'JBLU', 1, 100, -100), row('02/05/2026', 'Buy', 'JBLU', 1, 80, -80), row('02/05/2026', 'Sell', 'JBLU', 1, 90, 90)]);
    assert.equal(net(c), -10);
    assert.equal(c.run('db.transactions[0].instrument'), 'stock');
  },
  'TD Ameritrade option removals close the position; assignment premium moves to the shares'() {
    const c = app(), P2 = 'SPY 01/16/2026 400.00 P', tda = (s, why) => ({ ...row('01/20/2026', 'Journaled Shares', s, 1, '', ''), Description: 'TDA TRAN - REMOVAL OF OPTION DUE TO ' + why });
    c.imp([row('01/05/2026', 'Sell to Open', PUT, 1, 1, 100), row('01/05/2026', 'Sell to Open', P2, 1, .5, 50), tda(PUT, 'ASSIGNMENT'), tda(P2, 'EXPIRATION'),
      row('01/20/2026 as of 01/16/2026', 'Buy', 'SPY', 100, 500, -50000)]);
    assert.equal(net(c), 50);
    const p = c.run('buildPositions().openPositions');
    assert.equal(p.length, 1); assert.equal(p[0].avgCost, 499);
    assert.ok(c.run("buildPositions().closedTrades.every(t => t.closeDate === '2026-01-16')"));
  },
  'a contract renamed by a split closes the original lot'() {
    const c = app();
    c.imp([row('11/14/2025', 'Sell to Open', 'TSLY 12/19/2025 7.00 P', 1, .5, 50), row('12/09/2025', 'Buy to Close', 'TSLY1 12/19/2025 7.00 P', 1, .05, -5),
      row('01/10/2025', 'Sell to Open', 'VTNR 10/17/2025 0.50 P', 1, .2, 20), row('10/17/2025', 'Expired', 'VTNRQ 10/17/2025 0.50 P', 1, '', '')]);
    assert.equal(net(c), 65); assert.equal(c.run('buildPositions().openPositions.length'), 0);
  },
  'expiry ladder: cash for short puts, shares for short calls, nothing expired or long'() {
    const c = app(), o = (underlying, strike, optionType, expiry, direction = 'short', qty = 1) => ({ instrument: 'option', underlying, strike, optionType, expiry, direction, qty });
    c._p = [o('SPY', 500, 'put', '2026-02-20'), o('SPY', 500, 'put', '2026-02-20'), o('IBM', 110, 'call', '2026-01-16', 'short', 2), o('IBM', 90, 'put', '2026-01-02'), o('IBM', 90, 'put', '2026-02-20', 'long')];
    const r = c.run("expiryLadder(_p, '2026-01-10')");
    assert.deepEqual(Array.from(r, x => [x.expiry, x.cash, x.shares, x.contracts.length]), [['2026-01-16', 0, 200, 1], ['2026-02-20', 100000, 0, 1]]);
  },
  'markup in a restored file cannot reach the page through numeric fields'() {
    const c = app(); c._t = { action: 'Sell to Open', symbol: 'IBM 01/16/2026 90.00 P', date: '2026-01-02', quantity: '1', price: '<img onerror=x>', strike: '<img onerror=x>', amount: '12.5', fees: '<b>' };
    const t = c.run('sanitizeTransaction(_t)');
    assert.deepEqual([t.quantity, t.price, t.strike, t.amount, t.fees], [1, null, null, 12.5, 0]);
  },
  'restored journal entries lose markup but keep their id, notes and numbers'() {
    const c = app(); c._d = { journalEntries: [{ id: "journal_MCDONALD'S <x>", notes: 'if IV < 30 & "calm"', quantity: '<img onerror=x>', price: '2.5', date: '<b>2026-01-02' }], importBatches: [{ id: 'b1', fileName: 'a<b>', total: '<img>', added: 3 }] };
    const d = c.run('sanitizeDB(_d)'), j = d.journalEntries[0], b = d.importBatches[0];
    assert.deepEqual([j.id, j.notes, j.quantity, j.price, j.date], ["journal_MCDONALD'S <x>", 'if IV < 30 & "calm"', null, 2.5, 'b2026-01-02']);
    assert.deepEqual([b.fileName, b.total, b.added], ['ab', null, 3]);
  },
  'period menu: no duplicate ranges, years from the data, quarters and month ends are right'() {
    const c = app();
    for (const today of ['2026-12-28', '2026-01-01', '2024-02-29', '2026-03-31']) {
      const all = Array.from(c.run(`periodOptions(['2024-01-03', '2026-06-18', null], '${today}')`), g => Array.from(g[1], x => Array.from(x))).flat();
      assert.equal(new Set(all.map(x => x[1] + x[2])).size, all.length, today);
      assert(all.every(x => x[1] <= x[2]));
    }
    const o = Object.fromEntries(Array.from(c.run("periodOptions(['2024-01-03', '2026-06-18'], '2026-01-31')")).flatMap(g => Array.from(g[1], x => [x[0], x[1] + ' ' + x[2]])));
    assert.equal(o['2024'], '2024-01-01 2024-12-31'); assert.equal(o['2025'], undefined);
    assert.equal(o['Q1 2026'], '2026-01-01 2026-03-31'); assert.equal(o['Q4 2025'], '2025-10-01 2025-12-31');
    assert.equal(o['Last month'], '2025-12-01 2025-12-31'); assert.equal(o['Last 12 months'], '2025-02-01 2026-01-31');
  },
  'called-away calls are counted; long puts are not assignment exposure'() {
    const c = app();
    c.imp([row('01/05/2026', 'Sell to Open', CALL, 1, 1, 100), row('01/16/2026', 'Assigned', CALL, 1, '', ''), row('01/05/2026', 'Buy to Open', PUT, 1, 1, -100)]);
    const s = c.run('computeStatsByDateRange(null, null)');
    assert.equal(s.assignedCalls.length, 1); assert.equal(s.premiumAtRisk, 0);
  },
  'December loss rebought in January is flagged in the loss year only'() {
    const c = app();
    c.imp([row('10/01/2025', 'Buy', 'IBM', 100, 100, -10000), row('12/20/2025', 'Sell', 'IBM', 100, 90, 9000), row('01/05/2026', 'Buy', 'IBM', 100, 91, -9100)]);
    assert.equal(c.run("detectWashSales('2025-01-01', '2025-12-31').length"), 1);
    assert.equal(c.run("detectWashSales('2026-01-01', '2026-12-31').length"), 0);
  },
  'all dividend types count and the headline equals its breakdown'() {
    const c = app();
    c.imp([row('01/05/2026', 'Buy', 'IBM', 10, 100, -1000), row('02/01/2026', 'Qualified Dividend', 'IBM', '', '', 50), row('02/01/2026', 'Bank Interest', '', '', '', 5), row('02/02/2026', 'Reinvest Shares', 'IBM', .5, 100, -50)]);
    const s = c.run('computeStatsByDateRange(null, null)');
    assert.equal(s.dividendTotal, 50); assert.equal(s.realized, s.optionPnl + s.stockPnl + s.dividendTotal + s.interestTotal);
    assert.equal(c.run('buildPositions().openPositions.reduce((n, p) => n + p.qty, 0)'), 10.5);
  },
  'merge keeps the newest user edit, and a fresh blank entry never wins'() {
    const c = app(), pick = (l, r) => { c._l = l; c._r = r; return c.run("mergeDatabases({ journalEntries: [_l] }, { journalEntries: [_r] }).journalEntries[0].notes"); };
    const e = (notes, updatedAt, createdAt = '2026-01-01T00:00:00Z') => ({ id: 'j', notes, createdAt, updatedAt });
    assert.equal(pick(e('new', '2026-03-01T00:00:00Z'), e('old', '2026-02-01T00:00:00Z')), 'new');
    assert.equal(pick(e('old', '2026-02-01T00:00:00Z'), e('new', '2026-03-01T00:00:00Z')), 'new');
    assert.equal(pick(e('', '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z'), e('mine', '2026-02-01T00:00:00Z')), 'mine');
  },
  'a deletion survives the next snapshot'() {
    const c = app();
    c.imp([row('01/05/2026', 'Buy', 'IBM', 1, 1, -1), row('01/06/2026', 'Buy', 'IBM', 1, 1, -1)]);
    c.run('saveLocalBackup(); db = createEmptyDB(); saveLocalBackup();');
    assert.deepEqual([...c.run('getLocalBackups().map(b => b.n)')], [0, 2]);
  },
  async 'Drive: unreadable remote aborts; delete overwrites after a backup; edits merge'() {
    const c = app();
    c.run(`var uploads = [], backups = [], remote = null;
      storageMeta.driveFileId = 'x'; ensureDriveToken = async () => {};
      downloadDriveData = async () => { if (!remote) throw new Error('offline'); return remote; };
      uploadDriveData = async (id, d) => { uploads.push(d); remote = JSON.parse(JSON.stringify(d)); };
      createDriveBackup = async r => { backups.push(r); };`);
    c.imp([row('01/05/2026', 'Buy', 'IBM', 1, 1, -1), row('01/06/2026', 'Buy', 'IBM', 1, 1, -1)]);
    await c.run("syncToGoogleDrive('auto')");
    assert.equal(c.run('uploads.length'), 0); assert.equal(c.run('unsaved'), true);
    c.run('remote = createEmptyDB()');
    await c.run("syncToGoogleDrive('auto')");
    assert.equal(c.run('remote.transactions.length'), 2); assert.equal(c.run('unsaved'), false);
    c.run('saveDB({ ...db, transactions: db.transactions.slice(1) }, { replace: true })');
    await c.run("syncToGoogleDrive('auto')");
    assert.equal(c.run('remote.transactions.length'), 1); assert.equal(c.run('backups.at(-1).transactions.length'), 2);
  },
  'wash-sale scan stays fast on 10,000 rows'() {
    const c = app(), rows = [];
    for (let i = 0; i < 5000; i++) {
      const d = new Date(Date.UTC(2023, 0, 2 + Math.floor(i / 5))).toISOString().slice(0, 10).split('-'), day = `${d[1]}/${d[2]}/${d[0]}`;
      const s = `T${i % 8} 01/16/2027 ${100 + i}.00 P`;
      rows.push(row(day, 'Sell to Open', s, 1, 1, 100), row(day, 'Buy to Close', s, 1, 2, -200));
    }
    c.imp(rows);
    const t = Date.now(); c.run('detectWashSales()');
    assert.ok(Date.now() - t < 1500, 'took ' + (Date.now() - t) + ' ms');
  },
};
(async () => {
  let failed = 0;
  for (const [name, fn] of Object.entries(tests)) {
    try { await fn(); console.log('ok   ' + name); } catch (e) { failed++; console.log('FAIL ' + name + '\n     ' + e.message); }
  }
  process.exit(failed ? 1 : 0);
})();
