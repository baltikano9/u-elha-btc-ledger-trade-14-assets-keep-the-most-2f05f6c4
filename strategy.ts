// Patient Momentum, One Shot: the strategy state machine.
//
// The bot watches ETH, SOL and RAY (all quoted in BTC), takes at most one position in the whole window and closes it
// at most once. Every 15-minute step costs nothing to hold through; every trade costs 0.3%, so the design is to
// trade as little as possible: observe, buy the confirmed momentum leader once, then hold until an exit fires.

export type Decision = { action: "hold" } | { action: "buy"; pct: number } | { action: "sell"; pct: number };

export const STEP_MS = 900_000;

const ASSETS = ["ETH", "SOL", "RAY"];
const HOLD: Decision = { action: "hold" };

const OBSERVE_STEPS = 16; // no trades in the first 4 hours
const FALLBACK_STEP = 240; // no entry by here: take the small eligibility position
const ENTRY_PCT = 80; // 80% in the leader, 20% stays in BTC to damp drawdown
const FALLBACK_PCT = 20;
const MIN_ENTRY_MOM = 0.005; // 16-step momentum must be at least +0.5%
const MIN_SHORT_MOM = -0.005; // 4-step momentum must be above -0.5%
const HARD_STOP = 0.04; // sell when close is 4% under the fill price
const TRAIL_ARM = 0.03; // trailing stop arms once a close is +3% over the fill price
const TRAIL_GAP = 0.025; // then sells 2.5% under the highest close since entry
const MOM_BREAK = -0.015; // or when 16-step momentum falls under -1.5%

type Point = { step: number; close: number };

export class Strategy {
  private t0: number | null = null;
  private history = new Map<string, Point[]>();

  // Position life cycle: idle -> pendingBuy -> holding -> pendingSell -> done.
  private phase: "idle" | "pendingBuy" | "holding" | "pendingSell" | "done" = "idle";
  private asset = "";
  private orderStep = -1;
  private entryPrice = 0;
  private highestClose = 0;
  private fallback = false; // whether the position is the 20% eligibility buy

  decide(asset: string, t: number, open: number, close: number): Decision {
    // A line we cannot read is answered with hold and never enters the history.
    if (!ASSETS.includes(asset) || !Number.isFinite(t) || !(open > 0) || !(close > 0)) return HOLD;
    if (this.t0 === null) this.t0 = t;
    const step = Math.round((t - this.t0) / STEP_MS);
    this.record(asset, step, close);

    // Resolve a pending order on the held asset's next line. The harness fills it at this candle's open only when this
    // candle is the very next step; if the asset skipped a step, the order was rejected and nothing changed hands.
    if (asset === this.asset && this.phase === "pendingBuy") {
      if (step === this.orderStep + 1) {
        this.phase = "holding";
        this.entryPrice = open; // our fill price
        this.highestClose = close;
      } else {
        this.phase = "idle"; // rejected buy: still flat, free to enter again
      }
    } else if (asset === this.asset && this.phase === "pendingSell") {
      // A filled sell ends the game: never re-enter. A rejected one leaves us holding, so the exit is checked again.
      this.phase = step === this.orderStep + 1 ? "done" : "holding";
    }

    if (this.phase === "holding" && asset === this.asset) {
      if (close > this.highestClose) this.highestClose = close;
      if (this.shouldExit(asset, close)) {
        this.phase = "pendingSell";
        this.orderStep = step;
        return { action: "sell", pct: 100 }; // sell 100: the whole position, whatever its size now
      }
      return HOLD;
    }

    if (this.phase !== "idle") return HOLD;
    if (step < OBSERVE_STEPS) return HOLD; // observe first: 4 hours of hold

    if (step < FALLBACK_STEP) {
      // Primary entry: this asset leads on 16-step momentum (all three measured, so no asset wins by default), the
      // momentum is at least +0.5%, and its 4-step momentum shows it is not crashing right now.
      const mom16 = this.momentum(asset, 16);
      const mom4 = this.momentum(asset, 4);
      if (mom16 !== null && mom4 !== null && this.leader(16, true) === asset && mom16 >= MIN_ENTRY_MOM && mom4 > MIN_SHORT_MOM) {
        return this.buy(asset, step, ENTRY_PCT);
      }
      return HOLD;
    }

    // Fallback: a bot with no filled trade wins nothing, so buy a small 20% of the 32-step leader, whatever the sign.
    // When no asset has 32 steps of history yet (a very gappy window), the current asset will do.
    const lead = this.leader(32, false);
    if (lead === asset || lead === null) return this.buy(asset, step, FALLBACK_PCT);
    return HOLD;
  }

  private buy(asset: string, step: number, pct: number): Decision {
    this.phase = "pendingBuy";
    this.asset = asset;
    this.orderStep = step;
    this.fallback = pct === FALLBACK_PCT;
    return { action: "buy", pct };
  }

  private shouldExit(asset: string, close: number): boolean {
    if (close <= this.entryPrice * (1 - HARD_STOP)) return true; // hard stop caps the drawdown
    const armed = this.highestClose >= this.entryPrice * (1 + TRAIL_ARM);
    if (armed && close <= this.highestClose * (1 - TRAIL_GAP)) return true; // trailing stop locks in a winner
    // The trend-break exit guards the momentum entry only. The fallback position was bought whatever the sign of its
    // momentum, so selling it on momentum would just pay a second 0.3% fee for nothing.
    if (this.fallback) return false;
    const mom16 = this.momentum(asset, 16);
    return mom16 !== null && mom16 < MOM_BREAK; // the trend is broken
  }

  private record(asset: string, step: number, close: number): void {
    let points = this.history.get(asset);
    if (points === undefined) {
      points = [];
      this.history.set(asset, points);
    }
    points.push({ step, close });
  }

  // close / close n steps ago - 1, measured from the asset's latest close.
  private momentum(asset: string, n: number): number | null {
    const points = this.history.get(asset);
    if (points === undefined || points.length === 0) return null;
    const last = points[points.length - 1];
    const target = last.step - n;
    for (let i = points.length - 1; i >= 0; i--) {
      if (points[i].step <= target) return last.close / points[i].close - 1;
    }
    return null;
  }

  // The asset with the strongest n-step momentum. With requireAll, any asset not yet measurable means no leader.
  // Ties go to the earlier asset in ETH, SOL, RAY order, so the answer is deterministic.
  private leader(n: number, requireAll: boolean): string | null {
    let best: string | null = null;
    let bestMom = -Infinity;
    for (const name of ASSETS) {
      const m = this.momentum(name, n);
      if (m === null) {
        if (requireAll) return null;
        continue;
      }
      if (m > bestMom) {
        bestMom = m;
        best = name;
      }
    }
    return best;
  }
}
