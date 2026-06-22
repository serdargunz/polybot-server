// ════════════════════════════════════════════════════════════════════
//  DEMO: why a "65% accurate" 5-min sniper still loses money
//
//  Run:  npm run demo
//
//  This drives thousands of maker trades through the SAME honest metrics
//  the live bot uses (metrics.js). It assumes a GENEROUS 65% directional
//  accuracy and rests maker bids at $0.90 — exactly the original strategy.
//  The point: once you model that a resting order mostly fills when you're
//  WRONG (adverse selection), realized win rate collapses and expectancy
//  goes negative. The old simulator hid this by winning 65% "by
//  construction"; this shows the truth.
// ════════════════════════════════════════════════════════════════════

const { Metrics } = require("../metrics");

const N = 5000;          // intended trades
const STAKE = 10;        // $ per trade
const QUOTE = 0.90;      // maker bid on the "winning" side
const APPARENT = 0.65;   // directional accuracy we GENEROUSLY assume

const m = new Metrics();

for (let i = 0; i < N; i++) {
  const sideWon = Math.random() < APPARENT;
  const { filled, fillPrice } = m.simulateMakerFill(QUOTE, sideWon);
  if (!filled) continue; // order expired unfilled — no position, no P&L
  const shares = STAKE / fillPrice;
  const { slippage, fees } = m.tradeCost(shares, QUOTE, fillPrice);
  const payoutGross = sideWon ? shares * 1.0 : 0;
  const pnlGross = payoutGross - STAKE;
  m.record({ strategy: "DEMO", side: "YES", quotedPrice: QUOTE, fillPrice, shares, won: sideWon, pnlGross, fees, slippage });
}

const s = m.summary();
console.log("\n  Assumptions: %d intended trades, $%d each, maker bid $%s, %d%% directional accuracy\n",
  N, STAKE, QUOTE.toFixed(2), APPARENT * 100);
console.log("  Apparent directional accuracy : %s%%", (APPARENT * 100).toFixed(1));
console.log("  Orders that actually filled   : %d  (fill rate %s%%)", s.trades, s.fillRate);
console.log("  Realized win rate (of fills)  : %s%%   <-- collapses vs apparent", s.winRateRealized);
console.log("  Adverse-selection rate        : %s%%   (fills that were losers)", s.adverseSelectionRate);
console.log("  Net P&L after costs           : $%s", s.netPnl);
console.log("  Expectancy per trade          : $%s", s.expectancyPerTrade);
console.log("\n  VERDICT: %s\n", s.verdict);
