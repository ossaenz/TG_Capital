// One "Period" menu for every From/To date pair, found by id: <x>DateStart/<x>DateEnd or <x>DateFrom/<x>DateTo.
// The two date inputs hold the range that the views read; they are only shown for "Custom dates".

/** Menu groups: [group label, [[text, start, end], ...]]. No two entries mean the same range. */
function periodOptions(dates, today) {
  const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const [y, m, d] = today.split('-').map(Number), day = (yy, mm, dd) => iso(new Date(yy, mm, dd));
  const years = [...new Set([String(y), ...dates.map(x => (x || '').slice(0, 4)).filter(x => /^\d{4}$/.test(x))])].sort().reverse();
  const quarters = [];
  for (let i = y * 4 + Math.floor((m - 1) / 3); quarters.length < 8; i--) {
    const yy = Math.floor(i / 4), q = i % 4;
    quarters.push([`Q${q + 1} ${yy}`, day(yy, q * 3, 1), day(yy, q * 3 + 3, 0)]);
  }
  const seen = new Set();   // e.g. on 31 March "Last 30 days" is the same as "This month"
  return [
    ['Year', years.map(v => [v, `${v}-01-01`, `${v}-12-31`])],
    ['Quarter', quarters],
    ['Recent', [
      ['This month', day(y, m - 1, 1), day(y, m, 0)], ['Last month', day(y, m - 2, 1), day(y, m - 1, 0)],
      ['Last 30 days', day(y, m - 1, d - 30), today], ['Last 90 days', day(y, m - 1, d - 90), today], ['Last 12 months', day(y - 1, m - 1, d + 1), today],
    ]],
  ].map(([label, items]) => [label, items.filter(([, s, e]) => !seen.has(s + e) && seen.add(s + e))]);
}

const _periods = [];   // { base, sel, a, b }

function _periodSync(p) {
  const v = `${p.a.value}|${p.b.value}`;
  p.sel.value = p.custom ? 'custom' : v;
  if (p.sel.selectedIndex < 0) p.sel.value = 'custom';
  const show = p.sel.value === 'custom';
  for (const el of [p.a, p.b]) el.parentNode.classList.toggle('period-off', !show);
  p.a.max = p.b.value; p.b.min = p.a.value;
}

/** Rebuild the menus after the ledger changes, keeping each page's choice. */
function refreshPeriods() {
  const groups = periodOptions(db.transactions.map(t => t.date), todayISO());
  const html = '<option value="|">All time</option>' + groups.map(([label, items]) =>
    `<optgroup label="${label}">${items.map(([t, s, e]) => `<option value="${s}|${e}">${t}</option>`).join('')}</optgroup>`).join('')
    + '<option value="custom">Custom dates…</option>';
  for (const p of _periods) { p.sel.innerHTML = html; _periodSync(p); }
}

/** Set a page's range from code, e.g. setPeriod('closedDate', '2026-01-01', '2026-12-31'). The caller re-renders. */
function setPeriod(base, start, end) {
  const p = _periods.find(x => x.base === base);
  p.a.value = start || ''; p.b.value = end || ''; p.custom = false;
  _periodSync(p);
}

document.querySelectorAll('input[type="date"]').forEach(a => {
  const m = a.id.match(/^(.*Date)(Start|From)$/), b = m && document.getElementById(m[1] + (m[2] === 'Start' ? 'End' : 'To'));
  if (!b) return;
  const group = a.parentNode.cloneNode(false), label = a.previousElementSibling.cloneNode(false), sel = document.createElement('select');
  label.textContent = a.dataset.period || 'Period';
  label.htmlFor = sel.id = m[1] + 'Period';
  sel.className = 'date-preset';
  group.append(label, sel);
  a.parentNode.before(group);
  const p = { base: m[1], sel, a, b, custom: false };
  sel.onchange = () => {
    p.custom = sel.value === 'custom';
    if (p.custom) { _periodSync(p); a.focus(); return; }   // keeps the current range as the starting point
    [a.value, b.value] = sel.value.split('|');
    _periodSync(p);
    a.dispatchEvent(new Event('change', { bubbles: true }));
  };
  for (const el of [a, b]) el.addEventListener('change', () => _periodSync(p));
  _periods.push(p);
});
