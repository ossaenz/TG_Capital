'use strict';

// ════════════════════════════════════════════════════════
// UTIL — small shared helpers (loaded before every other app script).
// Everything here is pure or UI-agnostic. No dependencies.
// ════════════════════════════════════════════════════════

/** Escape text for safe use in innerHTML (element text AND quoted attributes). */
function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

/** Debounce: run fn once `ms` after the last call. */
function debounce(fn, ms = 200) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

// ── Dates (always LOCAL calendar dates — never toISOString(), which is UTC
//    and flips to "tomorrow" after ~7 pm US Eastern) ──────────────────────
function localISO(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
function todayISO() { return localISO(new Date()); }

/** Add n days to an ISO date string (no timezone drift). */
function addDaysISO(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  return localISO(new Date(y, m - 1, d + n));
}

// ── Formatting ──────────────────────────────────────────────────────────
/** $1.2k / -$3.4M style for chart axes. */
function fmtCompact(v) {
  const a = Math.abs(v), s = v < 0 ? '-' : '';
  if (a >= 1e6) return s + '$' + (a / 1e6).toFixed(a >= 1e7 ? 0 : 1) + 'M';
  if (a >= 1e3) return s + '$' + (a / 1e3).toFixed(a >= 1e4 ? 0 : 1) + 'k';
  return s + '$' + a.toFixed(0);
}
/** Signed money with explicit +/− so colour is never the only cue. */
function fmtSigned(v) {
  if (v === null || v === undefined || Number.isNaN(v)) return '—';
  const s = Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return (v < 0 ? '−$' : v > 0 ? '+$' : '$') + s;
}
function fmtPct(v, d = 1) { return (v === null || v === undefined || Number.isNaN(v)) ? '—' : (v * 100).toFixed(d) + '%'; }
/** CSS class for a P&L number: 'g' | 'r' | 'n' (matches existing .pos.g/.r). */
function pnlCls(v) { return !v ? 'n' : v > 0 ? 'g' : 'r'; }

// ── CSV / downloads ─────────────────────────────────────────────────────
function csvCell(v) {
  let s = String(v ?? '');
  // Neutralise spreadsheet formula injection (=, +, -, @ at start) for text cells
  if (/^[=+\-@]/.test(s) && Number.isNaN(Number(s))) s = "'" + s;
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function toCSV(headers, rows) {
  return [headers.map(csvCell).join(','), ...rows.map(r => r.map(csvCell).join(','))].join('\r\n');
}
function downloadText(filename, text, mime = 'text/plain') {
  const blob = new Blob([text], { type: mime + ';charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

// ── Toasts (non-blocking feedback; replaces alert()) ────────────────────
function toast(msg, kind = 'info', ms = 3500) {
  let host = document.getElementById('toastHost');
  if (!host) {
    host = document.createElement('div');
    host.id = 'toastHost';
    host.setAttribute('role', 'status');
    host.setAttribute('aria-live', 'polite');
    document.body.appendChild(host);
  }
  const el = document.createElement('div');
  el.className = 'toast toast-' + kind;
  el.textContent = msg;               // textContent: never HTML
  host.appendChild(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 200); }, ms);
}

// ── Modal helper: Esc to close, focus trap, focus restore ───────────────
const _modalStack = [];
function openModal(id) {
  const m = document.getElementById(id);
  if (!m) return;
  _modalStack.push({ id, opener: document.activeElement });
  m.hidden = false;
  m.classList.add('open');
  m.setAttribute('role', 'dialog');
  m.setAttribute('aria-modal', 'true');
  const first = m.querySelector('[autofocus], input, select, textarea, button');
  if (first) setTimeout(() => first.focus(), 0);
}
function closeModal(id) {
  const m = document.getElementById(id);
  if (!m) return;
  m.classList.remove('open');
  m.hidden = true;
  const i = _modalStack.map(x => x.id).lastIndexOf(id);
  if (i >= 0) { const [{ opener }] = _modalStack.splice(i, 1); opener?.focus?.(); }
}
document.addEventListener('keydown', e => {
  const top = _modalStack[_modalStack.length - 1];
  if (!top) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    const cancel = document.querySelector(`#${top.id} [data-cancel]`);   // windows that ask before dropping unsaved text
    if (cancel) cancel.click(); else closeModal(top.id);
    return;
  }
  if (e.key !== 'Tab') return;
  const m = document.getElementById(top.id);
  const f = [...m.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]),select,textarea,[tabindex]:not([tabindex="-1"])')]
    .filter(x => x.offsetParent !== null);
  if (!f.length) return;
  const a = f[0], z = f[f.length - 1];
  if (e.shiftKey && document.activeElement === a) { e.preventDefault(); z.focus(); }
  else if (!e.shiftKey && document.activeElement === z) { e.preventDefault(); a.focus(); }
});

// ── Theme-aware colours for canvas code (reads the live CSS variables) ──
function cssVar(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }
function themeColors() {
  return {
    text0: cssVar('--c-text-0'), text1: cssVar('--c-text-1'), text2: cssVar('--c-text-2'),
    grid: cssVar('--c-grid'), surface: cssVar('--c-surface'), raised: cssVar('--c-raised'),
    border: cssVar('--c-border-hi'),
    green: cssVar('--c-green'), red: cssVar('--c-red'), accent: cssVar('--c-accent'),
    amber: cssVar('--c-amber'), purple: cssVar('--c-purple'), teal: cssVar('--c-teal'),
  };
}

/** Safe string argument for inline handlers: onclick="fn(${jsq(id)})". JS-string-escapes, then HTML-escapes. */
function jsq(v) { return esc(JSON.stringify(String(v ?? ''))); }

/** Allow only inline raster data-URLs (how screenshots are stored) or http(s) URLs in <img src>. */
function safeImgSrc(src) {
  const s = String(src || '');
  return /^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(s) || /^https?:\/\//i.test(s) ? esc(s) : '';
}
