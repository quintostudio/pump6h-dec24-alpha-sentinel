import type {
  Batch,
  Bot,
  BotState,
  Fill,
  OrderInput,
  Pubkey,
  TradeEventRecord,
} from './vendor/makefun-bot.ts';
import { BPS, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

type Sleeve = 'none' | 'uptrend_pause' | 'whale_flush' | 'pacer';

interface TapeSample {
  slot: number;
  price: number;
  rqSol: number;
  isBuy: boolean;
  quoteSol: number;
}

interface MintState {
  seenCreate: boolean;
  creator: Pubkey | null;
  nets: Map<Pubkey, bigint>;
  tape: TapeSample[];
  entrySlot: number;
  peakPnl: number;
  sleeve: Sleeve;
  pendingSleeve: Sleeve;
  strategyEntries: number;
  pacerUsed: boolean;
  openCostLamports: bigint;
  lastFeeBps: bigint;
}

export interface FlowMarkovConfig {
  upRqMin: number;
  upRqMax: number;
  upNet300Min: number;
  upNet30Min: number;
  upNet30Max: number;
  upBuySlipBps: number;
  upStakeSol: number;
  upTakeProfit: number;
  upStopLoss: number;
  upTimeoutSlots: number;
  flushRqMin: number;
  flushRqMax: number;
  flushNet30Max: number;
  flushNet300Min: number;
  flushBuySlipBps: number;
  flushStakeSol: number;
  flushTakeProfit: number;
  flushStopLoss: number;
  flushTimeoutSlots: number;
  maxCreatorShare: number;
  maxTop10Share: number;
  minHoldersForFilter: number;
  trailArmPnl: number;
  trailFloorPnl: number;
  gradHoldRqSol: number;
  profitGraceSlots: number;
  pacerTargetCoins: number;
  pacerStartSec: number;
  pacerStakeLamports: bigint;
  pacerTimeoutSlots: number;
  ddScaleThreshold: number;
  ddHaltThreshold: number;
}

export const BASE_CONFIG: FlowMarkovConfig = {
  upRqMin: 30.0,
  upRqMax: 45.0,
  upNet300Min: 15.0,
  upNet30Min: -5.0,
  upNet30Max: 1.5,
  upBuySlipBps: 300,
  upStakeSol: 0.45,
  upTakeProfit: 0.60,
  upStopLoss: 0.10,
  upTimeoutSlots: 240,

  flushRqMin: 45.0,
  flushRqMax: 68.0,
  flushNet30Max: -5.0,
  flushNet300Min: 10.0,
  flushBuySlipBps: 0,
  flushStakeSol: 0.35,
  flushTakeProfit: 0.24,
  flushStopLoss: 0.10,
  flushTimeoutSlots: 85,

  maxCreatorShare: 0.65,
  maxTop10Share: 0.98,
  minHoldersForFilter: 10,
  trailArmPnl: 0.42,
  trailFloorPnl: 0.22,

  gradHoldRqSol: 70.0,
  profitGraceSlots: 20,

  pacerTargetCoins: 23,
  pacerStartSec: 9000,
  pacerStakeLamports: 12_500_000n,
  pacerTimeoutSlots: 15,

  ddScaleThreshold: 0.12,
  ddHaltThreshold: 0.25,
};

const QUALIFY_BUY_MIN = 10_000_000n;
const MIN_ORDER_QUOTE = 11_000_000n;
const MAX_TAPE_LEN = 360;

function netSellProceeds(
  tokens: bigint,
  vq: bigint,
  vt: bigint,
  feeBps: bigint,
): bigint {
  if (tokens <= 0n || vt + tokens <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  const fee = (gross * feeBps + BPS - 1n) / BPS;
  return gross > fee ? gross - fee : 0n;
}

function toLamports(sol: number): bigint {
  return BigInt(Math.max(0, Math.floor(sol * 1_000_000_000)));
}

function holderConcentration(ms: MintState): { holders: number; top10Share: number; creatorShare: number } {
  const positives: bigint[] = [];
  let total = 0n;
  for (const bal of ms.nets.values()) {
    if (bal > 0n) {
      positives.push(bal);
      total += bal;
    }
  }
  if (total <= 0n) return { holders: 0, top10Share: 0, creatorShare: 0 };
  positives.sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
  let top10 = 0n;
  const limit = positives.length < 10 ? positives.length : 10;
  for (let i = 0; i < limit; i++) top10 += positives[i]!;
  const creatorBal = ms.creator !== null ? (ms.nets.get(ms.creator) ?? 0n) : 0n;
  const totalNum = Number(total);
  return {
    holders: positives.length,
    top10Share: Number(top10) / totalNum,
    creatorShare: creatorBal > 0n ? Number(creatorBal) / totalNum : 0,
  };
}

export function createFlowMarkovStrategy(overrides: Partial<FlowMarkovConfig> = {}): Bot {
  const cfg: FlowMarkovConfig = { ...BASE_CONFIG, ...overrides };
  const states = new Map<Pubkey, MintState>();
  const qualifiedCoins = new Set<Pubkey>();

  let peakEquity = 10n * LAMPORTS_PER_SOL;
  let startSlot = -1;
  let startTime: number | null = null;
  let lastTime: number | null = null;

  function ensureMint(mint: Pubkey): MintState {
    let ms = states.get(mint);
    if (ms === undefined) {
      ms = {
        seenCreate: false,
        creator: null,
        nets: new Map<Pubkey, bigint>(),
        tape: [],
        entrySlot: -1,
        peakPnl: 0,
        sleeve: 'none',
        pendingSleeve: 'none',
        strategyEntries: 0,
        pacerUsed: false,
        openCostLamports: 0n,
        lastFeeBps: 125n,
      };
      states.set(mint, ms);
    }
    return ms;
  }

  function processFill(state: BotState, fill: Fill): void {
    const ms = states.get(fill.mint);
    if (ms === undefined) return;

    if (fill.side === 'buy') {
      if (fill.status === 'filled') {
        ms.openCostLamports += BigInt(fill.quote_lamports);
        if (ms.entrySlot < 0) {
          ms.entrySlot = fill.slot;
          ms.sleeve = ms.pendingSleeve !== 'none' ? ms.pendingSleeve : 'uptrend_pause';
          if (ms.sleeve === 'pacer') {
            ms.pacerUsed = true;
          } else {
            ms.strategyEntries += 1;
          }
        }
        ms.pendingSleeve = 'none';
      } else if (!state.positions.has(fill.mint)) {
        ms.pendingSleeve = 'none';
      }
      return;
    }

    if (fill.side === 'sell' && fill.status === 'filled' && !state.positions.has(fill.mint)) {
      if (ms.openCostLamports >= QUALIFY_BUY_MIN) {
        qualifiedCoins.add(fill.mint);
      }
      ms.entrySlot = -1;
      ms.peakPnl = 0;
      ms.sleeve = 'none';
      ms.pendingSleeve = 'none';
      ms.openCostLamports = 0n;
    }
  }

  function ingestTrade(ev: TradeEventRecord): void {
    const ms = ensureMint(ev.mint);
    if (ms.creator === null && ev.creator) {
      ms.creator = ev.creator;
    }
    const prevNet = ms.nets.get(ev.user) ?? 0n;
    const tokAmt = BigInt(ev.token_amount);
    ms.nets.set(ev.user, ev.is_buy ? prevNet + tokAmt : prevNet - tokAmt);

    const vq = Number(ev.virtual_quote_reserves) / 1e9;
    const vt = Number(ev.virtual_token_reserves) / 1e6;
    const rqSol = Number(ev.real_quote_reserves) / 1e9;
    const quoteSol = Number(ev.quote_amount) / 1e9;
    const price = vt > 0 ? vq / vt : 0;

    const protoBps = BigInt(ev.fee_basis_points);
    const creatorBps = BigInt(ev.creator_fee_basis_points);
    if (protoBps > 0n) ms.lastFeeBps = protoBps + creatorBps;

    ms.tape.push({
      slot: ev.slot,
      price,
      rqSol,
      isBuy: ev.is_buy,
      quoteSol,
    });
    if (ms.tape.length > MAX_TAPE_LEN) {
      ms.tape.splice(0, ms.tape.length - MAX_TAPE_LEN);
    }
  }

  function elapsedSec(slot: number): number {
    if (startTime !== null && lastTime !== null && lastTime >= startTime) {
      return lastTime - startTime;
    }
    return startSlot >= 0 ? Math.floor((slot - startSlot) * 0.4) : 0;
  }

  return {
    onHello(state: BotState): void {
      peakEquity = BigInt(state.hello.capital.lamports);
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (startSlot < 0) startSlot = slot;

      for (const f of batch.fills) {
        processFill(state, f);
      }

      const activeMints = new Set<Pubkey>();
      for (const ev of batch.events) {
        if (ev.block_time !== null) {
          if (startTime === null) startTime = ev.block_time;
          lastTime = ev.block_time;
        }
        if (ev.event === 'CreateEvent') {
          const ms = ensureMint(ev.mint);
          ms.seenCreate = true;
          ms.creator = ev.creator;
        } else if (ev.event === 'TradeEvent') {
          ingestTrade(ev);
          activeMints.add(ev.mint);
        } else {
          const ms = states.get(ev.mint);
          if (ms !== undefined) {
            if (ms.openCostLamports >= QUALIFY_BUY_MIN) {
              qualifiedCoins.add(ev.mint);
            }
            ms.entrySlot = -1;
            ms.sleeve = 'none';
            ms.pendingSleeve = 'none';
            ms.openCostLamports = 0n;
          }
        }
      }

      // Compute mark-to-market equity and drawdown sizing brake
      let equity = state.cash;
      for (const [mint, pos] of state.positions) {
        const curve = state.curves.get(mint);
        if (curve === undefined) continue;
        const ms = states.get(mint);
        const feeBps = ms !== undefined ? ms.lastFeeBps : 125n;
        equity += netSellProceeds(
          pos.token_amount,
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
          feeBps,
        );
      }
      if (equity > peakEquity) peakEquity = equity;
      const drawdown = peakEquity > 0n ? Number(peakEquity - equity) / Number(peakEquity) : 0;
      const riskMult =
        drawdown >= cfg.ddHaltThreshold ? 0 : drawdown >= cfg.ddScaleThreshold ? 0.55 : 1.0;

      const orders: OrderInput[] = [];
      const batchCap = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();
      const busyMints = new Set<Pubkey>();
      for (const p of state.pending.values()) busyMints.add(p.order.mint);

      // Phase 1: deterministic exits
      for (const [mint, pos] of state.positions) {
        if (orders.length >= batchCap) break;
        if (busyMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const ms = states.get(mint);
        if (ms === undefined) continue;

        const heldSlots = ms.entrySlot >= 0 ? slot - ms.entrySlot : 0;
        const markVal = netSellProceeds(
          pos.token_amount,
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
          ms.lastFeeBps,
        );
        const cost = pos.cost_lamports > 0n ? pos.cost_lamports : 1n;
        const pnlRatio = Number(markVal - cost) / Number(cost);
        if (pnlRatio > ms.peakPnl) ms.peakPnl = pnlRatio;
        const rqSol = Number(curve.real_quote_reserves) / 1e9;

        if (ms.sleeve === 'pacer') {
          if (pnlRatio >= 0.06) {
            orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 0 });
            busyMints.add(mint);
          } else if (pnlRatio <= -0.08 || heldSlots >= cfg.pacerTimeoutSlots) {
            orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 3000 });
            busyMints.add(mint);
          }
          continue;
        }

        const isFlush = ms.sleeve === 'whale_flush';
        const tp = isFlush ? cfg.flushTakeProfit : cfg.upTakeProfit;
        const sl = isFlush ? cfg.flushStopLoss : cfg.upStopLoss;
        const maxHold = isFlush ? cfg.flushTimeoutSlots : cfg.upTimeoutSlots;
        const ridingGrad = rqSol >= cfg.gradHoldRqSol;

        if (pnlRatio <= -sl) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 3000 });
          busyMints.add(mint);
          continue;
        }
        if (!ridingGrad && pnlRatio >= tp) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 0 });
          busyMints.add(mint);
          continue;
        }
        if (!ridingGrad && !isFlush && ms.peakPnl >= cfg.trailArmPnl && pnlRatio <= cfg.trailFloorPnl) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 200 });
          busyMints.add(mint);
          continue;
        }
        if (!ridingGrad && heldSlots >= maxHold) {
          const slip = pnlRatio > 0 && heldSlots < maxHold + cfg.profitGraceSlots ? 0 : 2500;
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: slip });
          busyMints.add(mint);
          continue;
        }
      }

      // Phase 2: deterministic entries (Flow-Guarded Markov sleeves + adaptive 6h pacer)
      let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
      let cashFree = state.freeCashLamports();
      if (slotsFree <= 0 || cashFree < MIN_ORDER_QUOTE + txFee * 2n) return orders;

      const elapsed = elapsedSec(slot);
      const needPacer =
        elapsed >= cfg.pacerStartSec &&
        qualifiedCoins.size < cfg.pacerTargetCoins &&
        slotsFree >= 2;

      for (const mint of activeMints) {
        if (slotsFree <= 0 || orders.length >= batchCap) break;
        if (state.positions.has(mint) || busyMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const ms = states.get(mint);
        if (ms === undefined || ms.tape.length < 4) continue;

        const latest = ms.tape[ms.tape.length - 1]!;
        const rq = latest.rqSol;

        let net30 = 0;
        let net300 = 0;
        for (let i = ms.tape.length - 1; i >= 0; i--) {
          const item = ms.tape[i]!;
          const age = slot - item.slot;
          if (age <= 30) net30 += item.isBuy ? item.quoteSol : -item.quoteSol;
          if (age <= 300) net300 += item.isBuy ? item.quoteSol : -item.quoteSol;
          if (age > 300) break;
        }

        let sleeve: Sleeve = 'none';
        let desiredLamports = 0n;
        let buySlip = 300;

        if (riskMult > 0 && ms.strategyEntries < 1) {
          const isUpCell =
            rq >= cfg.upRqMin &&
            rq <= cfg.upRqMax &&
            net300 >= cfg.upNet300Min &&
            net30 >= cfg.upNet30Min &&
            net30 <= cfg.upNet30Max &&
            latest.isBuy;
          const isFlushCell =
            !isUpCell &&
            rq >= cfg.flushRqMin &&
            rq <= cfg.flushRqMax &&
            net30 <= cfg.flushNet30Max &&
            net300 >= cfg.flushNet300Min;

          if (isUpCell || isFlushCell) {
            const conc = holderConcentration(ms);
            const concOk =
              !ms.seenCreate ||
              conc.holders < cfg.minHoldersForFilter ||
              (conc.creatorShare <= cfg.maxCreatorShare && conc.top10Share <= cfg.maxTop10Share);
            if (concOk) {
              if (isUpCell) {
                sleeve = 'uptrend_pause';
                desiredLamports = toLamports(cfg.upStakeSol * riskMult);
                buySlip = cfg.upBuySlipBps;
              } else {
                sleeve = 'whale_flush';
                desiredLamports = toLamports(cfg.flushStakeSol * riskMult);
                buySlip = cfg.flushBuySlipBps;
              }
            }
          }
        }

        if (
          sleeve === 'none' &&
          needPacer &&
          !qualifiedCoins.has(mint) &&
          !ms.pacerUsed &&
          rq >= 2.0 &&
          rq <= 28.0 &&
          latest.isBuy
        ) {
          sleeve = 'pacer';
          desiredLamports = cfg.pacerStakeLamports;
          buySlip = 300;
        }

        if (sleeve === 'none') continue;
        const maxBuy = (state.maxBuyLamports(mint) * 98n) / 100n;
        let spend = maxBuy < desiredLamports ? maxBuy : desiredLamports;
        const cashLimit = cashFree - txFee * 2n;
        if (spend > cashLimit) spend = cashLimit;
        if (spend < MIN_ORDER_QUOTE) continue;

        ms.pendingSleeve = sleeve;
        orders.push({ side: 'buy', mint, quote_lamports: spend, max_slippage_bps: buySlip });
        busyMints.add(mint);
        slotsFree -= 1;
        cashFree -= spend + txFee;
      }

      return orders;
    },
  };
}
