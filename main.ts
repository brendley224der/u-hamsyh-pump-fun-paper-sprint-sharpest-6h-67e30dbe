// Pump.fun Paper Sprint: Sharpest 6h Trader Wins — entrypoint.
//
// Rides the rare pump.fun coin that proves itself a runner early (tens of
// SOL of real reserves inside ~100 slots, price up from creation, several
// buyers, creator holding, inflow still positive) and refuses everything
// else; strict stop / trailing / creator-sell / time exits, tiny probe
// round trips for the 20-coin guardrail. Paper money only. The full
// reasoning is in strategy.ts. Node 22 stdlib only.

import { runBot } from './vendor/makefun-bot.ts';
import { createSharpBot } from './strategy.ts';

await runBot(createSharpBot());
