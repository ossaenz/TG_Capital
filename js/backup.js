'use strict';

// ════════════════════════════════════════════════════════
// BACKUP & RESTORE
//  • downloadBackup()  — versioned JSON envelope (still readable by "Open File")
//  • handleBackupFile() / handleBackupObject() — validate → preview → merge or replace
//  • downloadLedgerCSV() — flat CSV of every transaction (for spreadsheets / other tools)
// Storage backends (local file / Google Drive) are untouched; this is an
// additional, backend-independent safety net.
// ════════════════════════════════════════════════════════

const BACKUP_FORMAT = 'tgcapital-backup';
const BACKUP_FORMAT_VERSION = 1;
const BACKUP_MAX_BYTES = 150 * 1024 * 1024;   // screenshots are embedded, so allow big files
let _pendingRestore = null;                    // { db, name, report }

// ── Export ──────────────────────────────────────────────
function backupEnvelope() {
  const clean = sanitizeDB(db);
  return {
    format: BACKUP_FORMAT, formatVersion: BACKUP_FORMAT_VERSION, app: 'TGCapital',
    schema: clean.version, exportedAt: new Date().toISOString(),
    counts: { transactions: clean.transactions.length, journalEntries: clean.journalEntries.length, importBatches: clean.importBatches.length },
    db: clean,
  };
}

function downloadBackup() {
  if (!db.transactions.length && !db.journalEntries.length) { toast('Nothing to back up yet — import data first.', 'warn'); return; }
  const env = backupEnvelope();
  downloadText(`tgcapital-backup-${todayISO()}.json`, JSON.stringify(env), 'application/json');
  storageMeta.lastBackupAt = env.exportedAt; saveStorageMeta();
  renderBackupStatus();
  toast(`Backup downloaded: ${env.counts.transactions.toLocaleString()} transactions, ${env.counts.journalEntries.toLocaleString()} journal entries.`, 'ok');
}
// The existing "Export JSON" button calls exportJSON(); make it produce the versioned backup.
function exportJSON() { downloadBackup(); }

function downloadLedgerCSV() {
  if (!db.transactions.length) { toast('No transactions to export.', 'warn'); return; }
  const rows = [...db.transactions].sort((a, b) => (a.date || '').localeCompare(b.date || ''));
  downloadText(`tgcapital-ledger-${todayISO()}.csv`, toCSV(
    ['Date', 'Action', 'Symbol', 'Description', 'Quantity', 'Price', 'Fees & Comm', 'Amount'],
    rows.map(t => [t.rawDate || t.date, t.action, t.symbol, t.description || '', t.quantity ?? '', t.price ?? '', t.fees || 0, t.amount ?? ''])
  ), 'text/csv');
  toast(`Exported ${rows.length.toLocaleString()} transactions to CSV.`, 'ok');
}

function renderBackupStatus() {
  const el = document.getElementById('backupStatus'); if (!el) return;
  const t = storageMeta.lastBackupAt ? new Date(storageMeta.lastBackupAt) : null;
  if (!t) { el.innerHTML = '<span style="color:var(--amber)">No backup downloaded from this browser yet.</span>'; return; }
  const days = Math.floor((Date.now() - t.getTime()) / 86400000);
  el.innerHTML = `Last backup: <strong>${esc(t.toLocaleString())}</strong> ` + (days >= 30 ? `<span style="color:var(--amber)">(${days} days ago)</span>` : days === 0 ? '(today)' : `(${days} day${days === 1 ? '' : 's'} ago)`);
}

// ── Validate ────────────────────────────────────────────
/** Returns { ok, errors[], warnings[], db } — never throws. */
function validateBackup(parsed) {
  const errors = [], warnings = [];
  if (!parsed || typeof parsed !== 'object') return { ok: false, errors: ['File is not a JSON object.'], warnings, db: null };
  if (parsed.format && parsed.format !== BACKUP_FORMAT) warnings.push(`Unrecognised format "${String(parsed.format).slice(0, 40)}" — trying anyway.`);
  if (parsed.formatVersion && parsed.formatVersion > BACKUP_FORMAT_VERSION) warnings.push('Backup was made by a newer version of the app; some fields may be ignored.');

  let incoming;
  try { incoming = coerceJSONToDB(parsed, 'backup'); } catch (e) { return { ok: false, errors: ['Could not read this file as TGCapital data: ' + e.message], warnings, db: null }; }
  if (!incoming || !Array.isArray(incoming.transactions)) return { ok: false, errors: ['No transactions array found.'], warnings, db: null };

  // Row-level sanity (sanitizeDB already dedupes and strips markup)
  let bad = 0;
  for (const t of incoming.transactions) {
    const dateOk = !t.date || /^\d{4}-\d{2}-\d{2}$/.test(t.date);
    const numsOk = ['quantity', 'price', 'fees', 'amount'].every(k => t[k] == null || t[k] === '' || Number.isFinite(Number(t[k])));
    if (!dateOk || !numsOk || (!t.action && !t.symbol)) bad++;
  }
  if (incoming.transactions.length && bad / incoming.transactions.length > 0.2) errors.push(`${bad} of ${incoming.transactions.length} transactions look malformed (bad dates or numbers).`);
  else if (bad) warnings.push(`${bad} transaction${bad === 1 ? '' : 's'} look odd (bad date/number) but will be kept.`);
  if (!incoming.transactions.length && !incoming.journalEntries.length) errors.push('The backup contains no transactions or journal entries.');

  const badJ = incoming.journalEntries.filter(e => !e || typeof e !== 'object' || !e.id).length;
  if (badJ) { warnings.push(`${badJ} journal entr${badJ === 1 ? 'y has' : 'ies have'} no id and will be dropped.`); incoming.journalEntries = incoming.journalEntries.filter(e => e && e.id); }

  return { ok: errors.length === 0, errors, warnings, db: incoming };
}

/** What would change if this backup were merged into the current data? */
function diffAgainstCurrent(incoming) {
  const curTx = new Set(db.transactions.map(t => t.id));
  const curJ = new Map(db.journalEntries.map(e => [e.id, e]));
  const newTx = incoming.transactions.filter(t => !curTx.has(t.id)).length;
  const newJ = incoming.journalEntries.filter(e => !curJ.has(e.id)).length;
  const newerJ = incoming.journalEntries.filter(e => curJ.has(e.id) && (e.updatedAt || '') > (curJ.get(e.id).updatedAt || '')).length;
  const dates = incoming.transactions.map(t => t.date).filter(Boolean).sort();
  return { newTx, dupTx: incoming.transactions.length - newTx, newJ, newerJ, from: dates[0] || '—', to: dates[dates.length - 1] || '—' };
}

// ── Restore flow ────────────────────────────────────────
async function handleBackupFile(file) {
  if (!file) return;
  if (file.size > BACKUP_MAX_BYTES) { toast('That file is too large to be a TGCapital backup.', 'err'); return; }
  let parsed;
  try { parsed = JSON.parse(await file.text()); }
  catch (e) { toast('Not valid JSON: ' + e.message, 'err', 6000); return; }
  handleBackupObject(parsed, file.name);
}

function handleBackupObject(parsed, name) {
  const report = validateBackup(parsed);
  if (!report.ok) { showRestoreModal(null, name, report); return; }
  _pendingRestore = { db: report.db, name, report };
  showRestoreModal(report.db, name, report);
}

function showRestoreModal(incoming, name, report) {
  const body = document.getElementById('restoreBody'), go = document.getElementById('restoreGo');
  const problems = [...report.errors.map(m => `<li style="color:var(--red)">${esc(m)}</li>`), ...report.warnings.map(m => `<li style="color:var(--amber)">${esc(m)}</li>`)].join('');
  if (!incoming) {
    body.innerHTML = `<p><strong>${esc(name)}</strong> can’t be restored.</p><ul style="margin:8px 0 0 18px;line-height:1.6">${problems}</ul><p class="an-note">Nothing was changed.</p>`;
    go.hidden = true; document.getElementById('restoreModes').hidden = true;
  } else {
    const d = diffAgainstCurrent(incoming);
    body.innerHTML = `<p style="margin-bottom:10px"><strong>${esc(name)}</strong> · transactions dated ${esc(d.from)} → ${esc(d.to)}</p>
      <table class="diff-table"><thead><tr><th></th><th>In backup</th><th>Currently loaded</th><th>New to this device</th></tr></thead><tbody>
        <tr><td>Transactions</td><td>${incoming.transactions.length.toLocaleString()}</td><td>${db.transactions.length.toLocaleString()}</td><td>${d.newTx.toLocaleString()}</td></tr>
        <tr><td>Journal entries</td><td>${incoming.journalEntries.length.toLocaleString()}</td><td>${db.journalEntries.length.toLocaleString()}</td><td>${d.newJ.toLocaleString()}${d.newerJ ? ` (+${d.newerJ} newer notes)` : ''}</td></tr>
        <tr><td>Import batches</td><td>${incoming.importBatches.length}</td><td>${db.importBatches.length}</td><td></td></tr></tbody></table>
      ${problems ? `<ul style="margin:10px 0 0 18px;line-height:1.6">${problems}</ul>` : ''}`;
    go.hidden = false; document.getElementById('restoreModes').hidden = false;
    document.getElementById('restoreModeMerge').checked = true; onRestoreModeChange();
  }
  openModal('restoreModal');
}

function onRestoreModeChange() {
  const replace = document.getElementById('restoreModeReplace').checked;
  document.getElementById('restoreReplaceWarn').hidden = !replace;
  const go = document.getElementById('restoreGo');
  go.textContent = replace ? 'Replace my data' : 'Merge into my data';
  go.className = 'btn ' + (replace ? 'btn-danger' : 'btn-primary');
}

function confirmRestore() {
  if (!_pendingRestore) return;
  const replace = document.getElementById('restoreModeReplace').checked;
  const incoming = _pendingRestore.db;
  const before = { tx: db.transactions.length, j: db.journalEntries.length };

  // Safety net 1: in-browser snapshot (restorable from Backup History). Safety net 2 (Replace only): a real file.
  try { saveLocalBackup(); } catch (e) { /* best effort */ }
  if (replace && document.getElementById('restoreSafetyFile').checked && before.tx) downloadBackup();

  try {
    if (replace) {
      db = sanitizeDB(incoming);
    } else {
      const merged = mergeDatabases(db, incoming);
      // mergeDatabases lets the incoming side win journal conflicts; keep whichever note is NEWER instead.
      const best = new Map();
      for (const e of [...db.journalEntries, ...incoming.journalEntries]) {
        const prev = best.get(e.id);
        if (!prev || (e.updatedAt || '') >= (prev.updatedAt || '')) best.set(e.id, e);
      }
      merged.journalEntries = [...best.values()];
      db = merged;
    }
    saveDB(db);
    refreshAll();
    closeModal('restoreModal');
    _pendingRestore = null;
    toast(replace
      ? `Restored ${db.transactions.length.toLocaleString()} transactions (replaced ${before.tx.toLocaleString()}).`
      : `Merged: ${before.tx.toLocaleString()} → ${db.transactions.length.toLocaleString()} transactions.`, 'ok', 5000);
  } catch (e) {
    toast('Restore failed — your data was not changed: ' + e.message, 'err', 7000);
  }
}

function onBackupFileChosen(ev) { const f = ev.target.files[0]; ev.target.value = ''; handleBackupFile(f); }

document.addEventListener('DOMContentLoaded', renderBackupStatus);
