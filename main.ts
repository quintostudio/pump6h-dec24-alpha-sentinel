import { runBot } from './vendor/makefun-bot.ts';
import { createFlowMarkovStrategy } from './strategy.ts';

await runBot(createFlowMarkovStrategy());
