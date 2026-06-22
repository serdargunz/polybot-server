// ════════════════════════════════════════════════════════════════════
//  HONEST METRICS — make the bot tell the truth about its P&L
//
//  The original paper simulator made the bot win BY CONSTRUCTION: it
//  rolled a die against the bot's OWN probability estimate, so a "70%
//  confident" trade won 70% of the time no matter what. Paper looked
//  great; live would bleed. These metrics replace that fantasy with the
//  four things that actually decide whether a 5-minute strategy survives
//  contact with a real order book:
//
//    1. Realized win rate (not the apparent/confidence number)
//    2. Adverse selection — how often your resting maker order only
//       filled because the trade was about to go against you
//    3. Fees + slippage drag
//    4. Expectancy per trade — the single number that says go/no-go
//
//  Nothing here is tuned to make the strategy look good. If there is no
//  edge, the verdict will say so. That is the entire point of the
//  "instrument it honestly" rebuild.
// ════════════════════════════════════════════════════════════════════

// Default cost model. Polymarket currently charges no explicit trading
// fee, but you still pay the spread/slippage and gas on settlement; Kalshi
// charges per contract. Tune per venue — do NOT set these to zero just to
// make the numbers prettier.
const DEFAULT_COSTS = {
  takerFeePerContract: 0.0, // Polymarket: ~0; Kalshi: ~0.07
  slippageBps: 75, // 0.75% adverse fill vs quoted price (thin 5-min books)
  gasPerTrade: 0.0, // set if settling on-chain per trade
};

// Adverse-selection fill model for resting MAKER orders.
//
// A limit buy at $0.90 on the "obviously winning" side does NOT just fill.
// Someone has to sell it to you — and rational counterparties near
// settlement only do that when YOUR side is actually about to lose. So
// fills cluster on losers. We model that asymmetry explicitly: a winner
// fills rarely, a loser fills easily. This reproduces the documented
// effect where realized win rate << apparent directional accuracy.
const DEFAULT_FILL_MODEL = {
  fillProbIfWin: 0.35, // your side ends up winning -> you rarely got filled
  fillProbIfLose: 0.85, // your side ends up losing  -> you got filled easily
};

class Metrics {
  constructor({ costs = {}, fillModel = {} } = {}) {
    this.costs = { ...DEFAULT_COSTS, ...costs };
    this.fillModel = { ...DEFAULT_FILL_MODEL, ...fillModel };
    this.reset();
  }

  reset() {
    this.records = [];
    this.makerAttempts = 0;
    this.makerFills = 0;
  }

  // Simulate whether a resting maker order on `side` would have filled,
  // given the eventually-realized outcome (sideWon). Returns {filled,
  // fillPrice}. fillPrice includes slippage against the quoted price.
  simulateMakerFill(quotedPrice, sideWon) {
    this.makerAttempts++;
    const p = sideWon ? this.fillModel.fillProbIfWin : this.fillModel.fillProbIfLose;
    const filled = Math.random() < p;
    if (filled) this.makerFills++;
    // Slippage makes the buy a touch more expensive than quoted.
    const fillPrice = Math.min(0.999, quotedPrice * (1 + this.costs.slippageBps / 10000));
    return { filled, fillPrice };
  }

  tradeCost(shares, quotedPrice, fillPrice) {
    const slippage = Math.max(0, (fillPrice - quotedPrice)) * shares;
    const fees = this.costs.takerFeePerContract * shares + this.costs.gasPerTrade;
    return { slippage: +slippage.toFixed(4), fees: +fees.toFixed(4) };
  }

  // Record a SETTLED trade. Pass the real outcome (won) — never the bot's
  // own confidence. pnlGross is payout - cost basis before fees/slippage.
  record({ strategy, side, quotedPrice, fillPrice, shares, won, pnlGross, fees = 0, slippage = 0, fillLatencyMs = null, priceAgeMs = null, outcomeKnown = true }) {
    const pnlNet = +(pnlGross - fees - slippage).toFixed(4);
    const rec = {
      ts: Date.now(), strategy, side,
      quotedPrice, fillPrice, shares,
      won: !!won, pnlGross: +pnlGross.toFixed(4), fees: +fees.toFixed(4),
      slippage: +slippage.toFixed(4), pnlNet,
      fillLatencyMs, priceAgeMs, outcomeKnown,
    };
    this.records.push(rec);
    if (this.records.length > 5000) this.records = this.records.slice(-5000);
    return rec;
  }

  summary() {
    const r = this.records;
    const n = r.length;
    if (n === 0) {
      return { trades: 0, verdict: "No settled trades yet — nothing to judge." };
    }
    const wins = r.filter((x) => x.won).length;
    const losses = n - wins;
    const grossPnl = sum(r.map((x) => x.pnlGross));
    const fees = sum(r.map((x) => x.fees));
    const slippage = sum(r.map((x) => x.slippage));
    const netPnl = sum(r.map((x) => x.pnlNet));
    const expectancy = netPnl / n;
    const staked = sum(r.map((x) => x.shares * x.fillPrice)) || 1;
    const expectancyPct = (netPnl / staked) * 100;

    // Adverse selection: of the maker orders that filled, how many were
    // on the LOSING side? High = you mostly get filled when you're wrong.
    const fillRate = this.makerAttempts ? this.makerFills / this.makerAttempts : null;
    const adverseSelectionRate = this.makerFills ? losses / this.makerFills : null;

    const latencies = r.map((x) => x.fillLatencyMs).filter((x) => x != null);
    const ages = r.map((x) => x.priceAgeMs).filter((x) => x != null);

    return {
      trades: n,
      wins, losses,
      winRateRealized: +((wins / n) * 100).toFixed(1),
      grossPnl: +grossPnl.toFixed(2),
      fees: +fees.toFixed(2),
      slippage: +slippage.toFixed(2),
      netPnl: +netPnl.toFixed(2),
      expectancyPerTrade: +expectancy.toFixed(4),
      expectancyPct: +expectancyPct.toFixed(2),
      makerAttempts: this.makerAttempts,
      makerFills: this.makerFills,
      fillRate: fillRate == null ? null : +(fillRate * 100).toFixed(1),
      adverseSelectionRate: adverseSelectionRate == null ? null : +(adverseSelectionRate * 100).toFixed(1),
      avgFillLatencyMs: latencies.length ? Math.round(avg(latencies)) : null,
      avgPriceAgeMs: ages.length ? Math.round(avg(ages)) : null,
      verdict: this._verdict(n, netPnl, expectancy),
    };
  }

  // A blunt go/no-go read. Small samples prove nothing; a negative
  // expectancy over a meaningful sample is a clear "do not go live."
  _verdict(n, netPnl, expectancy) {
    if (n < 30) return `Only ${n} trades — not enough to conclude anything. Need 100+ for signal.`;
    if (expectancy <= 0) return `NET NEGATIVE after costs (expectancy $${expectancy.toFixed(3)}/trade). No demonstrated edge — do NOT trade live.`;
    if (n < 100) return `Positive so far (+$${netPnl.toFixed(2)}) but under 100 trades — could be variance. Keep paper trading.`;
    return `Net positive over ${n} trades (+$${netPnl.toFixed(2)}, $${expectancy.toFixed(3)}/trade). Edge is plausible — size up slowly, stay paper-first.`;
  }
}

function sum(a) { return a.reduce((x, y) => x + y, 0); }
function avg(a) { return a.length ? sum(a) / a.length : 0; }

module.exports = { Metrics, DEFAULT_COSTS, DEFAULT_FILL_MODEL };
