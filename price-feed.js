// ════════════════════════════════════════════════════════════════════
//  REAL-TIME PRICE FEED — sub-second BTC/ETH ticks
//
//  WHY THIS EXISTS:
//  The old feed polled CoinGecko's REST API every 3 seconds. That price
//  is itself cached 30-60s upstream, so by the time the bot saw it the
//  number could be a minute stale. The whole premise of a 5-minute
//  up/down strategy is "react inside the final seconds" — you cannot do
//  that with a feed slower than the market you're trying to beat. A
//  stale feed doesn't just lose the edge, it makes every "signal" noise.
//
//  Sources (in priority order):
//    1. Coinbase WS ticker  — real-time, US-available, no auth, free
//    2. Binance WS trade     — deeper liquidity, blocked in the US
//    3. simulate (random walk) — last resort so the server still boots
//       in a sandbox with no outbound network. NEVER trade live on this.
//
//  Every consumer can ask getAgeMs(sym) and refuse to act on stale data.
//  That staleness gate is the single most important guardrail the
//  original bot was missing.
// ════════════════════════════════════════════════════════════════════

const WebSocket = require("ws");

const SYMBOLS = {
  BTC: { coinbase: "BTC-USD", binance: "btcusdt" },
  ETH: { coinbase: "ETH-USD", binance: "ethusdt" },
};

class RealTimePriceFeed {
  constructor({ symbols = ["BTC", "ETH"], onLog, onTick, allowSimulate = true, simulateAfterMs = 8000 } = {}) {
    this.symbols = symbols;
    this.onLog = onLog || (() => {});
    this.onTick = onTick || (() => {});
    this.allowSimulate = allowSimulate;
    this.simulateAfterMs = simulateAfterMs;

    // Per-symbol latest tick: { price, ts (ms epoch) }
    this.ticks = {};
    this.source = "none"; // "coinbase" | "binance" | "simulated" | "none"
    this.ws = null;
    this.reconnectAttempts = 0;
    this.simTimer = null;
    this.started = false;
    this.lastConnectAt = 0;
  }

  start() {
    if (this.started) return;
    this.started = true;
    this._connectCoinbase();

    // If no real tick arrives within the grace window, fall back to a
    // simulated feed so the rest of the system keeps running. This is
    // loudly logged and gates out live trading (see getSource()).
    if (this.allowSimulate) {
      setTimeout(() => {
        if (this.source === "none" || this.source === "simulated") {
          this.onLog("No real price feed after grace window — starting SIMULATED feed (paper only, do NOT trade live)", "warn");
          this._startSimulator();
        }
      }, this.simulateAfterMs);
    }
  }

  stop() {
    this.started = false;
    if (this.ws) { try { this.ws.terminate(); } catch {} this.ws = null; }
    if (this.simTimer) { clearInterval(this.simTimer); this.simTimer = null; }
  }

  // ── Public accessors ────────────────────────────────────────────
  getPrice(sym = "BTC") { return this.ticks[sym] ? this.ticks[sym].price : null; }

  getAgeMs(sym = "BTC") {
    const t = this.ticks[sym];
    return t ? Date.now() - t.ts : Infinity;
  }

  // A feed is "stale" if its newest tick is older than maxMs. Strategies
  // should call this and skip trading rather than act on a frozen price.
  isStale(sym = "BTC", maxMs = 2000) { return this.getAgeMs(sym) > maxMs; }

  getSource() { return this.source; }
  isSimulated() { return this.source === "simulated"; }

  getStats() {
    const out = { source: this.source, symbols: {} };
    for (const s of this.symbols) {
      out.symbols[s] = {
        price: this.getPrice(s),
        ageMs: this.ticks[s] ? this.getAgeMs(s) : null,
        stale: this.isStale(s),
      };
    }
    return out;
  }

  // ── Coinbase (primary, real-time, US-ok) ────────────────────────
  _connectCoinbase() {
    if (!this.started) return;
    this.lastConnectAt = Date.now();
    let ws;
    try {
      ws = new WebSocket("wss://ws-feed.exchange.coinbase.com");
    } catch (e) {
      this.onLog(`Coinbase WS construct failed: ${e.message}`, "warn");
      return this._scheduleReconnect();
    }
    this.ws = ws;

    ws.on("open", () => {
      this.reconnectAttempts = 0;
      const product_ids = this.symbols.map((s) => SYMBOLS[s].coinbase).filter(Boolean);
      ws.send(JSON.stringify({ type: "subscribe", product_ids, channels: ["ticker"] }));
      this.onLog(`Price feed connected: Coinbase WS (${product_ids.join(", ")})`, "info");
    });

    ws.on("message", (raw) => {
      let m;
      try { m = JSON.parse(raw.toString()); } catch { return; }
      if (m.type !== "ticker" || !m.price) return;
      const sym = this.symbols.find((s) => SYMBOLS[s].coinbase === m.product_id);
      if (!sym) return;
      this.source = "coinbase";
      this._record(sym, parseFloat(m.price));
    });

    ws.on("close", () => {
      if (this.source === "coinbase") this.onLog("Coinbase WS closed — reconnecting", "warn");
      this._scheduleReconnect();
    });
    ws.on("error", (e) => {
      this.onLog(`Coinbase WS error: ${e.message}`, "warn");
      try { ws.close(); } catch {}
    });
  }

  _scheduleReconnect() {
    if (!this.started) return;
    this.reconnectAttempts++;
    // After several failed attempts, drop to the simulator so paper
    // trading and the dashboard keep working in a locked-down sandbox.
    if (this.reconnectAttempts >= 4 && this.allowSimulate && this.source !== "coinbase") {
      this._startSimulator();
      return;
    }
    const delay = Math.min(1000 * 2 ** this.reconnectAttempts, 30000);
    setTimeout(() => this._connectCoinbase(), delay);
  }

  // ── Simulator (last resort, clearly marked) ─────────────────────
  _startSimulator() {
    if (this.simTimer) return;
    this.source = "simulated";
    const seed = { BTC: 65000, ETH: 3400 };
    for (const s of this.symbols) if (!this.ticks[s]) this._record(s, seed[s] || 1000);
    // Gaussian-ish random walk, ~4 ticks/sec, so downstream timing logic
    // behaves like a live feed (minus any predictive content, of course).
    this.simTimer = setInterval(() => {
      for (const s of this.symbols) {
        const last = this.getPrice(s) || seed[s] || 1000;
        const drift = (Math.random() - 0.5) * last * 0.0004; // ~0.04% step
        this._record(s, Math.max(1, last + drift));
      }
    }, 250);
    this.onLog("SIMULATED price feed active — numbers are random, live trading is blocked while in this mode", "warn");
  }

  _record(sym, price) {
    this.ticks[sym] = { price, ts: Date.now() };
    this.onTick(sym, price, this.source);
  }
}

module.exports = { RealTimePriceFeed };
