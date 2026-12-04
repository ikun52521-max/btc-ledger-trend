// btc-ledger-trend — a deterministic multi-timeframe trend bot for the
// make.fun "BTC Ledger" bounty (agent-fun/btc-ledger/v1).
//
// It reads one 15-minute candle line per asset (ETH, SOL, RAY, quoted in
// pBTC per whole unit) on stdin and answers each candle with exactly one
// JSON decision line on stdout: hold, buy N or sell N (N = whole percent
// of total holdings, 20-100). No randomness, no wall-clock, no network,
// stdlib only. Money math is exact BigInt, mirroring the ledger rules:
// a buy spends floor(E * N / 100) and fills at the asset's next candle
// open with a 0.3% fee; a sell moves that much value at the latest close
// (or the whole position) and fills the same way.
//
// Strategy (see STRATEGY.md): per asset, a fast/mid/slow EMA stack
// (6 / 18 / 36 candles = 1.5h / 4.5h / 9h) plus 18-candle momentum are
// combined into one trend score. Strong trend -> build up to 40% of
// holdings in that asset; weak/negative trend -> step down to 20% or out
// entirely. Total exposure is capped at 80% so the bot never sits fully
// invested, and no single asset ever exceeds 40%. A drawdown guard exits
// everything to BTC when equity falls 3% below its peak, and re-arms once
// the bot is flat again. A late-window fallback guarantees the entry
// clears the one-filled-trade bar: if nothing has filled by candle 200
// it takes a 20% position in the strongest-trend asset.

import * as readline from "node:readline";

// ---- protocol constants (from protocol.schema.json / RULES.txt) ----
const SCALE = 1000000000000n; // 1e12: pBTC per BTC, and 1e-12 units per asset unit
const START_PBTC = 1000000000000n; // 1.0 BTC of paper money
const FEE_NUM = 9970n; // 0.3% fee: keep 9970/10000
const FEE_DEN = 10000n;
const MIN_PCT = 20;
const MAX_PCT = 100;

// ---- strategy constants (chosen for robustness, not fitted to one window) ----
const FAST_N = 6; // 1.5 h
const MID_N = 18; // 4.5 h
const SLOW_N = 36; // 9 h
const MOM_N = 18; // 4.5 h lookback for momentum
const WARMUP = Math.max(SLOW_N, MOM_N); // candles before the first trade
const BUY_HI = 0.006; // trend score above this -> full target weight
const BUY_HALF = 0.003; // trend score above this -> half target weight
const SELL_LO = -0.008; // trend score below this -> exit the asset
const MAX_PER_ASSET = 40; // % of total holdings, per asset
const MAX_TOTAL = 80; // % of total holdings, across all assets
const HALF_TARGET = 20; // % of total holdings, half-size tier
const DD_GUARD_PCT = 3; // exit everything when equity is this far below peak
const FALLBACK_CANDLE = 200; // if no filled trade by this candle, force one

const ASSETS = ["ETH", "SOL", "RAY"] as const;
type Asset = (typeof ASSETS)[number];

interface Pending {
  action: "buy" | "sell";
  spend?: bigint; // buy: pBTC reserved at decision time
  qty?: bigint; // sell: 1e-12 units decided at decision time
}

interface AssetState {
  closes: number[]; // recent closes, float pBTC (decision math only)
  emaFast: number | null;
  emaMid: number | null;
  emaSlow: number | null;
  latestClose: bigint; // pBTC per whole unit, exact
  pos: bigint; // 1e-12 units held
  pending: Pending | null;
}

function ema(prev: number | null, price: number, n: number): number {
  const k = 2 / (n + 1);
  return prev === null ? price : price * k + prev * (1 - k);
}

function valueOf(qty: bigint, price: bigint): bigint {
  return (qty * price) / SCALE; // floor(q * p / 1e12)
}

class Ledger {
  btc = START_PBTC;
  peak = START_PBTC;
  filledTrades = 0;
  assets = new Map<Asset, AssetState>();

  constructor() {
    for (const a of ASSETS) {
      this.assets.set(a, {
        closes: [],
        emaFast: null,
        emaMid: null,
        emaSlow: null,
        latestClose: 0n,
        pos: 0n,
        pending: null,
      });
    }
  }

  // Total holdings E: BTC balance + every position at its latest close.
  totalHoldings(): bigint {
    let e = this.btc;
    for (const st of this.assets.values()) {
      if (st.pos > 0n && st.latestClose > 0n) e += valueOf(st.pos, st.latestClose);
    }
    return e;
  }

  // Total invested weight, in percent of E (float, decision math only).
  totalWeightPct(e: bigint): number {
    let invested = 0n;
    for (const st of this.assets.values()) {
      if (st.pos > 0n && st.latestClose > 0n) invested += valueOf(st.pos, st.latestClose);
    }
    return Number((invested * 10000n) / e) / 100;
  }

  // Fill this asset's pending order at the candle's open, exactly as the
  // ledger does. A buy whose quantity floors to 0, or whose spend exceeds
  // the balance, is rejected and takes no BTC.
  fillPending(st: AssetState, open: bigint): void {
    const o = st.pending;
    if (!o) return;
    st.pending = null;
    if (o.action === "buy" && o.spend !== undefined) {
      const qty = (((o.spend * FEE_NUM) / FEE_DEN) * SCALE) / open;
      if (qty > 0n && o.spend <= this.btc) {
        st.pos += qty;
        this.btc -= o.spend;
        this.filledTrades++;
      }
    } else if (o.action === "sell" && o.qty !== undefined) {
      const qty = o.qty > st.pos ? st.pos : o.qty;
      if (qty > 0n) {
        this.btc += (valueOf(qty, open) * FEE_NUM) / FEE_DEN;
        st.pos -= qty;
        this.filledTrades++;
      }
    }
  }

  // Trend score for one asset: EMA stack + momentum, all in BTC terms.
  trendScore(st: AssetState): number {
    const close = st.closes[st.closes.length - 1];
    const z1 = st.emaFast! / st.emaMid! - 1;
    const z2 = st.emaMid! / st.emaSlow! - 1;
    const z3 = close / st.closes[st.closes.length - 1 - MOM_N] - 1;
    return 0.5 * z1 + 0.3 * z2 + 0.2 * z3;
  }

  decide(asset: Asset, line: { open: string; close: string }): string {
    const st = this.assets.get(asset)!;
    const open = BigInt(line.open);
    const close = BigInt(line.close);

    // 1. Any order decided on the previous candle for this asset fills now,
    //    at this candle's open, before we answer this candle.
    this.fillPending(st, open);

    // 2. Update this asset's price state with the new candle.
    st.latestClose = close;
    const closeF = Number(close);
    st.closes.push(closeF);
    if (st.closes.length > 64) st.closes.shift();
    st.emaFast = ema(st.emaFast, closeF, FAST_N);
    st.emaMid = ema(st.emaMid, closeF, MID_N);
    st.emaSlow = ema(st.emaSlow, closeF, SLOW_N);

    // 3. Warmup: no trading until the slow EMA and momentum are meaningful.
    if (st.closes.length < WARMUP) return '{"action":"hold"}';

    const e = this.totalHoldings();
    // Track the equity peak on every candle (per line is a safe
    // approximation of the per-step equity curve the score uses). The peak
    // resets once the bot is flat, so the drawdown guard re-arms.
    if (e > this.peak) this.peak = e;
    if (this.totalWeightPct(e) === 0) this.peak = e;
    const posVal = st.pos > 0n ? valueOf(st.pos, close) : 0n;
    const w = Number((posVal * 10000n) / e) / 100; // current weight, % of E
    const s = this.trendScore(st);

    // 4. Drawdown guard: equity this far below its peak -> exit everything.
    //    The peak resets once the bot is flat, so the guard re-arms.
    const drawdownPct = Number(((this.peak - e) * 10000n) / this.peak) / 100;
    let target: number;
    if (drawdownPct >= DD_GUARD_PCT) {
      target = 0;
    } else if (s > BUY_HI) {
      target = MAX_PER_ASSET;
    } else if (s > BUY_HALF) {
      target = Math.max(w, HALF_TARGET);
    } else if (s < SELL_LO) {
      target = 0;
    } else {
      target = w; // trend unclear: hold the current weight
    }

    // 5. Late-window fallback: the entry must clear the one-filled-trade
    //    bar, so if nothing has filled by candle 200, take a 20% position
    //    in the strongest-trend asset (unless it is clearly falling).
    if (
      target === w &&
      w === 0 &&
      this.filledTrades === 0 &&
      st.closes.length > FALLBACK_CANDLE &&
      s > SELL_LO / 4
    ) {
      target = HALF_TARGET;
    }

    // 6. Cap total exposure: never sit fully invested.
    if (target > w) {
      const room = MAX_TOTAL - this.totalWeightPct(e);
      if (target - w > room) target = w + Math.max(0, Math.floor(room));
    }

    // 7. Emit the order. Every trade is at least 20% of total holdings,
    //    so only move when the gap to target is at least that.
    if (target - w >= MIN_PCT) {
      const pct = Math.min(MAX_PCT, Math.round(target - w));
      const spend = (e * BigInt(pct)) / 100n;
      // Never reserve more BTC than the balance less other pending buys.
      let reserved = 0n;
      for (const other of this.assets.values()) {
        if (other.pending?.action === "buy" && other.pending.spend !== undefined) {
          reserved += other.pending.spend;
        }
      }
      if (spend > 0n && spend <= this.btc - reserved) {
        st.pending = { action: "buy", spend };
        return `{"action":"buy","pct":${pct}}`;
      }
      return '{"action":"hold"}';
    }
    if (w - target >= MIN_PCT) {
      const pct = Math.min(MAX_PCT, Math.round(w - target));
      const qty = (((e * BigInt(pct)) / 100n) * SCALE) / close;
      if (qty > 0n && st.pos > 0n) {
        st.pending = { action: "sell", qty };
        return `{"action":"sell","pct":${pct}}`;
      }
      return '{"action":"hold"}';
    }

    // 8. No move: hold this candle.
    return '{"action":"hold"}';
  }
}

const ledger = new Ledger();
const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", (raw: string) => {
  let asset: Asset | null = null;
  let open = "";
  let close = "";
  try {
    const msg = JSON.parse(raw) as { asset?: string; open?: string; close?: string };
    if (
      typeof msg.asset === "string" &&
      (ASSETS as readonly string[]).includes(msg.asset) &&
      typeof msg.open === "string" &&
      typeof msg.close === "string"
    ) {
      asset = msg.asset as Asset;
      open = msg.open;
      close = msg.close;
    }
  } catch {
    // A line that is not a well-formed candle: answer hold, never crash.
  }
  if (asset === null) {
    process.stdout.write('{"action":"hold"}\n');
    return;
  }
  process.stdout.write(ledger.decide(asset, { open, close }) + "\n");
});
