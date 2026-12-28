'use strict';

// ════════════════════════════════════════════════════════
// STORAGE — local file and Google Drive (metadata only in localStorage)
// ════════════════════════════════════════════════════════
const STORAGE_META_KEY = 'tgcapital_storage_meta_v1';
const FS_SUPPORTED = ('showOpenFilePicker' in window);
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
const DRIVE_DATA_FILE_NAME = 'tgcapital-data.json';
const LOCAL_CONFIG_FILE_NAME = 'tgcapital-config.json';

let fileHandle = null;        // FileSystemFileHandle — session only
let saveTimer = null;         // debounce handle
let unsaved = false;

let storageMeta = loadStorageMeta();
let appConfig = null;
let gapiClientReady = false;
let driveAccessToken = null;
let driveTokenAt = 0;         // when the token was issued; Google expires it after an hour
let driveLoaded = false;      // this session has seen what is on Drive
let driveReplace = false;     // next Drive save must overwrite, not merge (user deleted or restored data)

function createEmptyDB() {
  return { transactions: [], importBatches: [], journalEntries: [], version: 4 };
}

function coerceJSONToDB(parsed, sourceName) {
  const container = parsed?.db || parsed?.data || parsed?.payload || parsed?.appData || parsed;

  if (container && Array.isArray(container.transactions)) {
    return sanitizeDB(container);
  }

  const temp = createEmptyDB();
  const batchId = 'batch_open_' + Date.now();

  const toSchwabLikeRow = (row) => {
    if (!row || typeof row !== 'object') return null;

    const date = row['Date'] ?? row.date ?? row.tradeDate ?? row.transactionDate ?? '';
    const action = row['Action'] ?? row.action ?? row.type ?? row.activity ?? '';
    const symbol = row['Symbol'] ?? row.symbol ?? row.ticker ?? row.underlying ?? '';
    const description = row['Description'] ?? row.description ?? row.desc ?? '';
    const quantity = row['Quantity'] ?? row.quantity ?? row.qty ?? '';
    const price = row['Price'] ?? row.price ?? '';
    const fees = row['Fees & Comm'] ?? row.fees ?? row.commission ?? row.fee ?? '';
    const amount = row['Amount'] ?? row.amount ?? row.netAmount ?? '';
    const acctgRuleCd = row['AcctgRuleCd'] ?? row.acctgRuleCd ?? '';

    if (!action && !symbol) return null;
    return {
      Date: String(date || ''),
      Action: String(action || ''),
      Symbol: String(symbol || ''),
      Description: String(description || ''),
      Quantity: quantity,
      Price: price,
      'Fees & Comm': fees,
      Amount: amount,
      AcctgRuleCd: acctgRuleCd,
    };
  };

  const rawRows = Array.isArray(container?.BrokerageTransactions)
    ? container.BrokerageTransactions
    : Array.isArray(container?.transactions)
      ? container.transactions
      : Array.isArray(container?.rows)
        ? container.rows
        : Array.isArray(container?.items)
          ? container.items
          : Array.isArray(parsed)
            ? parsed
            : null;

  if (rawRows) {
    const imported = [];
    for (const raw of rawRows) {
      const normalized = toSchwabLikeRow(raw);
      if (!normalized) continue;
      const t = normalizeRow(normalized, batchId);
      if (!t.symbol && !t.action) continue;
      imported.push(t);
    }
    temp.transactions = dedupeTransactions(numberRepeats(imported));
    temp.importBatches.push({
      id: batchId,
      fileName: sourceName,
      importedAt: new Date().toISOString(),
      total: rawRows.length,
      added: temp.transactions.length,
      dupes: Math.max(0, rawRows.length - temp.transactions.length),
    });
    return sanitizeDB(temp);
  }

  // Legacy Money Bags export compatibility.
  if (container && Array.isArray(container.optionTrades)) {
    const txns = [];
    for (const trade of container.optionTrades) {
      if (trade?.stoDate && trade?.fullSymbol) {
        const sym = sanitizeSymbol(trade.fullSymbol, 'Sell to Open');
        const opt = parseOptionSymbol(sym);
        txns.push(sanitizeTransaction({
          rawDate: trade.stoDate,
          date: parseDate(trade.stoDate),
          action: 'Sell to Open',
          symbol: sym,
          description: 'Legacy option open',
          quantity: 1,
          price: trade.stoPrice ?? null,
          fees: trade.stoFees || 0,
          amount: trade.stoAmt ?? null,
          instrument: classifyInstrument(sym, 'Sell to Open'),
          optionType: opt ? opt.optionType : null,
          underlying: opt ? opt.underlying : null,
          strike: opt ? opt.strike : null,
          expiry: opt ? opt.expiry : null,
          direction: 'short',
          batchId,
        }));
      }

      if (trade?.btcDate && trade?.fullSymbol) {
        const sym = sanitizeSymbol(trade.fullSymbol, 'Buy to Close');
        const opt = parseOptionSymbol(sym);
        txns.push(sanitizeTransaction({
          rawDate: trade.btcDate,
          date: parseDate(trade.btcDate),
          action: 'Buy to Close',
          symbol: sym,
          description: 'Legacy option close',
          quantity: 1,
          price: trade.btcPrice ?? null,
          fees: trade.btcFees || 0,
          amount: trade.btcAmt ?? null,
          instrument: classifyInstrument(sym, 'Buy to Close'),
          optionType: opt ? opt.optionType : null,
          underlying: opt ? opt.underlying : null,
          strike: opt ? opt.strike : null,
          expiry: opt ? opt.expiry : null,
          direction: 'short',
          batchId,
        }));
      }
    }

    if (Array.isArray(container.dividends)) {
      for (const div of container.dividends) {
        const sym = sanitizeSymbol(div?.symbol, 'Cash Dividend');
        if (!sym || !div?.date) continue;
        txns.push(sanitizeTransaction({
          rawDate: div.date,
          date: parseDate(div.date),
          action: 'Cash Dividend',
          symbol: sym,
          description: 'Legacy ETF dividend',
          quantity: null,
          price: null,
          fees: 0,
          amount: Number(div.amount || 0),
          instrument: classifyInstrument(sym, 'Cash Dividend'),
          optionType: null,
          underlying: sym,
          strike: null,
          expiry: null,
          direction: null,
          batchId,
        }));
      }
    }

    temp.transactions = dedupeTransactions(txns);
    temp.importBatches.push({
      id: batchId,
      fileName: sourceName + ' (legacy)',
      importedAt: new Date().toISOString(),
      total: txns.length,
      added: temp.transactions.length,
      dupes: Math.max(0, txns.length - temp.transactions.length),
    });
    return sanitizeDB(temp);
  }

  return null;
}

function loadStorageMeta() {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_META_KEY) || '{}');
    return {
      preferredBackend: parsed.preferredBackend || null,
      driveFileId: parsed.driveFileId || null,
      driveFileName: parsed.driveFileName || null,
      localFileName: parsed.localFileName || null,
      autoDriveConnect: parsed.autoDriveConnect !== false,
      localDiskMode: parsed.localDiskMode === true,
      lastBackupAt: parsed.lastBackupAt || null,
    };
  } catch {
    return { preferredBackend: null, driveFileId: null, driveFileName: null, localFileName: null, autoDriveConnect: true, localDiskMode: false };
  }
}

function saveStorageMeta() {
  try { localStorage.setItem(STORAGE_META_KEY, JSON.stringify(storageMeta)); } catch {}
  updateBackendBadge();
  updateDriveAutoToggleUI();
  updateLocalDiskModeUI();
}

function updateDriveAutoToggleUI() {
  const btn = document.getElementById('btnDriveAuto');
  if (!btn) return;
  const on = storageMeta.autoDriveConnect !== false;
  btn.textContent = on ? 'Auto Drive: ON' : 'Auto Drive: OFF';
  btn.style.opacity = on ? '1' : '0.75';
}

function updateLocalDiskModeUI() {
  const btn = document.getElementById('btnLocalDiskMode');
  if (!btn) return;
  const on = storageMeta.localDiskMode === true;
  btn.textContent = on ? 'Local Disk Mode: ON' : 'Local Disk Mode: OFF';
  btn.style.opacity = on ? '1' : '0.8';
}

function toggleLocalDiskMode() {
  storageMeta.localDiskMode = !(storageMeta.localDiskMode === true);
  if (storageMeta.localDiskMode) {
    storageMeta.preferredBackend = 'file';
    storageMeta.autoDriveConnect = false;
  }
  saveStorageMeta();
  updateLocalDiskModeUI();
  if (storageMeta.localDiskMode) {
    setFsStatus('Local Disk Mode enabled — Google Drive sync is disabled', 'var(--green)');
  } else {
    setFsStatus('Local Disk Mode disabled — Google Drive is available again', 'var(--accent)');
  }
}

function makeConfigSnapshot() {
  return {
    version: 1,
    savedAt: new Date().toISOString(),
    app: 'TGCapital',
    storageMeta: {
      preferredBackend: storageMeta.preferredBackend || null,
      driveFileId: storageMeta.driveFileId || null,
      driveFileName: storageMeta.driveFileName || null,
      localFileName: storageMeta.localFileName || null,
      autoDriveConnect: storageMeta.autoDriveConnect !== false,
      localDiskMode: storageMeta.localDiskMode === true,
    },
  };
}

function applyConfigSnapshot(cfg) {
  const meta = cfg && typeof cfg === 'object' ? (cfg.storageMeta || cfg) : null;
  if (!meta || typeof meta !== 'object') throw new Error('Invalid config file format');

  storageMeta.preferredBackend = meta.preferredBackend || null;
  storageMeta.driveFileId = meta.driveFileId || null;
  storageMeta.driveFileName = meta.driveFileName || null;
  storageMeta.localFileName = meta.localFileName || null;
  storageMeta.autoDriveConnect = meta.autoDriveConnect !== false;
  storageMeta.localDiskMode = meta.localDiskMode === true;

  if (storageMeta.localDiskMode) {
    storageMeta.preferredBackend = 'file';
    storageMeta.autoDriveConnect = false;
  }

  saveStorageMeta();
  updateLocalDiskModeUI();
}

async function saveLocalConfigFile() {
  if (!FS_SUPPORTED) {
    setFsStatus('Local config save requires Chrome/Edge File System Access API', 'var(--amber)');
    return;
  }
  try {
    const handle = await window.showSaveFilePicker({
      suggestedName: LOCAL_CONFIG_FILE_NAME,
      types: [{ description: 'TGCapital Config', accept: { 'application/json': ['.json'] } }],
    });
    const writable = await handle.createWritable();
    await writable.write(JSON.stringify(makeConfigSnapshot(), null, 2));
    await writable.close();
    setFsStatus('✓ Config saved to disk: ' + (handle.name || LOCAL_CONFIG_FILE_NAME), 'var(--green)');
  } catch (err) {
    if (err.name !== 'AbortError') setFsStatus('! Config save failed: ' + err.message, 'var(--red)');
  }
}

async function openLocalConfigFile() {
  if (!FS_SUPPORTED) {
    setFsStatus('Local config load requires Chrome/Edge File System Access API', 'var(--amber)');
    return;
  }
  try {
    const [handle] = await window.showOpenFilePicker({
      types: [{ description: 'TGCapital Config', accept: { 'application/json': ['.json'] } }],
      multiple: false,
    });
    const file = await handle.getFile();
    const parsed = JSON.parse(await file.text());
    applyConfigSnapshot(parsed);
    setFsStatus('✓ Config loaded from disk: ' + (handle.name || LOCAL_CONFIG_FILE_NAME), 'var(--green)');
  } catch (err) {
    if (err.name !== 'AbortError') setFsStatus('! Config load failed: ' + err.message, 'var(--red)');
  }
}

function toggleAutoDriveConnect() {
  storageMeta.autoDriveConnect = !(storageMeta.autoDriveConnect !== false);
  saveStorageMeta();
  if (storageMeta.autoDriveConnect !== false) {
    setFsStatus('Auto Drive enabled — app will auto-connect and restore on startup', 'var(--green)');
  } else {
    setFsStatus('Auto Drive disabled — app will ask before Drive restore on startup', 'var(--amber)');
  }
}

function loadDB() {
  return createEmptyDB();
}

function queueAutoSave(task, label) {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      await task();
    } catch (err) {
      setFsStatus('! Auto-save failed (' + label + '): ' + err.message, 'var(--red)');
    }
  }, 250);
}

// ── Never lose an edit ──────────────────────────────────
/** Replace the ledger but keep each journal entry's object: lists and open windows hold on to them,
 *  and text written into a discarded copy would be lost. */
function setDB(next) {
  const old = new Map(db.journalEntries.map(e => [e.id, e]));
  next.journalEntries = next.journalEntries.map(e => {
    const o = old.get(e.id);
    if (!o || o === e) return e;
    old.delete(e.id);
    for (const k of Object.keys(o)) if (!(k in e)) delete o[k];
    return Object.assign(o, e);
  });
  db = next;
}

// Until a change has reached the file or Drive, a copy waits in this browser and is picked up on the next visit.
let saveRev = 0, saveChain = Promise.resolve(), draftKeys = ['tab_' + Date.now() + Math.random()];
function draftStore(run) {
  if (typeof indexedDB === 'undefined') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('tgcapital', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('unsaved');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('unsaved', 'readwrite'), out = run(tx.objectStore('unsaved'));
      tx.oncomplete = () => { open.result.close(); resolve(out); };
      tx.onerror = tx.onabort = () => { open.result.close(); reject(tx.error); };
    };
  });
}
function keepDraft() {
  draftStore(s => { s.put(db, draftKeys[0]); }).catch(err => toast('This browser could not keep a safety copy (' + err.message + '). Click Save now.', 'err', 8000));
}
const savedRev = { drive: 0, file: 0 };   // the last change each copy holds
let closeAskedRev = 0;                    // the last change the user chose to keep in one place only
/** Call after a write succeeded. rev is the saveRev that was written: later edits stay marked as unsaved. */
function markSaved(rev, where) {
  savedRev[where] = Math.max(savedRev[where], rev);
  if (rev !== saveRev) return;
  unsaved = false;
  const keys = draftKeys;
  draftStore(s => keys.forEach(k => s.delete(k))).catch(() => {});
  draftKeys = [keys[0]];
}
/** On startup, bring back changes that never reached the file or Drive. */
async function recoverDraft() {
  try {
    const found = await draftStore(s => ({ keys: s.getAllKeys(), values: s.getAll() }));
    if (!found?.keys.result.length) return;
    for (const d of found.values.result) setDB(mergeDatabases(db, d));
    draftKeys.push(...found.keys.result);
    unsaved = true; saveRev++;
    keepDraft();
    refreshAll();
    toast('Recovered changes that were not saved last time. Click Save to keep them.', 'warn', 8000);
  } catch (err) { console.warn('Could not check for unsaved changes:', err.message); }
}
/** Tell the user what a save really did. */
function savedToast(what) {
  const linked = fileHandle || (storageMeta.driveFileId && storageMeta.localDiskMode !== true);
  toast(linked ? what + ' saved.' : what + ' saved in this browser only. Click Save to keep a permanent copy.', linked ? 'ok' : 'warn', linked ? 1800 : 5000);
}
function saveFailed(where, err) {
  setFsStatus('! ' + where + ' save failed: ' + err.message, 'var(--red)');
  toast('Not saved to ' + where + ' yet: ' + err.message + '. Your changes are kept in this browser. Click Save to try again.', 'err', 10000);
}
/** One write at a time, so a slow older save can never land on top of a newer one. */
function inTurn(task) { return (saveChain = saveChain.then(task, task)); }

// ── Write ───────────────────────────────────────────────
/** replace: true when the user removed data. A merge with the Drive copy would bring it straight back. */
function saveDB(data, { replace = false } = {}) {
  setDB(sanitizeDB(data));
  unsaved = true;             // cleared only once a write has actually succeeded
  saveRev++;
  keepDraft();
  if (replace) driveReplace = true;
  const toDrive = storageMeta.driveFileId && storageMeta.localDiskMode !== true;
  if (fileHandle) {
    queueAutoSave(() => Promise.all([writeToDisk(), toDrive && syncToGoogleDrive('auto')]), 'file');
    return;
  }

  if (storageMeta.localDiskMode === true) {
    setFsStatus('! Local Disk Mode is ON. Click 💾 Save to write to local file.', 'var(--amber)');
    return;
  }

  if (storageMeta.driveFileId) {
    queueAutoSave(() => syncToGoogleDrive('auto'), 'drive');
    return;
  }

  if (storageMeta.preferredBackend === 'drive') {
    setFsStatus('! Drive selected but not linked. Click Connect Drive.', 'var(--amber)');
  } else {
    setFsStatus('! Unsaved. Click Save (file) or Connect Drive.', 'var(--amber)');
  }
}

// ── Disk write ───────────────────────────────────────────
function writeToDisk() { return inTurn(_writeToDisk); }
async function _writeToDisk() {
  if (!fileHandle) return;
  try {
    saveLocalBackup();
    const rev = saveRev, text = JSON.stringify(db, null, 2);
    const writable = await fileHandle.createWritable();
    await writable.write(text);
    await writable.close();
    storageMeta.preferredBackend = 'file';
    storageMeta.localFileName = fileHandle.name || storageMeta.localFileName;
    saveStorageMeta();
    markSaved(rev, 'file');
    setFsStatus('✓ Saved — ' + new Date().toLocaleTimeString(), 'var(--green)');
  } catch (err) {
    saveFailed('file', err);
  }
}

// ── Open existing .json data file ───────────────────────
async function openDataFile() {
  if (!FS_SUPPORTED) { alert('File System Access API requires Chrome/Edge 86+. Use the Export button instead.'); return; }
  try {
    const handles = await window.showOpenFilePicker({
      types: [{ description: 'TGCapital Data & CSV', accept: { 'application/json': ['.json'], 'text/csv': ['.csv'] } }],
      multiple: true,
    });
    
    if (handles.length === 0) return;
    
    addLog(``, '');
    addLog(`Opening ${handles.length} file(s)...`, 'info');
    
    let totalAdded = 0, totalDupes = 0, totalRows = 0;
    
    // Process files sequentially
    const processNext = (index) => {
      if (index >= handles.length) {
        addLog(``, '');
        addLog(`All files processed!`, 'ok');
        addLog(`Total: ${totalRows} rows, ${totalAdded} imported, ${totalDupes} dupes skipped`, 'ok');
        addLog(`Database now has: ${db.transactions.length} transactions`, 'info');
        storageMeta.preferredBackend = 'file';
        saveStorageMeta();
        saveDB(db);
        refreshAll();
        return;
      }
      
      const handle = handles[index];
      handle.getFile().then(async file => {
        const text = await file.text();
        const fileName = handle.name;
        
        try {
          // Determine if CSV or JSON
          if (fileName.endsWith('.csv')) {
            const rows = normalizeImportedCsvRows(fileName, parseCSV(text));
            const { added, dupes } = importRecords(rows, fileName, 'batch_' + Date.now() + '_' + index);
            totalAdded += added;
            totalDupes += dupes;
            totalRows += rows.length;
            addLog(`✓ ${fileName}: ${rows.length} rows (${added} new, ${dupes} dupes)`, 'ok');
          } else {
            const parsed = JSON.parse(text);
            const coerced = coerceJSONToDB(parsed, fileName);
            if (!coerced) throw new Error('Invalid format');
            const beforeCount = db.transactions.length;
            setDB(mergeDatabases(db, coerced));
            const added = db.transactions.length - beforeCount, dupes = coerced.transactions.length - added;
            totalAdded += added;
            totalDupes += dupes;

            totalRows += coerced.transactions?.length || 0;
            addLog(`✓ ${fileName}: ${coerced.transactions.length} records (${added} new, ${dupes} dupes)`, 'ok');
          }
        } catch (err) {
          addLog(`✗ ${fileName}: ${err.message}`, 'err');
        }
        
        processNext(index + 1);
      });
    };
    
    processNext(0);
  } catch (err) {
    if (err.name !== 'AbortError') setFsStatus('⚠ ' + err.message, 'var(--red)');
  }
}

// ── Save / Save As ───────────────────────────────────────
async function saveDataFile() {
  if (storageMeta.localDiskMode === true) {
    if (!FS_SUPPORTED) {
      exportJSON();
      return;
    }
    try {
      if (!fileHandle) {
        fileHandle = await window.showSaveFilePicker({
          suggestedName: 'tgcapital-data.json',
          types: [{ description: 'TGCapital Data', accept: { 'application/json': ['.json'] } }],
        });
        storageMeta.localFileName = fileHandle.name || null;
      }
      storageMeta.preferredBackend = 'file';
      saveStorageMeta();
      await writeToDisk();
    } catch (err) {
      if (err.name !== 'AbortError') setFsStatus('⚠ ' + err.message, 'var(--red)');
    }
    return;
  }

  if (storageMeta.preferredBackend === 'drive' && storageMeta.driveFileId) {
    await Promise.all([syncToGoogleDrive('manual'), writeToDisk()]);   // each reports its own success or failure
    return;
  }

  if (!FS_SUPPORTED) {
    if (storageMeta.driveFileId) {
      await syncToGoogleDrive('manual');
    } else {
      exportJSON();
    }
    return;
  }

  try {
    if (!fileHandle) {
      // First save — prompt user to pick location
      fileHandle = await window.showSaveFilePicker({
        suggestedName: 'tgcapital-data.json',
        types: [{ description: 'TGCapital Data', accept: { 'application/json': ['.json'] } }],
      });
      storageMeta.localFileName = fileHandle.name || null;
      storageMeta.preferredBackend = 'file';
      saveStorageMeta();
    }
    await Promise.all([writeToDisk(), storageMeta.driveFileId && syncToGoogleDrive('manual')]);
  } catch (err) {
    if (err.name !== 'AbortError') setFsStatus('⚠ ' + err.message, 'var(--red)');
  }
}

// ── Export fallback (non-Chrome) ─────────────────────────
function exportJSON() {
  const blob = new Blob([JSON.stringify(db, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'tgcapital-data.json';
  a.click();
  URL.revokeObjectURL(a.href);
}

function setFsStatus(msg, color) {
  const el = document.getElementById('fsStatus');
  if (el) { el.textContent = msg; el.style.color = color || 'var(--text2)'; }
  updateBackendBadge();
}

function updateBackendBadge() {
  const el = document.getElementById('backendBadge');
  if (!el) return;

  let label = 'Backend: none';
  let fg = 'var(--text2)';
  let bg = 'var(--bg3)';
  let border = 'var(--border)';

  if (fileHandle) {
    label = 'Backend: file active';
    fg = 'var(--green)';
    bg = 'var(--green-dim)';
    border = 'var(--green)';
  } else if (storageMeta.localDiskMode === true) {
    label = 'Backend: local disk mode';
    fg = 'var(--green)';
    bg = 'var(--green-dim)';
    border = 'var(--green)';
  } else if (storageMeta.driveFileId) {
    label = driveAccessToken ? 'Backend: drive active' : 'Backend: drive linked';
    fg = 'var(--accent)';
    bg = 'var(--accent-dim)';
    border = 'var(--accent)';
  } else if (storageMeta.preferredBackend === 'file' && storageMeta.localFileName) {
    label = 'Backend: file last used';
    fg = 'var(--text1)';
  } else if (storageMeta.preferredBackend === 'drive') {
    label = 'Backend: drive selected';
    fg = 'var(--amber)';
    bg = 'var(--amber-dim)';
    border = '#7a5a20';
  }

  el.textContent = label;
  el.style.color = fg;
  el.style.background = bg;
  el.style.borderColor = border;

  // Mirror to the Import tab status row (strips the "Backend: " prefix for cleaner look)
  const el2 = document.getElementById('backendBadge2');
  if (el2) {
    el2.textContent = label.replace('Backend: ', '') || '—';
    el2.style.color = fg;
  }
}

async function ensureGoogleDriveReady() {
  if (gapiClientReady) return;

  if (window.location.protocol === 'file:') {
    throw new Error('Google Drive sync requires http://localhost or https:// (file:// is not supported by Google OAuth).');
  }

  if (!appConfig) {
    const res = await fetch('config.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error('Missing config.json with client_id');
    appConfig = await res.json();
  }
  if (!appConfig.client_id) throw new Error('config.json is missing client_id');

  // Drive file operations use the REST API directly via driveFetch(), so we
  // do not need the gapi discovery-docs client. Mark ready after config load.
  gapiClientReady = true;
}

function mapDriveAuthError(code) {
  if (!code) return 'Unknown authentication error';
  if (code === 'popup_closed_by_user') return 'Sign-in popup was closed before completion';
  if (code === 'popup_failed_to_open') return 'Browser blocked the sign-in popup — allow popups for this site';
  if (code === 'access_denied') return 'Google account access was denied';
  if (code === 'redirect_uri_mismatch') return 'Add auth-redirect.html to Authorized Redirect URIs in Google Cloud Console';
  return String(code);
}

async function requestDriveToken(prompt) {
  // Open the popup IMMEDIATELY — before any await — so the browser sees it
  // as a direct result of the user gesture and does not block it.
  const popup = window.open('about:blank', 'driveAuth', 'width=520,height=640,left=200,top=80');
  if (!popup) {
    throw new Error('Browser blocked the sign-in popup — allow popups for this site and try again');
  }

  try {
    await ensureGoogleDriveReady();

    const redirectUri = window.location.href.replace(/[^/]*$/, '') + 'auth-redirect.html';
    const params = new URLSearchParams({
      client_id: appConfig.client_id,
      redirect_uri: redirectUri,
      response_type: 'token',
      scope: DRIVE_SCOPE,
      include_granted_scopes: 'true',
    });
    if (prompt) params.set('prompt', prompt);
    popup.location.href = 'https://accounts.google.com/o/oauth2/v2/auth?' + params.toString();
  } catch (err) {
    try { popup.close(); } catch {}
    throw err;
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      window.removeEventListener('message', onMessage);
      try { popup.close(); } catch {}
      reject(new Error('Drive sign-in timed out — did you complete the Google sign-in in the popup?'));
    }, 120000);
    function onMessage(evt) {
      if (evt.origin !== window.location.origin) return;
      if (!evt.data || evt.data.type !== 'TGC_OAUTH') return;
      clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      try { popup.close(); } catch {}
      if (evt.data.error) {
        reject(new Error(mapDriveAuthError(evt.data.error)));
        return;
      }
      if (!evt.data.token) {
        reject(new Error('No access token received from Google'));
        return;
      }
      driveAccessToken = evt.data.token;
      driveTokenAt = Date.now();
      resolve(driveAccessToken);
    }
    window.addEventListener('message', onMessage);
  });
}

/** Reuse the current token: a new one needs a popup, which browsers block outside a click (so on every autosave). */
async function ensureDriveToken() {
  if (!driveAccessToken || Date.now() - driveTokenAt > 50 * 60000) await requestDriveToken('');
}

async function driveFetch(url, options = {}) {
  if (!driveAccessToken) throw new Error('Google Drive is not authenticated');
  const headers = Object.assign({}, options.headers || {}, { Authorization: 'Bearer ' + driveAccessToken });
  const res = await fetch(url, Object.assign({}, options, { headers }));
  if (!res.ok) {
    if (res.status === 401) driveAccessToken = null;
    let detail = '';
    try { detail = await res.text(); } catch {}
    throw new Error('Drive API error ' + res.status + (detail ? ' ' + detail : ''));
  }
  return res;
}

async function findDriveDataFile() {
  const q = `name='${DRIVE_DATA_FILE_NAME}' and trashed=false`;
  const params = new URLSearchParams({ spaces: 'appDataFolder', pageSize: '10', fields: 'files(id,name,modifiedTime)', q });
  const resp = await driveFetch('https://www.googleapis.com/drive/v3/files?' + params.toString());
  const data = await resp.json();
  const files = data.files || [];
  return files[0] || null;
}

async function createDriveDataFile(contentObj) {
  const boundary = 'tgcapital_boundary_' + Date.now();
  const body =
    '--' + boundary + '\r\n' +
    'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify({ name: DRIVE_DATA_FILE_NAME, parents: ['appDataFolder'] }) + '\r\n' +
    '--' + boundary + '\r\n' +
    'Content-Type: application/json\r\n\r\n' +
    JSON.stringify(contentObj, null, 2) + '\r\n' +
    '--' + boundary + '--';

  const res = await driveFetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name', {
    method: 'POST',
    headers: { 'Content-Type': 'multipart/related; boundary=' + boundary },
    body,
  });
  return res.json();
}

async function uploadDriveData(fileId, contentObj) {
  const boundary = 'tgcapital_boundary_' + Date.now();
  const body =
    '--' + boundary + '\r\n' +
    'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify({ name: DRIVE_DATA_FILE_NAME }) + '\r\n' +
    '--' + boundary + '\r\n' +
    'Content-Type: application/json\r\n\r\n' +
    JSON.stringify(contentObj, null, 2) + '\r\n' +
    '--' + boundary + '--';

  await driveFetch('https://www.googleapis.com/upload/drive/v3/files/' + encodeURIComponent(fileId) + '?uploadType=multipart&fields=id,name', {
    method: 'PATCH',
    headers: { 'Content-Type': 'multipart/related; boundary=' + boundary },
    body,
  });
}

async function downloadDriveData(fileId) {
  const res = await driveFetch('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(fileId) + '?alt=media');
  return res.json();
}

async function connectGoogleDrive() {
  if (storageMeta.localDiskMode === true) {
    setFsStatus('Local Disk Mode is ON. Disable it to use Google Drive.', 'var(--amber)');
    return;
  }
  try {
    await requestDriveToken('consent');
    let file = await findDriveDataFile();
    if (!file) file = await createDriveDataFile(sanitizeDB(db));

    storageMeta.preferredBackend = 'drive';
    storageMeta.driveFileId = file.id;
    storageMeta.driveFileName = file.name;
    saveStorageMeta();

    const remote = await downloadDriveData(file.id);
    setDB(mergeDatabases(db, remote));
    const rev = saveRev;
    await uploadDriveData(file.id, db);
    markSaved(rev, 'drive');
    driveLoaded = true;
    setFsStatus('✓ Drive linked: ' + (file.name || DRIVE_DATA_FILE_NAME), 'var(--green)');
    refreshAll();
    addLog('Google Drive linked and synced (' + db.transactions.length + ' records)', 'ok');
    return true;
  } catch (err) {
    setFsStatus('! Drive link failed: ' + err.message, 'var(--red)');
  }
}

function syncToGoogleDrive(mode) { return inTurn(() => _syncToGoogleDrive(mode)); }
async function _syncToGoogleDrive(mode) {
  const replacing = driveReplace;
  if (storageMeta.localDiskMode === true) {
    if (mode !== 'auto') setFsStatus('Local Disk Mode is ON. Drive save is disabled.', 'var(--amber)');
    return;
  }
  try {
    if (!storageMeta.driveFileId) {
      await connectGoogleDrive();
      return;
    }
    driveReplace = false;
    await ensureDriveToken();
    saveLocalBackup();
    // If the Drive copy can't be read, stop: overwriting it blind could erase data that never reached this session.
    const remote = await downloadDriveData(storageMeta.driveFileId);
    await createDriveBackup(remote, replacing);
    const overwrite = replacing && driveLoaded;
    const before = db.transactions.length;
    if (!overwrite) setDB(mergeDatabases(db, remote));
    const rev = saveRev;
    await uploadDriveData(storageMeta.driveFileId, sanitizeDB(db));
    markSaved(rev, 'drive');
    driveLoaded = true;
    if (db.transactions.length !== before) refreshAll();
    if (replacing && !overwrite) setFsStatus('! Saved, but merged with Drive data this session had not loaded yet. Check your deletion and repeat it if needed.', 'var(--amber)');
    else setFsStatus('✓ Saved to Drive — ' + new Date().toLocaleTimeString(), 'var(--green)');
  } catch (err) {
    driveReplace = driveReplace || replacing;
    saveFailed('Drive', err);
  }
}

async function syncFromGoogleDrive() {
  if (storageMeta.localDiskMode === true) {
    setFsStatus('Local Disk Mode is ON. Drive restore is disabled.', 'var(--amber)');
    return;
  }
  try {
    await ensureDriveToken();
    if (!storageMeta.driveFileId) {
      const file = await findDriveDataFile();
      if (!file) {
        setFsStatus('No Drive data file found yet. Connect Drive first.', 'var(--amber)');
        return;
      }
      storageMeta.driveFileId = file.id;
      storageMeta.driveFileName = file.name;
      storageMeta.preferredBackend = 'drive';
      saveStorageMeta();
    }

    const remote = await downloadDriveData(storageMeta.driveFileId);
    setDB(mergeDatabases(db, remote));
    driveLoaded = true;
    setFsStatus('✓ Synced from Drive — ' + new Date().toLocaleTimeString(), 'var(--green)');
    if (unsaved) saveDB(db);   // changes made or recovered before Drive was reachable
    refreshAll();
    return true;
  } catch (err) {
    setFsStatus('! Drive sync failed: ' + err.message, 'var(--red)');
  }
}

let driveBootPromptShown = false;

async function maybeAutoConnectDriveOnLoad() {
  if (driveBootPromptShown) return;
  if (storageMeta.localDiskMode === true) return;
  if (!(storageMeta.preferredBackend === 'drive' || storageMeta.driveFileId)) return;
  driveBootPromptShown = true;

  if (storageMeta.autoDriveConnect !== false) {
    if (storageMeta.driveFileId) {
      if (await syncFromGoogleDrive()) setFsStatus('✓ Drive connected and restored — auto-save to Drive is active', 'var(--green)');
      return;
    }
    if (await connectGoogleDrive()) setFsStatus('✓ Drive connected — auto-save to Drive is active', 'var(--green)');
    return;
  }

  const shouldConnect = window.confirm(
    'Connect to Google Drive now and restore your latest dashboard data?\n\n'
    + 'Choose OK to sign in and auto-load your data.\n'
    + 'Choose Cancel to stay local for now.'
  );
  if (!shouldConnect) {
    setFsStatus('Drive linked — click ☁ Connect Drive or ☁↓ Restore from Drive when ready.', 'var(--amber)');
    return;
  }

  if (storageMeta.driveFileId) {
    if (await syncFromGoogleDrive()) setFsStatus('✓ Drive connected and restored — auto-save to Drive is active', 'var(--green)');
    return;
  }

  if (await connectGoogleDrive()) setFsStatus('✓ Drive connected — auto-save to Drive is active', 'var(--green)');
}

// ── Warn on unsaved close ────────────────────────────────
/** Copies that don't hold the latest change yet. */
function missingCopies() {
  if (closeAskedRev === saveRev) return [];
  return ['drive', 'file'].filter(k => savedRev[k] < saveRev && !(k === 'drive' && storageMeta.localDiskMode === true));
}
// Browsers only allow their own "Leave site?" box here. The timer runs if the user decides to stay.
window.addEventListener('beforeunload', e => {
  if (!missingCopies().length) return;
  e.preventDefault(); e.returnValue = '';
  setTimeout(openCloseSave, 0);
});

function openCloseSave() {
  renderCloseSave();
  if (document.getElementById('closeSaveModal').hidden) openModal('closeSaveModal');
}
function renderCloseSave(done) {
  const missing = missingCopies(), line = (k, label) => `<div><dt>${label}</dt><dd>${savedRev[k] >= saveRev ? 'Up to date' : 'Missing your latest changes'}</dd></div>`;
  document.getElementById('closeSaveBody').innerHTML = `<p>${!missing.length ? 'You can close this tab now.' : done ? 'One copy is still missing. ' + esc(document.getElementById('fsStatus').textContent) : 'Keep your latest changes in two places before you close.'}</p>
    <dl class="jr-facts">${storageMeta.localDiskMode === true ? '' : line('drive', 'Google Drive')}${line('file', 'This computer')}</dl>`
    + (fileHandle ? '' : '<p class="jr-sub">The copy on this computer is a dated backup in your Downloads folder.</p>');
  for (const id of ['closeSaveBoth', 'closeSaveFile']) document.getElementById(id).hidden = !missing.length;
}
async function closeSave(both) {
  const box = document.querySelectorAll('#closeSaveModal button'), rev = saveRev;
  box.forEach(b => { b.disabled = true; });
  try {
    // Drive starts first: its sign-in window has to open directly from the click.
    const drive = both && savedRev.drive < rev && storageMeta.localDiskMode !== true ? syncToGoogleDrive('manual') : null;
    if (savedRev.file < rev) { if (fileHandle) await writeToDisk(); else downloadBackup(); }
    await drive;
    if (!both && savedRev.file >= rev) closeAskedRev = rev;
  } finally {
    box.forEach(b => { b.disabled = false; });
    renderCloseSave(true);
  }
}

// ════════════════════════════════════════════════════════
// BACKUP — Drive snapshots + localStorage
// ════════════════════════════════════════════════════════
const DRIVE_BACKUP_PREFIX = 'tgcapital-backup-';
const BACKUP_RETENTION_DAYS = 15;
const LOCAL_BACKUP_KEY = 'tgcapital_backups_v1';

function sameDay(aIso, bIso) { return aIso.slice(0, 10) === bIso.slice(0, 10); }

function saveLocalBackup() {
  try {
    const nowIso = new Date().toISOString();
    let backups = [];
    try { backups = JSON.parse(localStorage.getItem(LOCAL_BACKUP_KEY) || '[]'); } catch {}
    // One backup per calendar day, kept for BACKUP_RETENTION_DAYS — a same-day save replaces
    // today's backup instead of adding another, so the retention window covers real days,
    // not just the last few saves (the bug that let today's autosaves wipe older history).
    const entry = { ts: nowIso, n: db.transactions?.length || 0, d: JSON.stringify(sanitizeDB(db)) };
    // Keep today's earlier backup if it held more: that is the copy to go back to after a deletion.
    if (backups[0] && sameDay(backups[0].ts, nowIso) && backups[0].n <= entry.n) backups.shift();
    backups.unshift(entry);
    const cutoff = Date.now() - BACKUP_RETENTION_DAYS * 86400000;
    backups = backups.filter(b => new Date(b.ts).getTime() >= cutoff);
    // Browser storage is small (about 5 MB): drop the oldest snapshots until the rest fit.
    for (;;) {
      try { localStorage.setItem(LOCAL_BACKUP_KEY, JSON.stringify(backups)); break; }
      catch (err) { if (backups.length <= 1) throw err; backups.pop(); }
    }
  } catch (err) {
    console.warn('Local backup failed:', err.message);
  }
}

function getLocalBackups() {
  try { return JSON.parse(localStorage.getItem(LOCAL_BACKUP_KEY) || '[]'); } catch { return []; }
}

/** Snapshot what is on Drive now, before it is overwritten. Daily; always (and it must succeed) when `force`. */
async function createDriveBackup(remote, force) {
  if (!storageMeta.driveFileId) return;
  try {
    const nowIso = new Date().toISOString();
    // One backup per calendar day: skip if today's already exists, so repeated same-day
    // autosaves don't crowd out the retention window with duplicates of the same day.
    const existing = await listDriveBackups();
    if (!force && existing.some(f => sameDay(f.modifiedTime, nowIso))) { pruneOldDriveBackups(); return; }
    const ts = nowIso.replace(/[:.]/g, '-');
    const name = DRIVE_BACKUP_PREFIX + ts + '.json';
    const boundary = 'tgcap_bkp_' + Date.now();
    const body =
      '--' + boundary + '\r\n' +
      'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
      JSON.stringify({ name, parents: ['appDataFolder'] }) + '\r\n' +
      '--' + boundary + '\r\n' +
      'Content-Type: application/json\r\n\r\n' +
      JSON.stringify(remote) + '\r\n' +
      '--' + boundary + '--';
    await driveFetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name', {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary="${boundary}"` },
      body,
    });
    pruneOldDriveBackups();
  } catch (err) {
    if (force) throw new Error('could not back up the Drive copy first (' + err.message + ')');
    console.warn('Drive backup failed:', err.message);
  }
}

async function listDriveBackups() {
  const params = new URLSearchParams({
    spaces: 'appDataFolder',
    pageSize: '100',
    fields: 'files(id,name,modifiedTime)',
    q: `name contains '${DRIVE_BACKUP_PREFIX}' and trashed=false`,
    orderBy: 'modifiedTime desc',
  });
  const resp = await driveFetch('https://www.googleapis.com/drive/v3/files?' + params.toString());
  const data = await resp.json();
  return data.files || [];
}

async function pruneOldDriveBackups() {
  try {
    const backups = await listDriveBackups();
    const cutoff = Date.now() - BACKUP_RETENTION_DAYS * 86400000;
    const toDelete = backups.filter(f => new Date(f.modifiedTime).getTime() < cutoff);
    for (const f of toDelete) {
      try {
        await driveFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(f.id)}`, { method: 'DELETE' });
      } catch {}
    }
  } catch {}
}

async function showDriveHistory() {
  const modal = document.getElementById('backupModal');
  const body  = document.getElementById('backupModalBody');
  modal.style.display = 'flex';
  body.innerHTML = '<div style="color:var(--text2);padding:24px 0;text-align:center;">Loading…</div>';

  let driveRows = '';
  const localBackups = getLocalBackups();

  // Drive backups
  if (storageMeta.driveFileId && driveAccessToken) {
    try {
      const files = await listDriveBackups();
      if (files.length) {
        driveRows = files.map((f, i) => {
          const dt = new Date(f.modifiedTime).toLocaleString();
          // Parse txn count from name if embedded, else show date
          return `<tr>
            <td style="padding:6px 8px;font-family:var(--mono);font-size:11px;">${dt}</td>
            <td style="padding:6px 8px;color:var(--text2);font-size:11px;">Drive snapshot</td>
            <td style="padding:6px 8px;text-align:right;">
              <button class="btn btn-sm" onclick="restoreDriveBackup(${jsq(f.id)})" style="background:var(--accent);color:#fff;border:none;font-size:11px;">Restore</button>
            </td>
          </tr>`;
        }).join('');
      } else {
        driveRows = `<tr><td colspan="3" style="padding:12px;color:var(--text2);font-size:11px;">No Drive snapshots found yet.</td></tr>`;
      }
    } catch (err) {
      driveRows = `<tr><td colspan="3" style="padding:12px;color:var(--red);font-size:11px;">Could not load Drive backups: ${err.message}</td></tr>`;
    }
  } else {
    driveRows = `<tr><td colspan="3" style="padding:12px;color:var(--text2);font-size:11px;">Connect Drive to see cloud snapshots.</td></tr>`;
  }

  const localRows = localBackups.length
    ? localBackups.map((b, i) => {
        const dt = new Date(b.ts).toLocaleString();
        return `<tr>
          <td style="padding:6px 8px;font-family:var(--mono);font-size:11px;">${dt}</td>
          <td style="padding:6px 8px;color:var(--text2);font-size:11px;">Local — ${b.n} transactions</td>
          <td style="padding:6px 8px;text-align:right;">
            <button class="btn btn-sm" onclick="restoreLocalBackup(${i})" style="background:var(--bg3);color:var(--text1);border:1px solid var(--border);font-size:11px;">Restore</button>
          </td>
        </tr>`;
      }).join('')
    : `<tr><td colspan="3" style="padding:12px;color:var(--text2);font-size:11px;">No local snapshots yet — they appear after your first save.</td></tr>`;

  body.innerHTML = `
    <div style="margin-bottom:16px;">
      <div style="font-size:11px;font-weight:700;color:var(--text2);margin-bottom:6px;font-family:var(--mono);">Drive Snapshots (one per day, last ${BACKUP_RETENTION_DAYS} days)</div>
      <table style="width:100%;border-collapse:collapse;">${driveRows}</table>
    </div>
    <div>
      <div style="font-size:11px;font-weight:700;color:var(--text2);margin-bottom:6px;font-family:var(--mono);">Local Snapshots (one per day, last ${BACKUP_RETENTION_DAYS} days)</div>
      <table style="width:100%;border-collapse:collapse;">${localRows}</table>
    </div>`;
}

function closeBackupModal() {
  document.getElementById('backupModal').style.display = 'none';
}

async function restoreDriveBackup(fileId) {
  if (!confirm('Restore this Drive snapshot? Your current data will be replaced.')) return;
  try {
    const res  = await driveFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`);
    const data = await res.json();
    saveLocalBackup();
    setDB(sanitizeDB(data));
    saveDB(db, { replace: true });
    refreshAll();
    closeBackupModal();
    setFsStatus('✓ Snapshot restored — ' + new Date().toLocaleTimeString(), 'var(--green)');
  } catch (err) {
    alert('Restore failed: ' + err.message);
  }
}

function restoreLocalBackup(index) {
  const backups = getLocalBackups();
  const entry = backups[index];
  if (!entry) return;
  if (!confirm(`Restore local snapshot from ${new Date(entry.ts).toLocaleString()} (${entry.n} transactions)?`)) return;
  try {
    const restored = sanitizeDB(JSON.parse(entry.d));
    saveLocalBackup();
    db = restored;
    saveDB(db, { replace: true });
    refreshAll();
    closeBackupModal();
    setFsStatus('✓ Local snapshot restored — ' + new Date().toLocaleTimeString(), 'var(--green)');
  } catch (err) {
    alert('Restore failed: ' + err.message);
  }
}
