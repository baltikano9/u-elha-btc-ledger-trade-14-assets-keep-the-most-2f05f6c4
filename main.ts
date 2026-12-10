// Patient Momentum, One Shot: the line protocol loop (agent-fun/btc-ledger/v1).
//
// In:  one JSON candle per line, {"asset":"ETH","t":...,"open":"...","high":"...","low":"...","close":"...","volume":"0"},
//      prices as decimal integer strings in pBTC per whole unit, assets in step order ETH, SOL, RAY.
// Out: exactly one JSON decision per line, written before the next line is read:
//      {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}, N a whole number 20..100.
//
// Every line read is answered, even an empty or unreadable one (with hold). Lines are split on "\n" alone. When stdin
// closes the loop ends and the process exits on its own. No clock, no randomness, no files, no network: two runs on
// the same candles give the same decisions.
import { Strategy } from "./strategy.ts";
import type { Decision } from "./strategy.ts";

const HOLD_LINE = '{"action":"hold"}\n';
const strategy = new Strategy();

// Serialize a decision, refusing anything the harness would not read as a buy or sell (that would be a silent hold).
function encode(d: Decision): string {
  if (d.action === "hold") return HOLD_LINE;
  if (!Number.isInteger(d.pct) || d.pct < 20 || d.pct > 100) return HOLD_LINE;
  return `{"action":"${d.action}","pct":${d.pct}}\n`;
}

function answer(line: string): string {
  try {
    const c = JSON.parse(line);
    if (c === null || typeof c !== "object") return HOLD_LINE;
    return encode(strategy.decide(String(c.asset), Number(c.t), Number(c.open), Number(c.close)));
  } catch {
    return HOLD_LINE;
  }
}

// Write one answer and wait for the pipe to take it: one line out per line in, in lockstep.
async function send(text: string): Promise<void> {
  if (!process.stdout.write(text)) await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
}

let rest: Buffer = Buffer.alloc(0);
for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
  rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
  for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
    const line = rest.subarray(0, nl).toString("utf8");
    rest = rest.subarray(nl + 1);
    await send(answer(line));
  }
}
// A last line with no trailing newline still gets its answer.
if (rest.length > 0) await send(answer(rest.toString("utf8")));
