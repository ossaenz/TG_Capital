// ════════════════════════════════════════════════════════
// POSITION ENGINE  — full open-leg preservation + fee attribution
// ════════════════════════════════════════════════════════

function buildPositions() {
  // Opens must always sort before closes on the same date
  const ACTION_ORDER = {
    'Reverse Split': -1, 'Mandatory Reorg Exc': -1,   // corporate actions apply before the day's trades
    'Sell to Open': 0, 'Buy to Open': 0, 'Buy': 0,
    'Buy to Close': 1, 'Sell to Close': 1, 'Expired': 1, 'Assigned': 1, 'Exercised': 1,
    'Sell': 1.5,   // after Assigned/Exercised so a called-away call can hand its premium to the sale
  };
  const sorted = [...db.transactions].sort((a, b) => {
    const dateA = a.date || a.rawDate, dateB = b.date || b.rawDate;
    const dateCmp = dateA.localeCompare(dateB);
    if (dateCmp !== 0) return dateCmp;
    return (ACTION_ORDER[a.action] ?? 2) - (ACTION_ORDER[b.action] ?? 2);
  });

  const openLots  = {};  // optionSymbol → [{txn, qty, openAmount, openFees, openPrice}]
  const stockLots = {};  // ticker       → [{txn, qty, costBasis, openFees, openPrice}]
  const closedTrades = [];
  // Closes whose opening leg isn't in the ledger (carry-in positions opened before the
  // imported window). Booking these as trades invents a qty-0 round-trip showing only the
  // close amount — a fake loss for a BTC, or $0.00 for an expiry/assignment that really
  // kept premium. They're surfaced instead so the gap is visible rather than silently wrong.
  const unmatchedCloses = [];
  // Corporate actions seen in the ledger: handled ones are applied, the rest are listed
  // (Audit tab) so lots they affect can be corrected with an opening position.
  const corporateEvents = [];
  const IGNORED_EVENTS = new Set(['Security Transfer', 'Final Stock Liquid', 'Other', 'Expired Rights', 'Dist Rights Trans', 'Cash In Lieu']);
  // Called-away call premium belongs in the stock sale's proceeds (same treatment as puts).
  const claimedSells = new Map();  // stock Sell txn.id → premium handed over
  const landedSells = new Set();   // claimed sales that really matched shares
  const pendingShares = {};        // underlying → shares already promised to claimed sales not yet processed
  function deferCallPremium(t, underlying, strike, contracts, credit) {
    const shares = contracts * 100;
    const held = (stockLots[underlying] || []).reduce((a, l) => a + l.qty, 0);
    if (held - (pendingShares[underlying] || 0) < shares - 0.5) return null;   // no shares on the books → sale would be unmatched, keep premium as income
    const sell = sorted.find(s => s.action === 'Sell' && s.instrument !== 'option' && s.symbol === underlying &&
      s.date === t.date && !claimedSells.has(s.id) &&
      Math.abs((s.price || 0) - (strike || 0)) < 0.01 && Math.abs(Math.abs(s.quantity || 0) - shares) < 0.5);
    if (!sell) return null;
    claimedSells.set(sell.id, credit);
    pendingShares[underlying] = (pendingShares[underlying] || 0) + shares;
    return sell.id;
  }

  function recordUnmatched(t, reason) {
    unmatchedCloses.push({
      symbol: t.symbol, underlying: t.underlying || t.symbol,
      instrument: t.instrument, optionType: t.optionType,
      strike: t.strike, expiry: t.expiry,
      date: t.date, action: t.action, qty: Math.abs(t.quantity || 0),
      amount: t.amount || 0, fees: t.fees || 0,
      reason, txn: t,
    });
  }

  for (const t of sorted) {
    const isOption = t.instrument === 'option';

    // ── CORPORATE ACTIONS ─────────────────────────────────
    if (t.action === 'Reverse Split') {
      if ((t.quantity || 0) > 0 && t.symbol) {   // the new-ticker row carries the post-split quantity
        const lots = stockLots[t.symbol] || [];
        const held = lots.reduce((a, l) => a + l.qty, 0);
        const olds = sorted.filter(o => o.action === 'Reverse Split' && o.date === t.date && (o.quantity || 0) < 0);
        const news = sorted.filter(o => o.action === 'Reverse Split' && o.date === t.date && (o.quantity || 0) > 0 && o.symbol);
        const old = olds.find(o => Math.abs(Math.abs(o.quantity) - held) < 0.5) || (olds.length === 1 && news.length === 1 ? olds[0] : null);
        if (old && lots.length) {
          const r = t.quantity / Math.abs(old.quantity);
          for (const l of lots) { l.qty *= r; l.openPrice /= r; }
          corporateEvents.push({ date: t.date, action: t.action, symbol: t.symbol, detail: `${Math.abs(old.quantity)} → ${t.quantity} shares, lots adjusted`, handled: true });
        } else {
          corporateEvents.push({ date: t.date, action: t.action, symbol: t.symbol, detail: `${t.quantity} new shares; could not pair with the old-share row or no lots held`, handled: false });
        }
      }
      continue;
    }
    if (t.action === 'Mandatory Reorg Exc') {
      if ((t.quantity || 0) < 0 && isOption) {   // old contract out → move its lots to the new contract symbol
        const nu = sorted.find(o => o.action === 'Mandatory Reorg Exc' && o.date === t.date && o.instrument === 'option' &&
          o.symbol !== t.symbol && (o.quantity || 0) === -t.quantity);
        if (nu && openLots[t.symbol]?.length) {
          openLots[nu.symbol] = (openLots[nu.symbol] || []).concat(openLots[t.symbol]);
          delete openLots[t.symbol];
          corporateEvents.push({ date: t.date, action: t.action, symbol: t.symbol, detail: `contracts moved to ${nu.symbol}`, handled: true });
        } else {
          corporateEvents.push({ date: t.date, action: t.action, symbol: t.symbol, detail: 'no matching new contract row or no open lots', handled: false });
        }
      }
      continue;
    }
    if (IGNORED_EVENTS.has(t.action) && t.symbol) {
      corporateEvents.push({ date: t.date, action: t.action, symbol: t.symbol, detail: `${t.quantity ?? ''} ${t.description || ''}`.trim(), handled: false });
      continue;
    }

    // ── OPTION OPENS ──────────────────────────────────────
    if (['Sell to Open', 'Buy to Open'].includes(t.action) && isOption) {
      const k = t.symbol;
      if (!openLots[k]) openLots[k] = [];
      openLots[k].push({
        txn:        t,
        qty:        t.quantity || 0,
        openAmount: t.amount   || 0,
        openFees:   t.fees     || 0,
        openPrice:  t.price    || 0,   // per-contract price e.g. $1.96
      });
    }

    // ── OPTION CLOSES (BTC / STC) ─────────────────────────
    else if (['Buy to Close', 'Sell to Close'].includes(t.action) && isOption) {
      const k = t.symbol;
      const lots = openLots[k] || [];
      let remaining = Math.abs(t.quantity || 0);
      let openCredit = 0, openFeesAlloc = 0, openDateFirst = null, openPriceWtd = 0, matchedTotal = 0;

      while (remaining > 0 && lots.length > 0) {
        const lot     = lots[0];
        const matched = Math.min(lot.qty, remaining);
        const frac    = matched / lot.qty;
        openCredit   += (lot.openAmount / lot.qty) * matched;
        openFeesAlloc+= lot.openFees * frac;
        openPriceWtd += lot.openPrice * matched;
        matchedTotal += matched;
        if (!openDateFirst) openDateFirst = lot.txn.date;
        lot.qty      -= matched;
        lot.openFees -= lot.openFees * frac;
        remaining    -= matched;
        if (lot.qty <= 0) lots.shift();
      }

      if (matchedTotal <= 0) { recordUnmatched(t, 'no open lot for this close'); continue; }

      const avgOpenPrice = matchedTotal > 0 ? openPriceWtd / matchedTotal : 0;
      // grossPnl = openCredit + closeAmount. Both figures from Schwab's Amount column,
      // which is already net of fees — so grossPnl IS the net P&L. fees is tracked
      // separately for display/reporting but must NOT be subtracted again.
      const grossPnl = openCredit + (t.amount || 0);
      const totalFees = openFeesAlloc + (t.fees || 0);

      closedTrades.push({
        symbol: t.symbol, underlying: t.underlying,
        instrument: 'option', optionType: t.optionType,
        strike: t.strike, expiry: t.expiry,
        openDate: openDateFirst, closeDate: t.date,
        qty: matchedTotal,
        openPrice: avgOpenPrice,          // $/contract when sold to open
        openCredit,                        // total net credit received on open
        openFees: openFeesAlloc,
        closePrice: t.price || 0,         // $/contract when bought to close
        closeCost: t.amount || 0,          // total net debit paid on close
        closeFees: t.fees || 0,
        grossPnl, fees: totalFees,
        netPnl: grossPnl,                  // Amount is already net of fees — no double-subtract
        via: 'closed', closeAction: t.action, closeTxn: t,
      });
    }

    // ── EXPIRED WORTHLESS ─────────────────────────────────
    else if (t.action === 'Expired' && isOption) {
      const k = t.symbol;
      const lots = openLots[k] || [];
      let remaining = Math.abs(t.quantity || 1);
      let openCredit = 0, openFeesAlloc = 0, openDateFirst = null, openPriceWtd = 0, matchedTotal = 0;

      while (remaining > 0 && lots.length > 0) {
        const lot     = lots[0];
        const matched = Math.min(lot.qty, remaining);
        const frac    = matched / lot.qty;
        openCredit   += (lot.openAmount / lot.qty) * matched;
        openFeesAlloc+= lot.openFees * frac;
        openPriceWtd += lot.openPrice * matched;
        matchedTotal += matched;
        if (!openDateFirst) openDateFirst = lot.txn.date;
        lot.qty      -= matched;
        lot.openFees -= lot.openFees * frac;
        remaining    -= matched;
        if (lot.qty <= 0) lots.shift();
      }

      if (matchedTotal <= 0) { recordUnmatched(t, 'no open lot for this expiry'); continue; }

      const avgOpenPrice = matchedTotal > 0 ? openPriceWtd / matchedTotal : 0;
      const grossPnl = openCredit;
      const totalFees = openFeesAlloc;

      closedTrades.push({
        symbol: t.symbol, underlying: t.underlying,
        instrument: 'option', optionType: t.optionType,
        strike: t.strike, expiry: t.expiry,
        openDate: openDateFirst, closeDate: t.date,
        qty: matchedTotal,
        openPrice: avgOpenPrice,
        openCredit, openFees: openFeesAlloc,
        closePrice: 0,
        closeCost: 0, closeFees: 0,
        grossPnl, fees: totalFees,
        netPnl: grossPnl,                  // Amount already net of fees
        via: 'expired', closeAction: 'Expired', closeTxn: t,
      });
    }

    // ── ASSIGNED ──────────────────────────────────────────
    else if (t.action === 'Assigned' && isOption) {
      const k = t.symbol;
      const lots = openLots[k] || [];
      let remaining = Math.abs(t.quantity || 1);
      let openCredit = 0, openFeesAlloc = 0, openDateFirst = null, openPriceWtd = 0, matchedTotal = 0;

      while (remaining > 0 && lots.length > 0) {
        const lot     = lots[0];
        const matched = Math.min(lot.qty, remaining);
        const frac    = matched / lot.qty;
        openCredit   += (lot.openAmount / lot.qty) * matched;
        openFeesAlloc+= lot.openFees * frac;
        openPriceWtd += lot.openPrice * matched;
        matchedTotal += matched;
        if (!openDateFirst) openDateFirst = lot.txn.date;
        lot.qty      -= matched;
        lot.openFees -= lot.openFees * frac;
        remaining    -= matched;
        if (lot.qty <= 0) lots.shift();
      }

      if (matchedTotal <= 0) { recordUnmatched(t, 'no open lot for this assignment'); continue; }

      const avgOpenPrice = matchedTotal > 0 ? openPriceWtd / matchedTotal : 0;
      const grossPnl = openCredit;
      const totalFees = openFeesAlloc;

      // ── PUT ASSIGNMENT: defer the premium into the stock's cost basis ──
      // A short put being assigned isn't itself a taxable event — IRS Pub 550 has the
      // premium reduce the cost basis of the shares received, realized only when those
      // shares are later sold. Booking it as income here (the old behavior) gets the
      // lifetime dollar total right but the TAX YEAR wrong whenever the assignment and
      // the eventual sale fall on opposite sides of Dec 31.
      //
      // The matching stock "Buy" always lands as its own transaction, same date, at a
      // price equal to the strike (confirmed against this app's own exports) — but
      // nothing links the two records explicitly, so that's the signal used to find it.
      // ACTION_ORDER sorts that Buy before this Assigned row on the same date, so the lot
      // already exists in stockLots by the time we get here. If it can't be found (shares
      // already sold same-day, data doesn't include it, etc.) we fall back to the old
      // immediate-income behavior rather than silently losing the premium.
      let basisDeferred = false, deferredSellId = null;
      if (t.optionType === 'put') {
        const underlyingKey = t.underlying || t.symbol;
        const candidateLots = (stockLots[underlyingKey] || []).filter(l =>
          l.qty > 0 && l.txn.action === 'Buy' && l.txn.date === t.date &&
          Math.abs(l.openPrice - (t.strike || 0)) < 0.01
        );
        const candidateQty = candidateLots.reduce((s, l) => s + l.qty, 0);
        const expectedShares = matchedTotal * 100; // standard contract multiplier
        if (candidateLots.length && Math.abs(candidateQty - expectedShares) < 0.5) {
          for (const lot of candidateLots) {
            lot.costBasis -= openCredit * (lot.qty / candidateQty);
          }
          basisDeferred = true;
        }
      }

      // ── CALL ASSIGNMENT: premium goes into the stock sale's proceeds ──
      if (t.optionType === 'call') {
        deferredSellId = deferCallPremium(t, t.underlying || t.symbol, t.strike, matchedTotal, openCredit);
        basisDeferred = !!deferredSellId;
      }

      closedTrades.push({
        symbol: t.symbol, underlying: t.underlying,
        instrument: 'option', optionType: t.optionType,
        strike: t.strike, expiry: t.expiry,
        openDate: openDateFirst, closeDate: t.date,
        qty: matchedTotal,
        openPrice: avgOpenPrice,
        openCredit, openFees: openFeesAlloc,       // premium collected — kept for display even when deferred
        closePrice: t.strike || 0,
        closeCost: 0, closeFees: 0,
        grossPnl: basisDeferred ? 0 : grossPnl,
        fees: totalFees,
        netPnl: basisDeferred ? 0 : grossPnl,      // deferred: realized later, via the stock sale's netPnl instead
        basisDeferred, deferredSellId,
        via: t.optionType === 'call' ? 'exercised' : 'assigned', closeAction: 'Assigned', closeTxn: t,
      });
    }

    // ── EXERCISED (covered call called away) ─────────────
    // Schwab may use the underlying ticker as the symbol for Exercised rows
    // instead of the full option symbol. Try direct key first, then search
    // open lots for a short call whose underlying matches the ticker.
    else if (t.action === 'Exercised') {
      let lots = openLots[t.symbol] || [];
      let refTxn = t; // source of option details (strike, expiry, optionType)

      if (!lots.length) {
        const underlying = t.underlying || t.symbol;
        const matchKey = Object.keys(openLots).find(k => {
          const info = parseOptionSymbol(k);
          return info && info.underlying === underlying && openLots[k].length > 0
            && openLots[k].some(l => l.txn.optionType === 'call');
        });
        if (matchKey) { lots = openLots[matchKey]; refTxn = lots[0].txn; }
      }

      let remaining = Math.abs(t.quantity || 1);
      let openCredit = 0, openFeesAlloc = 0, openDateFirst = null, openPriceWtd = 0, matchedTotal = 0;

      while (remaining > 0 && lots.length > 0) {
        const lot     = lots[0];
        const matched = Math.min(lot.qty, remaining);
        const frac    = matched / lot.qty;
        openCredit   += (lot.openAmount / lot.qty) * matched;
        openFeesAlloc+= lot.openFees * frac;
        openPriceWtd += lot.openPrice * matched;
        matchedTotal += matched;
        if (!openDateFirst) openDateFirst = lot.txn.date;
        lot.qty      -= matched;
        lot.openFees -= lot.openFees * frac;
        remaining    -= matched;
        if (lot.qty <= 0) lots.shift();
      }

      if (matchedTotal <= 0) { recordUnmatched(t, 'no open lot for this called-away call'); continue; }

      const avgOpenPrice = matchedTotal > 0 ? openPriceWtd / matchedTotal : 0;
      const exUnderlying = refTxn.underlying || t.symbol;
      const deferredSellId = deferCallPremium(t, exUnderlying, refTxn.strike, matchedTotal, openCredit);
      const deferred = !!deferredSellId;

      closedTrades.push({
        symbol: refTxn.symbol, underlying: refTxn.underlying || t.symbol,
        instrument: 'option', optionType: refTxn.optionType,
        strike: refTxn.strike, expiry: refTxn.expiry,
        openDate: openDateFirst, closeDate: t.date,
        qty: matchedTotal,
        openPrice: avgOpenPrice,
        openCredit, openFees: openFeesAlloc,
        closePrice: refTxn.strike || 0,
        closeCost: 0, closeFees: 0,
        grossPnl: deferred ? 0 : openCredit, fees: openFeesAlloc,
        netPnl: deferred ? 0 : openCredit,
        basisDeferred: deferred, deferredSellId,   // premium realized via the stock sale instead
        via: 'exercised', closeAction: 'Exercised', closeTxn: t,
      });
    }

    // ── STOCK BUY ─────────────────────────────────────────
    else if (t.action === 'Buy' && !isOption) {
      const k = t.symbol;
      if (!stockLots[k]) stockLots[k] = [];
      stockLots[k].push({
        txn: t, qty: t.quantity || 0,
        costBasis: Math.abs(t.amount || 0),
        openFees: t.fees || 0,
        openPrice: t.price || 0,
      });
    }

    // ── STOCK SELL ────────────────────────────────────────
    else if (t.action === 'Sell' && !isOption) {
      const k = t.symbol;
      if (claimedSells.has(t.id)) pendingShares[k] -= Math.abs(t.quantity || 0);
      if (!stockLots[k]) stockLots[k] = [];
      // Same-date lots are consumed first so intraday buy+sell pairs (day trades)
      // cancel each other without touching pre-existing older lots. Remaining
      // quantity then falls through to standard FIFO against older lots.
      const sellDate = t.date;
      const lots = [
        ...stockLots[k].filter(l => l.txn.date === sellDate),
        ...stockLots[k].filter(l => l.txn.date !== sellDate),
      ];
      stockLots[k] = lots;
      let remaining = Math.abs(t.quantity || 0);
      let totalCost = 0, openFeesAlloc = 0, openDateFirst = null, openPriceWtd = 0, matchedTotal = 0;

      while (remaining > 0 && lots.length > 0) {
        const lot          = lots[0];
        const matched      = Math.min(lot.qty, remaining);
        const frac         = matched / lot.qty;
        const perShareCost = lot.costBasis / lot.qty;
        totalCost    += perShareCost * matched;
        openFeesAlloc+= lot.openFees * frac;
        openPriceWtd += lot.openPrice * matched;
        matchedTotal += matched;
        if (!openDateFirst) openDateFirst = lot.txn.date;
        lot.costBasis -= perShareCost * matched; // keep remaining cost basis accurate
        lot.qty       -= matched;
        lot.openFees  -= lot.openFees * frac;
        remaining     -= matched;
        if (lot.qty <= 0) lots.shift();
      }

      // Only record stock P&L if we have a matched buy lot.
      // Skip if unmatched (carry-in holdings from before loaded data).
      if (matchedTotal <= 0) { recordUnmatched(t, 'no buy lot for this sale'); continue; }

      const avgOpenPrice = matchedTotal > 0 ? openPriceWtd / matchedTotal : 0;
      const sellQty = Math.abs(t.quantity || 0) || matchedTotal;
      const matchedFrac = Math.min(1, matchedTotal / sellQty);
      if (claimedSells.has(t.id)) landedSells.add(t.id);
      const callPremium = claimedSells.get(t.id) || 0;   // from a called-away short call (all of it lands on the matched part)
      const proceeds = Math.abs(t.amount || 0) * matchedFrac + callPremium;
      const closeFeesAlloc = (t.fees || 0) * matchedFrac;
      const grossPnl  = proceeds - totalCost;
      const totalFees = openFeesAlloc + closeFeesAlloc;

      closedTrades.push({
        symbol: t.symbol, underlying: t.symbol,
        instrument: ETF_LIST.has(t.symbol) ? 'etf' : 'stock',
        optionType: null, strike: null, expiry: null,
        openDate: openDateFirst, closeDate: t.date,
        qty: matchedTotal,
        openPrice: avgOpenPrice,
        openCredit: -totalCost,
        openFees: openFeesAlloc,
        closePrice: t.price || 0,
        closeCost: proceeds, closeFees: closeFeesAlloc, callPremium,
        grossPnl, fees: totalFees,
        netPnl: grossPnl,                  // Amount already net of fees
        via: 'sold', closeAction: 'Sell', closeTxn: t,
      });
    }
  }

  // ── BUILD OPEN POSITIONS ──────────────────────────────
  const openPositions = [];

  for (const [sym, lots] of Object.entries(openLots)) {
    for (const lot of lots) {
      if (lot.qty <= 0) continue;
      const t = lot.txn;
      openPositions.push({
        symbol: sym, underlying: t.underlying,
        instrument: 'option', optionType: t.optionType,
        direction: t.direction, qty: lot.qty,
        openDate: t.date, expiry: t.expiry, strike: t.strike,
        openPrice: lot.openPrice,
        avgCost: lot.openAmount / lot.txn.quantity,
        premiumRcvd: t.direction === 'short' ? Math.abs(lot.openAmount) : 0,
        openFees: lot.openFees, status: 'open',
      });
    }
  }

  for (const [sym, lots] of Object.entries(stockLots)) {
    for (const lot of lots) {
      if (lot.qty <= 0) continue;
      openPositions.push({
        symbol: sym, underlying: sym,
        instrument: ETF_LIST.has(sym) ? 'etf' : 'stock',
        optionType: null, direction: 'long', qty: lot.qty,
        openDate: lot.txn.date, expiry: null, strike: null,
        openPrice: lot.openPrice,
        avgCost: lot.qty > 0 ? lot.costBasis / lot.qty : 0,
        premiumRcvd: 0, openFees: lot.openFees, status: 'open',
      });
    }
  }

  // A claimed sale that ended up unmatched can't carry the premium: realize it on the option instead.
  for (const ct of closedTrades) {
    if (ct.deferredSellId && !landedSells.has(ct.deferredSellId)) {
      ct.basisDeferred = false; ct.grossPnl = ct.netPnl = ct.openCredit;
    }
  }
  // Report fields. Broker Amounts are already net of fees, so true gross = net + fees.
  // Term: short-option gains are always short-term; otherwise ST/LT by acquired→sold dates
  // (assigned shares start their holding period on the assignment Buy, which is the lot's date).
  for (const ct of closedTrades) {
    const days = ct.openDate && ct.closeDate ? Math.round((new Date(ct.closeDate) - new Date(ct.openDate)) / 86400000) : null;
    ct.holdDays = days;
    if (ct.basisDeferred) { ct.term = 'Deferred'; ct.grossPnl = 0; continue; }
    ct.grossPnl = (ct.netPnl || 0) + (ct.fees || 0);
    if (!ct.openDate) { ct.term = ''; continue; }
    const lt = new Date(ct.openDate); lt.setFullYear(lt.getFullYear() + 1);
    ct.term = (ct.instrument === 'option' && ct.openCredit > 0) ? 'ST' : (new Date(ct.closeDate) > lt ? 'LT' : 'ST');
  }

  // Journal rows with a symbol that don't net to zero per symbol/day (paired in/out rows are no-ops).
  const jnl = {};
  for (const t of sorted) if (t.action === 'Journal' && t.symbol) {
    const k = t.symbol + '|' + t.date;
    (jnl[k] = jnl[k] || { t, q: 0 }).q += t.quantity || 0;
  }
  for (const { t, q } of Object.values(jnl)) if (Math.abs(q) > 0.0001)
    corporateEvents.push({ date: t.date, action: 'Journal', symbol: t.symbol, detail: `net ${q} ${t.description || ''}`.trim(), handled: false });

  return { openPositions, closedTrades, unmatchedCloses, corporateEvents };
}

// ════════════════════════════════════════════════════════
// WASH SALE DETECTION
// ════════════════════════════════════════════════════════
function detectWashSales(txnsToCheck) {
  // If no txns provided, use all transactions
  const txns = txnsToCheck || db.transactions;
  const sorted = [...txns].sort((a, b) => (a.date || a.rawDate).localeCompare(b.date || b.rawDate));
  const flags = [];
  const seenPairs = new Set();  // Dedupe by (underlying, lossDate)

  // A wash sale needs a REALIZED LOSS, which is the round-trip result (open premium +
  // close cost), not the cost of the closing leg on its own. Judging by the close amount
  // alone flags every buy-to-close that cost more than a dollar, including profitable
  // ones, and can never flag a stock sale (sale proceeds are always positive).
  //
  // P&L always comes from the FULL ledger, never the filtered subset, so a date-filtered
  // view doesn't mistake an open leg it can't see for a loss.
  const { closedTrades } = buildPositions();
  const netByCloseTxn = new Map();
  const tradeByCloseTxn = new Map();
  for (const ct of closedTrades) {
    if (!ct.closeTxn) continue;
    if (!tradeByCloseTxn.has(ct.closeTxn.id)) tradeByCloseTxn.set(ct.closeTxn.id, ct);
    // Assignment / called-away convert the option into a stock position instead of
    // realizing a securities loss, so they aren't wash-sale loss events.
    if (ct.via === 'assigned' || ct.via === 'exercised') continue;
    netByCloseTxn.set(ct.closeTxn.id, (netByCloseTxn.get(ct.closeTxn.id) || 0) + (ct.netPnl || 0));
  }

  const losses = sorted.filter(t => t.date && (netByCloseTxn.get(t.id) ?? 0) < 0);

  // For each loss, look for repurchase of substantially identical security within 30 days before or after
  for (const loss of losses) {
    const lossDate = new Date(loss.date);
    const lossUnderlying = loss.underlying || loss.symbol;
    const lossTrade = tradeByCloseTxn.get(loss.id);
    const lossIsStock = lossTrade && lossTrade.instrument !== 'option';

    // Find repurchases (STO or Buy of same underlying) within 30 days
    const repurchases = sorted.filter(t => {
      if (!t.date || t.id === loss.id) return false;
      const tDate = new Date(t.date);
      const diff = Math.abs((tDate - lossDate) / 86400000);
      if (diff > 30) return false;
      const tUnderlying = t.underlying || t.symbol;
      if (tUnderlying !== lossUnderlying) return false;
      // Must be an opening or buy transaction
      if (!['Sell to Open', 'Buy', 'Buy to Open'].includes(t.action)) return false;
      // The opening leg of the losing trade itself is not a replacement.
      if (lossTrade && t.symbol === loss.symbol && t.date === lossTrade.openDate) return false;
      // A stock loss is only replaced by acquiring (or an option/obligation to acquire) the
      // stock; a short call is an obligation to SELL, so it never triggers the rule.
      if (lossIsStock && t.action === 'Sell to Open' && t.optionType !== 'put') return false;
      return true;
    });

    for (const rep of repurchases) {
      const days = Math.round(Math.abs((new Date(rep.date) - lossDate) / 86400000));
      const pairKey = `${lossUnderlying}|${loss.date}`;
      if (seenPairs.has(pairKey)) continue;  // Skip duplicate loss-underlying pairs
      seenPairs.add(pairKey);
      
      flags.push({
        symbol: lossUnderlying,
        lossDate: loss.date,
        lossAmount: netByCloseTxn.get(loss.id) ?? loss.amount,
        repDate: rep.date,
        daysApart: days,
        repAction: rep.action,
        risk: days <= 7 ? 'HIGH' : days <= 14 ? 'MEDIUM' : 'LOW',
        lossTxn: loss,
        repTxn: rep,
      });
    }
  }

  return flags;
}
