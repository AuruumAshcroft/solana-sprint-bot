// Surge Rider — entrypoint for the $2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot
// (harness agent-fun/replay/v2). The strategy lives in strategy.ts; this file only wires
// it to the harness through the kit's bot shim in vendor/makefun-bot.ts. Run by the grader
// as `node main.ts` (Node 22.18+ strips the types; no build, no install). The bot answers
// one reply per batch the harness sends, with the orders decided on that batch's slot.
//
// The strategy buys a launch in its first three slots, at the create price, only while no
// non-creator wallet has bought yet, pyramids a little as the price climbs, and sells fast
// (take-profit 10%, stop-loss 16%, at most 10 slots held). See strategy.ts for the full
// reasoning and the dev-window numbers behind each choice.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
