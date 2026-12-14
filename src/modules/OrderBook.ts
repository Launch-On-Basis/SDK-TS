import { type Address, formatUnits, getAddress, isAddressEqual, zeroAddress } from 'viem';
import { ERC20Abi, MainTokenAbi, SwapAbi, TaxesAbi, TrancheMarketAbi, TrancheMarketPrivateAbi } from '../abis';
import { isZeroAddress } from '../config/addresses';
import type { HostKind, HostRef } from './MarketReader';
import { BaseModule, type TxResult } from '../core/BaseModule';
import { ValidationError } from '../core/errors';
import { BasisContractError, rpcErrorKind } from '../core/revert';
import { addMissingEventWarning } from '../core/events';
import { isAssetPaused, pairAssetPaused } from '../core/loans';
import { type AmountOf, amountOf } from '../core/amounts';
import { multicall, type MulticallRead } from '../core/multicall';
import { optionKeys, optsOf } from '../core/opts';
import { type Amount, maxWithSlippage, optUint, parseAmount, toAddress, toAmount, toBool, toUint } from '../core/units';
import { parseBookPrice, PRICE_ONE } from '../core/marketBook';

/** Order reads per batch in `getMarketOrders`. */
const READ_BATCH = 50;
/** A sweep spends its rest on the pool only above this (raw pair asset: fill dust). */
const AMM_DUST = 255n;
/** Sell orders one sweep takes at most (about 360k gas each on the full fee path; the contract sets no limit). */
export const MAX_SWEEP_ORDERS = 25;
/** Headroom on a buy offer's escrow approval, bps of its price: the fee rate can move between the quote and the send. */
const ESCROW_HEADROOM_BPS = 100n;

/** A market host: `'public'` (`addresses.tranche`), `'private'` (`addresses.tranchePrivate`) or a host address. */

/**
 * A null option (or null options) is left out, as None in PY: the default applies. Every method below takes `opts` null;
 * an `opts` that is not an options object (a positional `'public'`, a bigint) is `ValidationError('options')`, before any read.
 */
export interface HostOptions {
  /** The market's host. Omit (or null) to detect it. */
  host?: HostRef | null;
}
const HOST_KEYS = optionKeys<HostOptions>({ host: true });

/** A resolved host: its address, kind and ABI. */
interface Host {
  address: Address;
  kind: HostKind;
  contract: 'TrancheMarket' | 'TrancheMarketPrivate';
}

/** An order on a market's book. */
export interface MarketOrder {
  orderId: bigint;
  market: Address;
  host: Address;
  hostKind: HostKind;
  seller: Address;
  outcomeId: number;
  /** Shares still for sale (raw, 18 decimals). */
  amount: bigint;
  /** Shares listed originally (raw, 18 decimals). */
  totalAmount: bigint;
  /** Shares already filled (`totalAmount - amount`; a cancelled order keeps its unfilled remainder in `amount`). */
  filled: bigint;
  /**
   * Limit price: whole pair-asset units per share, scaled by 1e18 (1e18 = one pair asset per share). 0 = fills at the
   * live share price of the moment (`getSharePrice`).
   */
  pricePerShare: bigint;
  /** `pricePerShare` as a decimal string of the pair asset per share ("2.5"); "market" for a market-priced order. */
  price: string;
  isMarketPrice: boolean;
  /** Not cancelled and not fully filled. Orders on a resolved market stay "active" but can no longer be filled. */
  active: boolean;
}

/**
 * `getBuyOrderCost`: what filling `fill` shares costs `buyer`, in the market's pair asset. On the book the buyer pays
 * the fee, always; the seller receives the whole price.
 */
export interface BuyOrderCost {
  /** The fill's base price (before the fee). */
  baseCost: Amount;
  /** The buyer's fee on top of the price. */
  buyerTax: Amount;
  /** What the buyer pays (the price + the buyer's fee): `buyOrder`'s `maxCost` is derived from this. */
  totalCostToBuyer: Amount;
  /** What the seller receives: the whole price (a seller who minted sets may also earn back part of the buyer's fee). */
  netToSeller: Amount;
}

/** `getSharePrice`: the book's price cap of an outcome now. */
export interface BookPrice {
  /**
   * The highest price a listed share can be bought at now, pair asset per share (1e18 scale): the pool's live price
   * while betting on the outcome is open; once it has closed, 99% of the most one share can be paid. 0 while nothing can
   * fill (a resolved market, a possible void, a closed outcome nobody holds).
   */
  price: bigint;
  /**
   * Betting on the outcome has closed (its close, a live proposal, a first panel vote, the result): market-priced
   * listings no longer fill, and a new listing needs a price.
   */
  closed: boolean;
}

/** A buy offer: shares wanted at a price, its money locked in the market host (`getBuyOffers`). */
export interface BuyOffer {
  offerId: bigint;
  market: Address;
  host: Address;
  hostKind: HostKind;
  buyer: Address;
  outcomeId: number;
  /** Shares still wanted (raw, 18 decimals). */
  amount: bigint;
  /** The price offered: pair asset per share, scaled by 1e18. */
  pricePerShare: bigint;
  /** `pricePerShare` as a decimal string of the pair asset per share ("0.42"). */
  price: string;
  /** Still taking sales. */
  active: boolean;
  /** The money still locked (raw pair asset: the price of what is left, plus the buyer's fee). */
  escrow: bigint;
  /** Money its buyer can take back now with `cancelBuyOffer` (an open offer, or a done one whose refund was refused). */
  refundable: boolean;
}

export interface GetBuyOffersOptions extends HostOptions {
  /** Only offers still taking sales (default false). */
  activeOnly?: boolean | null;
  /** Only offers on this outcome. */
  outcome?: number | null;
  /** Only this wallet's offers. */
  buyer?: Address | null;
}
const GET_BUY_OFFERS_KEYS = optionKeys<GetBuyOffersOptions>({ host: true, activeOnly: true, outcome: true, buyer: true });

export interface PlaceBuyOfferResult extends TxResult {
  /** The new offer's id (`BuyOfferCreated`; null when the event is missing). */
  offerId: bigint | null;
  /** Shares wanted (raw, 18 decimals). */
  amount: bigint;
  /** The price sent: pair asset per share, scaled by 1e18. */
  pricePerShare: bigint;
  /** The money locked: the price of the shares plus your fee (`BuyOfferCreated.escrow`; the quote when the event is missing). */
  escrow: Amount;
}

export interface CancelBuyOfferResult extends TxResult {
  offerId: bigint;
  /** What came back (`BuyOfferClosed.refund`; null when the event is missing). */
  refund: Amount | null;
}

/**
 * An offer against outcomes on a public market (`getAgainstOffers`): it buys a payout of `units` market tokens if any
 * outcome in `outcomes` wins, its money locked in the market host.
 */
export interface AgainstOffer {
  offerId: bigint;
  market: Address;
  host: Address;
  buyer: Address;
  /** The outcomes it pays on: every outcome but the ones it is against. */
  outcomes: number[];
  /** Payout still wanted (raw market tokens, 18 decimals). */
  units: bigint;
  /** The price offered: pair asset per unit of payout, scaled by 1e18. */
  pricePerUnit: bigint;
  /** `pricePerUnit` as a decimal string of the pair asset per unit ("0.42"). */
  price: string;
  /** Still taking sales. */
  active: boolean;
  /** The money still locked (raw pair asset). */
  escrow: bigint;
  /** Money its buyer can take back now with `cancelAgainstOffer` (an open offer, or a done one whose refund was refused). */
  refundable: boolean;
}

export interface GetAgainstOffersOptions {
  /** Only offers still taking sales (default false). */
  activeOnly?: boolean | null;
  /** Only this wallet's offers. */
  buyer?: Address | null;
}
const GET_AGAINST_OFFERS_KEYS = optionKeys<GetAgainstOffersOptions>({ activeOnly: true, buyer: true });

export interface CancelAgainstOfferResult extends TxResult {
  offerId: bigint;
  /** What came back (read from the cancel's event; null when the event is missing). */
  refund: Amount | null;
}

/** One change of `repriceOrders`: a sell order of yours and its new price. */
export interface RepriceChange {
  orderId: bigint | number;
  /** The new price, pair asset per share: a number/string like 0.42, or a bigint scaled by 1e18. Never 0. */
  pricePerShare: number | string | bigint;
}

/** Why `repriceOrders` passed an order over (it keeps its old price). */
export type RepricePassedReason = 'inactive' | 'order too small' | 'changed meanwhile';

export interface RepriceOrdersResult extends TxResult {
  /** The orders that took their new price (`OrderRepriced`), in log order. */
  repriced: { orderId: bigint; pricePerShare: bigint }[];
  /**
   * The orders sent that kept their old price: filled or cancelled ('inactive'), what is left of them worth under one
   * unit of the market's main at the new price ('order too small': cancel that one instead), or one that changed after
   * the reads ('changed meanwhile'). A reprice that passes some over is a result, not an error.
   */
  passedOver: { orderId: bigint; reason: RepricePassedReason }[];
}

/** `getBuyOrderAmountsOut`: how many shares `budget` fills on one order, as `buyer`. */
export interface BuyOrderAmountsOut {
  /**
   * Shares filled (raw, 18 decimals); 0 for a filled or cancelled order, for the buyer's own order, for an order priced
   * above the live share price, and when the fill would be worth less than 1 raw unit.
   */
  fill: bigint;
  baseCost: Amount;
  buyerTax: Amount;
  totalCostToBuyer: Amount;
}

export interface BuyOrderOptions extends HostOptions {
  /**
   * Explicit ceiling on what the buyer pays (raw pair asset, your fee included), never 0 (a fraction, a string or 0:
   * `ValidationError('maxCost')`, checked before any read). Omit to derive it from `getBuyOrderCost`.
   */
  maxCost?: bigint;
  /** Slippage over the quoted cost, bps (default `client.slippageBps.trade`). */
  slippageBps?: number;
}
const BUY_ORDER_KEYS = optionKeys<BuyOrderOptions>({ host: true, maxCost: true, slippageBps: true });

export interface BuyOrdersOptions extends HostOptions {
  /** Explicit minimum shares gained on `outcome` (raw, 18 decimals). Omit to derive it from the order quotes. Never 0. */
  minShares?: bigint;
  /** Slippage under the quoted shares, bps (default `client.slippageBps.trade`). */
  slippageBps?: number;
  /**
   * Spend what the orders leave on the AMM (`inputToken` = the market's pair asset). The AMM bet rules (`checkBuy`)
   * apply when that rest is above fill dust (255 raw), as on chain. Default false: orders only, the unspent budget
   * stays with the buyer. A real boolean (anything else: `ValidationError('amm')`).
   */
  amm?: boolean;
}
const BUY_ORDERS_KEYS = optionKeys<BuyOrdersOptions>({ host: true, minShares: true, slippageBps: true, amm: true });

export interface GetMarketOrdersOptions extends HostOptions {
  /** Only orders that are still active (default false). */
  activeOnly?: boolean;
  /** Only orders on this outcome. */
  outcome?: number;
}
const GET_MARKET_ORDERS_KEYS = optionKeys<GetMarketOrdersOptions>({ host: true, activeOnly: true, outcome: true });

export interface ListOrderResult extends TxResult {
  /** Id of the new order (from its `OrderCreated` event; null when the event is missing). */
  orderId: bigint | null;
  /** Shares listed (raw, 18 decimals). */
  amount: bigint;
  /** The limit price sent: pair asset per share, scaled by 1e18 (0 = market price). */
  pricePerShare: bigint;
}

export interface CancelOrderResult extends TxResult {
  orderId: bigint;
  /** True when `OrderCancelled` is in the logs (null when the event is missing). */
  cancelled: boolean | null;
}

/** One fill, from `OrderFilled`. Shares raw (18 decimals); money as `Amount` in the market's pair asset. */
export interface OrderFill {
  orderId: bigint;
  seller: Address;
  outcomeId: number;
  /** Shares bought. */
  amount: bigint;
  /** The fill's base price, before the fee. */
  cost: Amount;
  /** What the buyer paid: the price plus the buyer's fee. */
  buyerPaid: Amount;
  /** What the seller received: the price, plus any part of the buyer's fee the seller earned back. */
  sellerNet: Amount;
}

/**
 * The AMM leg of a sweep, from `BetFunded` (+ `SharesTraded` when it bet). A rest that converts below the minimum bet
 * mints no shares: its market tokens go back to the buyer (`shares` 0, `fee` 0, `returnedTokens` = `tokens`).
 */
export interface AmmLeg {
  /** Shares minted (raw, 18 decimals); 0 when the rest was too small to bet. */
  shares: bigint;
  /** Market tokens the rest converted to, before the bet fee (`BetFunded.tokens`; unit `token`, the market token). */
  tokens: Amount;
  /** Bet fee in market tokens (0 when no bet was made). */
  fee: Amount;
  /** Pair asset spent on the leg (`BetFunded.paid`). */
  paid: Amount;
  /** Market tokens sent back to the buyer because they were below the minimum bet (0 when the leg bet). */
  returnedTokens: Amount;
}

export interface BuyOrderResult extends TxResult {
  /** The minted fill (`OrderFilled`; null when the event is missing). */
  fill: OrderFill | null;
  /** The maxCost sent (the market's pair asset). */
  maxCost: Amount;
}

/** An order a sweep left out, and why. */
export interface SkippedOrder {
  orderId: bigint;
  seller: Address;
  /** 'sellerBlocked': the seller can't receive the pair asset right now (the token refuses transfers to that wallet). */
  rule: 'sellerBlocked';
}

export interface BuyOrdersResult extends TxResult {
  /**
   * Orders left out of the sweep because their seller can't be paid in the pair asset right now (the first try's
   * simulation failed on them; the sweep was quoted and sent again without them, and `warnings` says so). Empty
   * otherwise.
   */
  skipped: SkippedOrder[];
  /** The minimum shares sent. */
  minShares: bigint;
  /** Shares the quotes expected (raw, 18 decimals): the orders, plus the AMM leg with `amm` (`estimateSharesOut`). */
  quotedShares: bigint;
  /** Pair asset the quotes expected to spend, the AMM leg included; the unspent budget stays with the buyer. */
  quotedCost: Amount;
  /** Pair asset the orders leave for the AMM leg; 0 orders-only or when only fill dust (<= 255 raw) is left. */
  ammAmount: Amount;
  /** Shares quoted for the AMM leg; 0 when it converts below the minimum bet (the market tokens then go back to the buyer). */
  ammShares: bigint;
  /** The fills made, in order (`OrderFilled`). */
  fills: OrderFill[];
  /** The AMM leg actually run (`BetFunded`, + `SharesTraded` when it bet), else null. */
  amm: AmmLeg | null;
  /** Shares gained on `outcome`: the fills plus the AMM leg (null when the logs show neither). */
  sharesBought: bigint | null;
  /** Pair asset spent: the fills' `buyerPaid` plus the AMM leg's `paid` (null when the logs show neither). */
  spent: Amount | null;
}

type MarketData = {
  marketToken: Address;
  creator: Address;
  ecosystem: Address;
  usdc: Address;
  marketName: string;
  creationTime: bigint;
  endTime: bigint;
  finalOutcome: number;
  resolved: boolean;
  generalPot: bigint;
  totalVirtualReserve: bigint;
  isPrivate: boolean;
};

/**
 * The P2P order book of both prediction-market hosts. Sellers list shares at a price in the market's pair asset
 * (locked, not escrowed); buyers fill at or below the book's price cap (`getSharePrice`) and pay in that pair asset,
 * plus their fee: the buyer pays the fee, always, and a seller receives the whole price. Buyers can also leave buy
 * offers (their money locked in the host) for holders to sell into. Every write syncs to `/api/v1/sync`, which decodes
 * the order events.
 */
export class OrderBookModule extends BaseModule {
  private readonly hostCache = new Map<string, Promise<Host>>();


  /**
   * List `amount` shares of `outcome` for sale: raw bigint (18 decimals) or a human number/string ("2.5" shares). The
   * buyer pays the fee: you receive the whole price.
   * @param pricePerShare the pair asset per share: a number/string like 1.25, or a bigint scaled by 1e18. 0 = follow the
   *   pool's live price (only while betting on the outcome is open: once it has closed a price is needed, rule 'Price
   *   needed', and a market-priced listing stops filling); else 0.001 to 1,000,000. A price above the book's cap lists,
   *   but fills only once the cap reaches it. The listing must be worth at least one unit of the market's main (about
   *   $1 on a $10,000 pool) at its price (a market-priced one at the live price): rule 'order too small'.
   */
  async listOrder(market: Address, outcome: number, amount: bigint | number | string, pricePerShare: number | string | bigint, opts: HostOptions | null = {}): Promise<ListOrderResult> {
    const o = optsOf(opts, HOST_KEYS);
    market = toAddress(market, 'market');
    const host = await this.resolveHost(market, o.host);
    const price = parseBookPrice(pricePerShare);
    const shares = parseAmount(amount, 18, 'amount');
    if (shares === 0n) throw new ValidationError('empty order', 'List at least some shares (amount must be above 0).');
    const md = await this.marketData(host, market);
    if (md.resolved) throw new ValidationError('market resolved', 'This market is resolved. Listings are closed.');
    await this.checkOutcome(host, market, outcome);
    const cap = await this.ceiling(host, market, outcome);
    if (price === 0n && cap.closed) {
      throw new ValidationError('Price needed', `Betting on outcome ${outcome} has closed, so a listing can no longer follow the pool price: give a price.`);
    }
    await this.checkMinOrder(md, shares, price === 0n ? cap.price : price, 'listing');
    const me = this.account;
    const [held, locked] = await Promise.all([
      this.read(host, 'getUserShares', [market, me, outcome]),
      this.read(host, 'sharesLockedInOrders', [market, me, outcome]),
    ]);
    if (held < locked + shares) {
      throw new ValidationError('unlockedShares', `Not enough free shares: you hold ${held}, ${locked} are already listed, ${shares} requested.`);
    }

    const tx = await this.write(host, 'listOrder', [market, outcome, shares, price]);
    const created = this.events(tx, TrancheMarketAbi, 'OrderCreated', host.address).find((e) => isAddressEqual(e.marketToken, market) && isAddressEqual(e.seller, me));
    if (!created) addMissingEventWarning(tx, host.contract, 'OrderCreated', ['orderId']);
    return { ...tx, orderId: created ? created.orderId : null, amount: shares, pricePerShare: price };
  }

  /** Cancel one of the signer's active orders (also allowed while paused or after resolution). */
  async cancelOrder(market: Address, orderId: bigint | number, opts: HostOptions | null = {}): Promise<CancelOrderResult> {
    const o = optsOf(opts, HOST_KEYS);
    market = toAddress(market, 'market');
    const host = await this.resolveHost(market, o.host);
    const id = toUint(orderId, 'orderId');
    const order = await this.readOrder(host, market, id);
    if (!isAddressEqual(order.seller, this.account)) throw new ValidationError('orderSeller', `Order ${id} is not yours.`);
    if (!order.active) throw new ValidationError('orderActive', `Order ${id} is already filled or cancelled.`);
    const tx = await this.write(host, 'cancelOrder', [market, id]);
    const ev = this.events(tx, TrancheMarketAbi, 'OrderCancelled', host.address).find((e) => isAddressEqual(e.marketToken, market) && e.orderId === id);
    if (!ev) addMissingEventWarning(tx, host.contract, 'OrderCancelled', ['cancelled']);
    return { ...tx, orderId: id, cancelled: ev ? true : null };
  }

  /**
   * Fill `fill` shares of one order: raw bigint (18 decimals) or a human number/string. Pays in the market's pair
   * asset (approved to the host): the price plus your fee (the seller receives the whole price). `maxCost` defaults to
   * the quoted `totalCostToBuyer` plus slippage. `fill` in the result is what the tx bought (`OrderFilled`). An order
   * fills at its price only at or under the book's cap (`getSharePrice`); a market-priced order fills at the pool price
   * while betting on its outcome is open and not at all once it has closed (rule 'orderPrice'). On both hosts no order
   * fills while the book is stopped: INVALID proposed or backed by a vote (rule `'Invalid proposed'`). A fill that
   * carries a fee is refused before the approval while the host cannot take fees (`'convert closed'`) or the market's
   * main is on a paused pair (`'pair not active'`). Every fill is refused before the approval while the issuer
   * of the pair asset has paused it (`'pair asset paused'`: the fill is paid in it). When the fill's simulation fails
   * because the seller can't receive the pair asset right now (the token refuses transfers to that wallet), the rule is
   * `'sellerBlocked'`.
   */
  async buyOrder(market: Address, orderId: bigint | number, fill: bigint | number | string, opts: BuyOrderOptions | null = {}): Promise<BuyOrderResult> {
    const o = optsOf(opts, BUY_ORDER_KEYS);
    market = toAddress(market, 'market');
    const maxCostIn = optUint(o.maxCost ?? undefined, 'maxCost');
    if (maxCostIn === 0n) throw new ValidationError('maxCost', 'A zero maxCost is never sent; omit it to derive it from a quote.');
    const host = await this.resolveHost(market, o.host);
    const id = toUint(orderId, 'orderId');
    const amount = parseAmount(fill, 18, 'fill');
    const me = this.account;
    const [md, paused, order] = await Promise.all([
      this.marketData(host, market),
      this.read(host, 'paused', []),
      this.readOrder(host, market, id),
    ]);
    if (paused) throw new ValidationError('host paused', 'Trading is paused on this market host right now.');
    if (md.resolved) throw new ValidationError('market resolved', 'This market is resolved. Trading is closed.');
    await this.checkBookOpen(host, market);
    const block = this.fillBlock(order, me, await this.ceiling(host, market, order.outcomeId));
    if (block) throw block;
    if (amount === 0n || amount > order.amount) {
      throw new ValidationError('fillAmount', `Fill must be above 0 and at most the ${order.amount} shares left on order ${id}.`);
    }
    await this.checkPairUnit(md);

    const quote = await this.quoteFill(host, market, id, amount, me);
    if (quote.baseUsdc === 0n) throw new ValidationError('dust fill', 'That fill is worth less than 1 raw unit of the pair asset. Buy more.');
    const maxCost = maxCostIn ?? maxWithSlippage(quote.totalCostToBuyer, o.slippageBps ?? this.client.slippageBps.trade);
    if (quote.totalCostToBuyer > maxCost) {
      throw new ValidationError('max cost', `The fill costs ${quote.totalCostToBuyer} (raw pair asset), above maxCost ${maxCost}.`);
    }
    const balance = await this.balanceOf(md.usdc, me);
    if (balance < quote.totalCostToBuyer) {
      throw new ValidationError('insufficient balance', `Not enough pair asset: the fill costs ${quote.totalCostToBuyer}, you hold ${balance} (raw).`);
    }
    if (quote.buyerTax > 0n && !(await this.earnBackCovers(host, market, order.seller, quote.buyerTax))) await this.checkFeePath(host, market, md);
    await this.refusePausedPair(md);

    await this.ensureAllowance(md.usdc, host.address, maxCost);
    const pairOf = await this.pairOf(md);
    let tx: TxResult;
    try {
      tx = await this.write(host, 'buyOrder', [market, id, amount, maxCost]);
    } catch (e) {
      if (!(e instanceof BasisContractError)) throw e;
      if ((await this.unpayable(md.usdc, me, host.address, [order])).length) throw sellerBlocked([order], pairOf(0n).symbol);
      throw e;
    }
    const fills = this.fillsOf(tx, host, market, me, pairOf);
    if (!fills.length) addMissingEventWarning(tx, host.contract, 'OrderFilled', ['fill']);
    return { ...tx, fill: fills[0] ?? null, maxCost: pairOf(maxCost) };
  }

  /**
   * Sweep several orders on `outcome` with a pair-asset `budget`: raw bigint or a human number/string in the pair
   * asset's decimals. Orders only by default: the unspent budget stays with the buyer. With `opts.amm` the rest buys
   * the AMM (`inputToken` = the pair asset; the AMM bet rules of `checkBuy` apply when the rest is above fill dust, 255
   * raw: below it no AMM leg runs, and none once betting on the outcome has closed: the rest then stays with the buyer)
   * and the whole budget is approved. `minShares` defaults to the quoted shares (order quotes, + `estimateSharesOut`
   * with `amm`) minus slippage. As on chain, an order the host cannot fill is skipped: another outcome, your own, priced
   * above the book's cap, market-priced after the close, already filled or cancelled. Without `amm`, when that leaves
   * nothing to fill, the first skipped order's rule is thrown (`orderOutcome`, `ownOrder`, `orderPrice`). A sweep with
   * an open order on the outcome is refused while the book is stopped (INVALID proposed or backed by a vote, either
   * host: `'Invalid proposed'`), before the per-order rules. At most 25 orders per sweep (`'orderIds'`). A sweep whose
   * fills carry a fee is refused before the approval while the host cannot take fees (`'convert closed'`) or the
   * market's main is on a paused pair (`'pair not active'`), with or without `amm`; every sweep is refused before the approval while the issuer of the pair asset has
   * paused it (`'pair asset paused'`: the budget is paid in it). When the sweep's simulation fails, the sellers of the
   * orders it would fill are
   * checked: orders whose seller can't receive the pair asset right now (the token refuses transfers to that wallet)
   * are left out, the sweep is quoted and sent once more without them, and they come back in `skipped` with a warning
   * (rule `'sellerBlocked'` when that leaves nothing to fill). The result carries the fills and the AMM leg the tx made.
   * `orderIds`: an array of whole numbers, at least one, none twice (`ValidationError('orderIds')` otherwise, before any
   * read).
   */
  async buyOrders(market: Address, outcome: number, orderIds: readonly (bigint | number)[], budget: bigint | number | string, opts: BuyOrdersOptions | null = {}): Promise<BuyOrdersResult> {
    const options = optsOf(opts, BUY_ORDERS_KEYS);
    const amm = toBool(options.amm ?? undefined, 'amm', false);
    market = toAddress(market, 'market');
    const idsIn: unknown = orderIds;
    if (idsIn == null || (Array.isArray(idsIn) && idsIn.length === 0)) throw new ValidationError('orderIds', 'Pass at least one order id.');
    if (!Array.isArray(idsIn)) throw new ValidationError('orderIds', 'orderIds must be an array of order ids.');
    const ids = idsIn.map((o) => toUint(o, 'orderIds'));
    if (new Set(ids.map(String)).size !== ids.length) throw new ValidationError('orderIds', 'Order ids must not repeat.');
    if (ids.length > MAX_SWEEP_ORDERS) {
      throw new ValidationError('orderIds', `A sweep takes at most ${MAX_SWEEP_ORDERS} orders (one transaction's gas); got ${ids.length}. Split it.`);
    }
    const host = await this.resolveHost(market, options.host);
    const me = this.account;
    const [md, paused] = await Promise.all([this.marketData(host, market), this.read(host, 'paused', [])]);
    const total = parseAmount(budget, (await this.client.mains.tokenMeta(md.usdc)).decimals, 'budget');
    if (total === 0n) throw new ValidationError('budget', 'The budget must be above 0.');
    if (paused) throw new ValidationError('host paused', 'Trading is paused on this market host right now.');
    if (md.resolved) throw new ValidationError('market resolved', 'This market is resolved. Trading is closed.');
    await this.checkOutcome(host, market, outcome);
    await this.checkPairUnit(md);

    const orders = await Promise.all(ids.map((id) => this.readOrder(host, market, id)));
    if (!amm && !orders.some((o) => o.active)) {
      throw new ValidationError('orderActive', 'None of these orders is still available (all filled or cancelled).');
    }
    let plan = await this.planSweep(host, market, outcome, md, orders, total, amm, me, options);
    await this.refusePausedPair(md);

    await this.ensureAllowance(md.usdc, host.address, total);
    const [pairOf, tokensOf] = await Promise.all([this.pairOf(md), amountOf(this.client, market)]);
    const sweep = (p: SweepPlan) => this.write(host, 'buyOrdersAndContract', [market, outcome, p.ids, amm ? md.usdc : zeroAddress, total, p.minShares]);
    let skipped: SkippedOrder[] = [];
    let tx: TxResult;
    try {
      tx = await sweep(plan);
    } catch (e) {
      if (!(e instanceof BasisContractError)) throw e;
      const blocked = await this.unpayable(md.usdc, me, host.address, plan.fillable);
      if (!blocked.length) throw e;
      const symbol = pairOf(0n).symbol;
      const rest = orders.filter((o) => !blocked.some((b) => b.orderId === o.orderId));
      if (!amm && !rest.some((o) => o.active)) throw sellerBlocked(blocked, symbol);
      try {
        plan = await this.planSweep(host, market, outcome, md, rest, total, amm, me, options);
      } catch (e2) {
        if (e2 instanceof ValidationError) throw sellerBlocked(blocked, symbol, e2.message.replace('[basis-sdk] ', ''));
        throw e2;
      }
      skipped = blocked.map((o) => ({ orderId: o.orderId, seller: o.seller, rule: 'sellerBlocked' as const }));
      tx = await sweep(plan);
      tx.warnings.push(
        `${host.contract}.buyOrdersAndContract left out order${blocked.length > 1 ? 's' : ''} ${blocked.map((o) => o.orderId).join(', ')}: ` +
        `the seller can't receive ${symbol} right now (the token refuses transfers to that wallet). See \`skipped\`.`,
      );
    }
    const { minShares, quotedShares, quotedCost, ammAmount, ammShares } = plan;
    const fills = this.fillsOf(tx, host, market, me, pairOf);
    const traded = this.events(tx, TrancheMarketAbi, 'SharesTraded', host.address)
      .find((e) => isAddressEqual(e.marketToken, market) && isAddressEqual(e.buyer, me) && e.outcomeId === outcome);
    const funded = this.events(tx, TrancheMarketAbi, 'BetFunded', host.address)
      .find((e) => isAddressEqual(e.marketToken, market) && isAddressEqual(e.buyer, me));
    const ammLeg: AmmLeg | null = traded
      ? { shares: traded.shares, tokens: tokensOf(funded?.tokens ?? 0n), fee: tokensOf(traded.fee), paid: pairOf(funded?.paid ?? 0n), returnedTokens: tokensOf(0n) }
      : funded ? { shares: 0n, tokens: tokensOf(funded.tokens), fee: tokensOf(0n), paid: pairOf(funded.paid), returnedTokens: tokensOf(funded.tokens) } : null;
    const seen = fills.length > 0 || ammLeg !== null;
    if (!seen) addMissingEventWarning(tx, host.contract, 'OrderFilled/SharesTraded', ['sharesBought', 'spent']);
    const sharesBought = seen ? fills.filter((f) => f.outcomeId === outcome).reduce((t, f) => t + f.amount, ammLeg?.shares ?? 0n) : null;
    const spent = seen ? pairOf(fills.reduce((t, f) => t + f.buyerPaid.raw, ammLeg?.paid.raw ?? 0n)) : null;
    return {
      ...tx, skipped, minShares, quotedShares, quotedCost: pairOf(quotedCost), ammAmount: pairOf(ammAmount), ammShares, fills, amm: ammLeg, sharesBought, spent,
    };
  }

  /**
   * The quotes of a sweep of `orders` (in the order sent) with `total`: the orders the host would fill (`fillable`),
   * the shares and cost they quote, the AMM leg with `amm`, the minimum shares and the balance check. Throws the
   * refusals `buyOrders` documents.
   */
  private async planSweep(
    host: Host, market: Address, outcome: number, md: MarketData, orders: readonly MarketOrder[], total: bigint, amm: boolean,
    me: Address, opts: BuyOrdersOptions,
  ): Promise<SweepPlan> {
    const ids = orders.map((o) => o.orderId);
    const cap = await this.ceiling(host, market, outcome);
    if (orders.some((o) => o.active && o.outcomeId === outcome)) await this.checkBookOpen(host, market);
    let remaining = total;
    let quotedShares = 0n;
    let skipped: ValidationError | null = null;
    const fillable: MarketOrder[] = [];
    /** The fills quoted, as the host makes them: shares and the buyer's fee per order. */
    const fills: { orderId: bigint; seller: Address; fill: bigint; buyerTax: bigint }[] = [];
    for (const o of orders) {
      if (!o.active) continue;
      const block = o.outcomeId !== outcome
        ? new ValidationError('orderOutcome', `Order ${o.orderId} is on outcome ${o.outcomeId}, not ${outcome}.`)
        : this.fillBlock(o, me, cap);
      if (block) {
        skipped ??= block;
        continue;
      }
      const q = await this.quoteBudget(host, market, o.orderId, remaining, me);
      if (q.fill > 0n) {
        quotedShares += q.fill;
        remaining -= q.totalCostToBuyer;
        fillable.push(o);
        fills.push({ orderId: o.orderId, seller: o.seller, fill: q.fill, buyerTax: q.buyerTax });
      }
      if (remaining === 0n) break;
    }
    const feesBySeller = new Map<string, { seller: Address; fee: bigint }>();
    for (const f of fills) {
      if (f.buyerTax === 0n) continue;
      const k = f.seller.toLowerCase();
      feesBySeller.set(k, { seller: f.seller, fee: (feesBySeller.get(k)?.fee ?? 0n) + f.buyerTax });
    }
    for (const { seller, fee } of feesBySeller.values()) {
      if (!(await this.earnBackCovers(host, market, seller, fee))) {
        await this.checkFeePath(host, market, md);
        break;
      }
    }
    if (!amm && quotedShares === 0n && skipped) throw skipped;
    let ammAmount = 0n;
    let ammShares = 0n;
    if (amm && remaining > AMM_DUST && !cap.closed) {
      const markets = host.kind === 'private' ? this.client.privateMarkets : this.client.predictionMarkets;
      if (!isAddressEqual(markets.address, host.address)) {
        throw new ValidationError('host', `An AMM sweep needs the address-book ${host.kind} host (${markets.address}), not ${host.address}.`);
      }
      const chk = await markets.checkBuy(market, outcome, { buyer: me, input: md.usdc });
      if (!chk.canBet) throw new ValidationError(chk.reason!, chk.message!);
      ammAmount = remaining;
      const reader = this.client.marketReader;
      try {
        await reader.quoteBet({ market, outcome, input: md.usdc, amount: remaining, host: host.address, bettor: me });
        const est = await reader.estimateSharesOut(host.address, market, outcome, total, ids, me);
        ammShares = est - quotedShares;
        quotedShares = est;
      } catch (e) {
        if (!(e instanceof ValidationError && e.rule === 'minBet')) throw e;
      }
    }
    if (amm && cap.closed && quotedShares === 0n) {
      throw skipped ?? new ValidationError('Betting closed', `Betting on outcome ${outcome} has closed: only listed shares can be bought, and none of these orders fills now.`);
    }
    const quotedCost = total - remaining + ammAmount;
    const minShares = await this.resolveMin(opts.minShares ?? undefined, opts.slippageBps ?? undefined, async () => quotedShares, 'trade', 'minShares');
    const balance = await this.balanceOf(md.usdc, me);
    if (balance < quotedCost) {
      throw new ValidationError('insufficient balance', `Not enough pair asset: the sweep costs ${quotedCost}, you hold ${balance} (raw).`);
    }
    return { ids, fillable, quotedShares, quotedCost, ammAmount, ammShares, minShares };
  }

  /**
   * The orders of `orders` whose seller can't receive `asset` right now: a 1-unit `transfer` of it from `buyer` to the
   * seller is refused (simulated), while one to `control` (the host) goes through. Only run after a fill failed.
   * A transfer the RPC could not answer counts as payable.
   */
  private async unpayable(asset: Address, buyer: Address, control: Address, orders: readonly MarketOrder[]): Promise<MarketOrder[]> {
    if (!orders.length) return [];
    const canReceive = async (to: Address): Promise<boolean | null> => {
      try {
        const { result } = await this.publicClient.simulateContract({ address: asset, abi: ERC20Abi, functionName: 'transfer', args: [to, 1n], account: buyer });
        return result !== false;
      } catch (e) {
        return rpcErrorKind(e) ? null : false;
      }
    };
    if ((await canReceive(control)) !== true) return [];
    const sellers = [...new Set(orders.map((o) => o.seller.toLowerCase()))];
    const answers = await Promise.all(sellers.map((s) => canReceive(getAddress(s))));
    const blocked = new Set(sellers.filter((_, i) => answers[i] === false));
    return orders.filter((o) => blocked.has(o.seller.toLowerCase()));
  }


  /** One order. An id that was never listed reads as an empty, inactive order. */
  async getOrder(market: Address, orderId: bigint | number, opts: HostOptions | null = {}): Promise<MarketOrder> {
    const o = optsOf(opts, HOST_KEYS);
    market = toAddress(market, 'market');
    const host = await this.resolveHost(market, o.host);
    return this.readOrder(host, market, toUint(orderId, 'orderId'));
  }

  /** Every order listed on a market (ids 0 .. nextOrderId-1), optionally only active ones / one outcome. */
  async getMarketOrders(market: Address, opts: GetMarketOrdersOptions | null = {}): Promise<MarketOrder[]> {
    const o = optsOf(opts, GET_MARKET_ORDERS_KEYS);
    market = toAddress(market, 'market');
    const host = await this.resolveHost(market, o.host);
    const next = await this.read(host, 'nextOrderId', [market]);
    const out: MarketOrder[] = [];
    for (let start = 0n; start < next; start += BigInt(READ_BATCH)) {
      const end = start + BigInt(READ_BATCH) < next ? start + BigInt(READ_BATCH) : next;
      const batch: Promise<MarketOrder>[] = [];
      for (let id = start; id < end; id++) batch.push(this.readOrder(host, market, id));
      out.push(...(await Promise.all(batch)));
    }
    return out.filter((r) => (!o.activeOnly || r.active) && (o.outcome == null || r.outcomeId === o.outcome));
  }

  /**
   * Shares (raw, 18 decimals) of `outcome` that `user` (default: the signer) has locked in active listings. A listing
   * needs held - locked >= amount.
   */
  async getLockedShares(market: Address, outcome: number, user?: Address, opts: HostOptions | null = {}): Promise<bigint> {
    const o = optsOf(opts, HOST_KEYS);
    market = toAddress(market, 'market');
    const who = user == null ? this.account : toAddress(user, 'user');
    const host = await this.resolveHost(market, o.host);
    this.checkOutcomeId(outcome);
    return this.read(host, 'sharesLockedInOrders', [market, who, outcome]);
  }

  /** Shares (raw, 18 decimals) of `outcome` that `user` (default: the signer) can still list: held minus locked. */
  async getFreeShares(market: Address, outcome: number, user?: Address, opts: HostOptions | null = {}): Promise<bigint> {
    const o = optsOf(opts, HOST_KEYS);
    market = toAddress(market, 'market');
    const who = user == null ? this.account : toAddress(user, 'user');
    const host = await this.resolveHost(market, o.host);
    this.checkOutcomeId(outcome);
    const [held, locked] = await Promise.all([
      this.read(host, 'getUserShares', [market, who, outcome]),
      this.read(host, 'sharesLockedInOrders', [market, who, outcome]),
    ]);
    return held > locked ? held - locked : 0n;
  }

  /** The id the next listing on `market` gets (= the number of orders ever listed). */
  async getNextOrderId(market: Address, opts: HostOptions | null = {}): Promise<bigint> {
    const o = optsOf(opts, HOST_KEYS);
    market = toAddress(market, 'market');
    const host = await this.resolveHost(market, o.host);
    return this.read(host, 'nextOrderId', [market]);
  }

  /**
   * Cost of filling `fill` shares (raw bigint, 18 decimals, or a human number/string) of an order, in the market's
   * pair asset, with `buyer`'s fee (default: the signer). The seller receives the whole price (`netToSeller`). A plain
   * cost sum: it does not check that the order can fill (`getBuyOrderAmountsOut` does).
   */
  async getBuyOrderCost(market: Address, orderId: bigint | number, fill: bigint | number | string, buyer?: Address, opts: HostOptions | null = {}): Promise<BuyOrderCost> {
    const o = optsOf(opts, HOST_KEYS);
    market = toAddress(market, 'market');
    const who = buyer == null ? this.client.account : toAddress(buyer, 'buyer');
    const host = await this.resolveHost(market, o.host);
    const q = await this.quoteFill(host, market, toUint(orderId, 'orderId'), parseAmount(fill, 18, 'fill'), who);
    const amt = await this.pairAmounter(host, market);
    return { baseCost: amt(q.baseUsdc), buyerTax: amt(q.buyerTax), totalCostToBuyer: amt(q.totalCostToBuyer), netToSeller: amt(q.netToSeller) };
  }

  /**
   * Shares a pair-asset `budget` (raw bigint, or a human number/string in the pair asset's decimals) fills on one
   * order, at `buyer`'s tax rate (default: the signer). `fill` is 0 when the order can't fill (see
   * `BuyOrderAmountsOut.fill`).
   */
  async getBuyOrderAmountsOut(market: Address, orderId: bigint | number, budget: bigint | number | string, buyer?: Address, opts: HostOptions | null = {}): Promise<BuyOrderAmountsOut> {
    const o = optsOf(opts, HOST_KEYS);
    market = toAddress(market, 'market');
    const who = buyer == null ? this.client.account : toAddress(buyer, 'buyer');
    const host = await this.resolveHost(market, o.host);
    const amt = await this.pairAmounter(host, market);
    const raw = typeof budget === 'bigint' ? toUint(budget, 'budget') : parseAmount(budget, amt(0n).decimals, 'budget');
    const q = await this.quoteBudget(host, market, toUint(orderId, 'orderId'), raw, who);
    return { fill: q.fill, baseCost: amt(q.baseUsdc), buyerTax: amt(q.buyerTax), totalCostToBuyer: amt(q.totalCostToBuyer) };
  }

  /**
   * The book's price cap of `outcome` now (`price`, whole pair-asset units per share, scaled by 1e18) and whether
   * betting on it has closed (`closed`). An order fills only at or below the cap. While betting is open the cap is the
   * pool's live price (a market-priced order fills at it); once it has closed, 99% of the most one share can be paid,
   * and market-priced orders no longer fill. It moves with bets and with the market token's price. 0 while nothing can
   * fill (resolved, a possible void, a closed outcome nobody holds).
   */
  async getSharePrice(market: Address, outcome: number, opts: HostOptions | null = {}): Promise<BookPrice> {
    const o = optsOf(opts, HOST_KEYS);
    market = toAddress(market, 'market');
    const host = await this.resolveHost(market, o.host);
    await this.marketData(host, market);
    await this.checkOutcome(host, market, outcome);
    return this.ceiling(host, market, outcome);
  }

  /**
   * Whether the book trades now on `market`: fills of sell orders and sales into buy offers. False while the host is
   * paused, the market is resolved, or a void is possible (INVALID proposed, or backed by a panel vote). Listing,
   * repricing and cancelling stay open while it is false (not after the result).
   */
  async isBookOpen(market: Address, opts: HostOptions | null = {}): Promise<boolean> {
    const o = optsOf(opts, HOST_KEYS);
    market = toAddress(market, 'market');
    const host = await this.resolveHost(market, o.host);
    return this.read(host, 'bookOpen', [market]);
  }


  /**
   * Leave a buy offer: `amount` shares of `outcome` (raw bigint, 18 decimals, or a human number/string) at
   * `pricePerShare` (pair asset per share: a number/string like 0.42, or a bigint scaled by 1e18; 0.001 to 1,000,000,
   * never 0). Locks the price of the shares plus your fee in the market's pair asset (approved to the host, with a
   * little headroom in case your fee rate moves before it lands); holders sell into it at its price, any time before
   * the result, and what it does not use comes back when it is done or cancelled. It fills only while its price is at
   * or under the book's cap (`getSharePrice`): above it, it waits. Worth at least one unit of the market's main
   * ('order too small'). Refused before the approval: host paused ('host paused'), unknown or resolved market, outcome
   * out of range ('outcome'), the pair asset's decimals ('pair unit'), the balance ('insufficient balance'), a paused
   * pair asset ('pair asset paused'). Both hosts. Nothing refunds an open offer at the result: cancel it to collect.
   */
  async placeBuyOffer(market: Address, outcome: number, amount: bigint | number | string, pricePerShare: number | string | bigint, opts: HostOptions | null = {}): Promise<PlaceBuyOfferResult> {
    const o = optsOf(opts, HOST_KEYS);
    market = toAddress(market, 'market');
    const price = parseBookPrice(pricePerShare, false);
    const shares = parseAmount(amount, 18, 'amount');
    if (shares === 0n) throw new ValidationError('amount', 'Offer to buy at least some shares (amount must be above 0).');
    this.checkOutcomeId(outcome);
    const host = await this.resolveHost(market, o.host);
    const me = this.account;
    const [md, paused] = await Promise.all([this.marketData(host, market), this.read(host, 'paused', [])]);
    if (paused) throw new ValidationError('host paused', 'Trading is paused on this market host right now: no new buy offers.');
    if (md.resolved) throw new ValidationError('market resolved', 'This market is resolved. No new buy offers.');
    await this.checkOutcome(host, market, outcome);
    await this.checkPairUnit(md);
    const base = await this.checkMinOrder(md, shares, price, 'buy offer');
    const rate = BigInt(await this.client.taxes.getTaxRate(market, me));
    const escrow = base + (base * rate) / 10_000n;
    const balance = await this.balanceOf(md.usdc, me);
    if (balance < escrow) {
      throw new ValidationError('insufficient balance', `Not enough pair asset: the offer locks ${escrow} (the price plus your fee), you hold ${balance} (raw).`);
    }
    await this.refusePausedPair(md);
    const withHeadroom = escrow + (base * ESCROW_HEADROOM_BPS) / 10_000n;
    await this.ensureAllowance(md.usdc, host.address, withHeadroom > balance ? balance : withHeadroom);
    const pairOf = await this.pairOf(md);
    const tx = await this.write(host, 'placeBuyOffer', [market, outcome, shares, price]);
    const ev = this.events(tx, TrancheMarketAbi, 'BuyOfferCreated', host.address).find((e) => isAddressEqual(e.marketToken, market) && isAddressEqual(e.buyer, me));
    if (!ev) addMissingEventWarning(tx, host.contract, 'BuyOfferCreated', ['offerId']);
    return { ...tx, offerId: ev ? ev.offerId : null, amount: shares, pricePerShare: price, escrow: pairOf(ev ? ev.escrow : escrow) };
  }

  /**
   * Cancel one of your buy offers and take back what is left of its money, or collect what a finished offer could not
   * refund. Any time: also while paused and after the result. Refused before sending when the offer is not yours (or
   * does not exist) or has nothing left ('offerBuyer' / 'nothing to refund').
   */
  async cancelBuyOffer(market: Address, offerId: bigint | number, opts: HostOptions | null = {}): Promise<CancelBuyOfferResult> {
    const o = optsOf(opts, HOST_KEYS);
    market = toAddress(market, 'market');
    const id = toUint(offerId, 'offerId');
    const host = await this.resolveHost(market, o.host);
    const me = this.account;
    const offer = await this.readBuyOffer(host, market, id);
    if (!isAddressEqual(offer.buyer, me)) throw new ValidationError('offerBuyer', `Buy offer ${id} is not yours (or does not exist).`);
    if (!offer.refundable) throw new ValidationError('nothing to refund', `Buy offer ${id} is closed and has nothing left to return.`);
    const md = await this.marketData(host, market);
    const pairOf = await this.pairOf(md);
    const tx = await this.write(host, 'cancelBuyOffer', [market, id]);
    const evs = this.events(tx, TrancheMarketAbi, 'BuyOfferClosed', host.address).filter((e) => isAddressEqual(e.marketToken, market) && e.offerId === id);
    if (!evs.length) addMissingEventWarning(tx, host.contract, 'BuyOfferClosed', ['refund']);
    return { ...tx, offerId: id, refund: evs.length ? pairOf(evs[evs.length - 1].refund) : null };
  }

  /**
   * Every buy offer on a market (ids 0 .. next-1), optionally only active ones, one outcome, or one buyer. Escrows are
   * raw pair asset. An offer with `refundable` set still holds money its buyer can collect (`cancelBuyOffer`), also
   * after the result.
   */
  async getBuyOffers(market: Address, opts: GetBuyOffersOptions | null = {}): Promise<BuyOffer[]> {
    const o = optsOf(opts, GET_BUY_OFFERS_KEYS);
    market = toAddress(market, 'market');
    const activeOnly = toBool(o.activeOnly ?? undefined, 'activeOnly', false);
    if (o.outcome != null) this.checkOutcomeId(o.outcome);
    const buyer = o.buyer == null ? undefined : toAddress(o.buyer, 'buyer');
    const host = await this.resolveHost(market, o.host);
    const next = await this.read(host, 'nextBuyOfferId', [market]);
    const out: BuyOffer[] = [];
    for (let start = 0n; start < next; start += BigInt(READ_BATCH)) {
      const end = start + BigInt(READ_BATCH) < next ? start + BigInt(READ_BATCH) : next;
      const ids: bigint[] = [];
      for (let id = start; id < end; id++) ids.push(id);
      const rows = await multicall(this.client, ids.map((id): MulticallRead => ({
        address: host.address, abi: TrancheMarketAbi, functionName: 'marketBuyOffers', args: [market, id], contract: host.contract,
      })));
      ids.forEach((id, i) => out.push(buyOfferOf(host, market, id, rows[i] as BuyOfferRow)));
    }
    return out.filter((r) => (!activeOnly || r.active) && (o.outcome == null || r.outcomeId === o.outcome)
      && (!buyer || isAddressEqual(r.buyer, buyer)));
  }

  /**
   * Cancel one of your offers against outcomes (public markets) and take back what is left of its money, or collect
   * what a finished offer could not refund. Any time: also while paused and after the result. Refused before sending
   * when the offer is not yours (or does not exist) or has nothing left ('offerBuyer' / 'nothing to refund').
   * `getClaimables` lists the offers that still hold money.
   */
  async cancelAgainstOffer(market: Address, offerId: bigint | number): Promise<CancelAgainstOfferResult> {
    market = toAddress(market, 'market');
    const id = toUint(offerId, 'offerId');
    const host = this.publicHost();
    const me = this.account;
    const offer = againstOfferOf(host, market, id, await this.read(host, 'marketBundleOffers', [market, id]) as AgainstOfferRow, 0);
    if (!isAddressEqual(offer.buyer, me)) throw new ValidationError('offerBuyer', `Offer against ${id} is not yours (or does not exist).`);
    if (!offer.refundable) throw new ValidationError('nothing to refund', `Offer against ${id} is closed and has nothing left to return.`);
    const md = await this.marketData(host, market);
    const pairOf = await this.pairOf(md);
    const tx = await this.send({ address: host.address, abi: TrancheMarketAbi, functionName: 'cancelBundleOffer', args: [market, id], contract: host.contract });
    const evs = this.events(tx, TrancheMarketAbi, 'BundleOfferClosed', host.address).filter((e) => isAddressEqual(e.marketToken, market) && e.bundleId === id);
    if (!evs.length) addMissingEventWarning(tx, host.contract, 'BundleOfferClosed', ['refund']);
    return { ...tx, offerId: id, refund: evs.length ? pairOf(evs[evs.length - 1].refund) : null };
  }

  /**
   * Every offer against outcomes on a public market (ids 0 .. next-1), optionally only active ones or one buyer's.
   * Escrows are raw pair asset. An offer with `refundable` set still holds money its buyer can collect
   * (`cancelAgainstOffer`), also after the result. None on a private market.
   */
  async getAgainstOffers(market: Address, opts: GetAgainstOffersOptions | null = {}): Promise<AgainstOffer[]> {
    const o = optsOf(opts, GET_AGAINST_OFFERS_KEYS);
    market = toAddress(market, 'market');
    const activeOnly = toBool(o.activeOnly ?? undefined, 'activeOnly', false);
    const buyer = o.buyer == null ? undefined : toAddress(o.buyer, 'buyer');
    const host = this.publicHost();
    const next = await this.read(host, 'nextBundleOfferId', [market]);
    if (next === 0n) return [];
    const n = Number(await this.read(host, 'getNumOutcomes', [market]));
    const out: AgainstOffer[] = [];
    for (let start = 0n; start < next; start += BigInt(READ_BATCH)) {
      const end = start + BigInt(READ_BATCH) < next ? start + BigInt(READ_BATCH) : next;
      const ids: bigint[] = [];
      for (let id = start; id < end; id++) ids.push(id);
      const rows = await multicall(this.client, ids.map((id): MulticallRead => ({
        address: host.address, abi: TrancheMarketAbi, functionName: 'marketBundleOffers', args: [market, id], contract: host.contract,
      })));
      ids.forEach((id, i) => out.push(againstOfferOf(host, market, id, rows[i] as AgainstOfferRow, n)));
    }
    return out.filter((r) => (!activeOnly || r.active) && (!buyer || isAddressEqual(r.buyer, buyer)));
  }

  /**
   * New prices for your sell orders, in one transaction: each `{ orderId, pricePerShare }` (0.001 to 1,000,000 of the
   * pair asset per share, never 0). The shares stay listed and the orders keep their ids. Refused before sending:
   * `changes` not a non-empty array of such objects ('changes'), an order twice ('orderIds'), the market resolved
   * ('market resolved'), an order that is not yours or does not exist ('orderSeller'), and an active market-priced order
   * (it can't be repriced: cancel it and list it again with a price; 'Price needed'). As on chain, an order of yours that
   * was filled or cancelled, or whose rest would be worth under one unit of the market's main at its new price, keeps
   * its old price: the result lists them in `passedOver` (the `OrderRepriced` logs compared with the ids sent). When
   * every order would be passed over nothing is sent ('nothing to reprice'). Also while the host is paused.
   */
  async repriceOrders(market: Address, changes: readonly RepriceChange[], opts: HostOptions | null = {}): Promise<RepriceOrdersResult> {
    const o = optsOf(opts, HOST_KEYS);
    market = toAddress(market, 'market');
    const list: unknown = changes;
    if (!Array.isArray(list) || list.length === 0) throw new ValidationError('changes', 'Pass at least one { orderId, pricePerShare } change.');
    const parsed = list.map((c: unknown, i) => {
      const proto = typeof c === 'object' && c !== null ? Object.getPrototypeOf(c) : undefined;
      if (typeof c !== 'object' || c === null || Array.isArray(c) || (proto !== Object.prototype && proto !== null)) {
        throw new ValidationError('changes', `changes[${i}] must be a { orderId, pricePerShare } object.`);
      }
      const extra = Object.keys(c).filter((k) => k !== 'orderId' && k !== 'pricePerShare');
      if (extra.length) throw new ValidationError('changes', `changes[${i}] has unknown keys: ${extra.join(', ')} (it takes orderId and pricePerShare).`);
      const ch = c as RepriceChange;
      return { orderId: toUint(ch.orderId, 'orderId'), price: parseBookPrice(ch.pricePerShare, false) };
    });
    if (new Set(parsed.map((c) => String(c.orderId))).size !== parsed.length) throw new ValidationError('orderIds', 'An order may appear once per reprice.');
    const host = await this.resolveHost(market, o.host);
    const me = this.account;
    const md = await this.marketData(host, market);
    if (md.resolved) throw new ValidationError('market resolved', "This market is resolved. Listings can't be changed now.");
    const [orders, minOrder, info] = await Promise.all([
      Promise.all(parsed.map((c) => this.readOrder(host, market, c.orderId))),
      this.minOrderOf(md),
      this.client.mains.get(md.ecosystem),
    ]);
    const expectedSkip = new Map<string, RepricePassedReason>();
    orders.forEach((ord, i) => {
      if (!isAddressEqual(ord.seller, me)) throw new ValidationError('orderSeller', `Order ${ord.orderId} is not yours (or does not exist).`);
      if (!ord.active) {
        expectedSkip.set(String(ord.orderId), 'inactive');
        return;
      }
      if (ord.isMarketPrice) {
        throw new ValidationError('Price needed', `Order ${ord.orderId} follows the pool price and can't be repriced: cancel it and list it again with a price.`);
      }
      if ((ord.amount * parsed[i].price * info.pairUnit) / (PRICE_ONE * PRICE_ONE) < minOrder) expectedSkip.set(String(ord.orderId), 'order too small');
    });
    if (expectedSkip.size === parsed.length) {
      const why = [...expectedSkip.entries()].map(([id, r]) => `${id}: ${r === 'inactive' ? 'filled or cancelled' : 'worth under one unit of the main at its new price (cancel it)'}`);
      throw new ValidationError('nothing to reprice', `None of these orders would take a new price (${why.join('; ')}).`);
    }
    const tx = await this.write(host, 'repriceOrders', [market, parsed.map((c) => c.orderId), parsed.map((c) => c.price)]);
    const repriced = this.events(tx, TrancheMarketAbi, 'OrderRepriced', host.address)
      .filter((e) => isAddressEqual(e.marketToken, market))
      .map((e) => ({ orderId: e.orderId, pricePerShare: e.pricePerShare }));
    const done = new Set(repriced.map((r) => String(r.orderId)));
    const passedOver = parsed.filter((c) => !done.has(String(c.orderId)))
      .map((c) => ({ orderId: c.orderId, reason: expectedSkip.get(String(c.orderId)) ?? ('changed meanwhile' as const) }));
    return { ...tx, repriced, passedOver };
  }


  /** The host of `market`: explicit, or detected when left out or null (public first, then private; cached per market). */
  private async resolveHost(market: Address, ref?: HostRef | null): Promise<Host> {
    const a = this.client.addresses;
    if (ref === 'public') return makeHost(this.require(a.tranche, 'TrancheMarket'), 'public');
    if (ref === 'private') return makeHost(this.require(a.tranchePrivate, 'TrancheMarketPrivate'), 'private');
    if (ref != null) {
      const h = toAddress(ref, 'host');
      const isPrivate = !isZeroAddress(a.tranchePrivate) && isAddressEqual(h, a.tranchePrivate);
      return makeHost(this.require(h, 'TrancheMarket'), isPrivate ? 'private' : 'public');
    }
    const key = market.toLowerCase();
    let p = this.hostCache.get(key);
    if (!p) {
      p = this.detectHost(market);
      this.hostCache.set(key, p);
      p.catch(() => this.hostCache.delete(key));
    }
    return p;
  }

  private async detectHost(market: Address): Promise<Host> {
    const a = this.client.addresses;
    const candidates: Host[] = [];
    if (!isZeroAddress(a.tranche)) candidates.push(makeHost(a.tranche, 'public'));
    if (!isZeroAddress(a.tranchePrivate)) candidates.push(makeHost(a.tranchePrivate, 'private'));
    if (!candidates.length) this.require(a.tranche, 'TrancheMarket');
    for (const h of candidates) {
      const md = await this.read(h, 'getMarketData', [market]);
      if (!isZeroAddress(md.marketToken)) return h;
    }
    throw new ValidationError('unknown market', `${market} is not a market on either host.`);
  }

  /** The address book's public host: offers against outcomes live only there. */
  private publicHost(): Host {
    return makeHost(this.require(this.client.addresses.tranche, 'TrancheMarket'), 'public');
  }


  /** A view on the host, typed by the public ABI (both hosts expose the same order-book functions). */
  private read<F extends OrderReadFn>(host: Host, functionName: F, args: ReadArgs<F>, account?: Address): Promise<ReadResult<F>> {
    const abi = host.kind === 'private' ? TrancheMarketPrivateAbi : TrancheMarketAbi;
    return this.publicClient.readContract({ address: host.address, abi, functionName, args, account } as never) as Promise<ReadResult<F>>;
  }

  /** `send` on the host with its own ABI (its `/api/v1/sync` is awaited there). */
  private write<F extends OrderWriteFn>(host: Host, functionName: F, args: WriteArgs<F>): Promise<TxResult> {
    return host.kind === 'private'
      ? this.send({ address: host.address, abi: TrancheMarketPrivateAbi, functionName, args, contract: host.contract })
      : this.send({ address: host.address, abi: TrancheMarketAbi, functionName, args, contract: host.contract });
  }

  private async marketData(host: Host, market: Address): Promise<MarketData> {
    const md = await this.read(host, 'getMarketData', [market]);
    if (isZeroAddress(md.marketToken)) throw new ValidationError('unknown market', `${market} is not a market on host ${host.address}.`);
    return md;
  }

  private async readOrder(host: Host, market: Address, orderId: bigint): Promise<MarketOrder> {
    const [seller, outcomeId, amount, totalAmount, pricePerShare, active] = await this.read(host, 'marketOrders', [market, orderId]);
    const isMarketPrice = pricePerShare === 0n;
    return {
      orderId, market, host: host.address, hostKind: host.kind, seller, outcomeId, amount, totalAmount,
      filled: totalAmount - amount, pricePerShare, price: isMarketPrice ? 'market' : formatUnits(pricePerShare, 18), isMarketPrice, active,
    };
  }

  private checkOutcomeId(outcome: number): void {
    if (typeof outcome !== 'number' || !Number.isInteger(outcome) || outcome < 0 || outcome > 255) throw new ValidationError('outcome', `Outcome must be 0-255, got ${outcome}.`);
  }

  private async checkOutcome(host: Host, market: Address, outcome: number): Promise<void> {
    this.checkOutcomeId(outcome);
    const n = await this.read(host, 'getNumOutcomes', [market]);
    if (BigInt(outcome) >= n) throw new ValidationError('outcome', `Outcome ${outcome} is out of range (the market has ${n}).`);
  }

  /**
   * The book's cap of an outcome now and whether betting on it has closed (`bookCeiling`): the one view the fills, the
   * sweeps and the sales into buy offers all read. Pair asset per share, 1e18 scale.
   */
  private async ceiling(host: Host, market: Address, outcome: number): Promise<BookPrice> {
    const [price, closed] = await this.read(host, 'bookCeiling', [market, outcome]);
    return { price, closed };
  }

  /**
   * "Invalid proposed": the book fills nothing while it is stopped (`bookOpen` false; on either host: INVALID proposed
   * or backed by a panel vote, once the caller has checked the pause and the result).
   */
  private async checkBookOpen(host: Host, market: Address): Promise<void> {
    if (!(await this.read(host, 'bookOpen', [market]))) {
      throw new ValidationError('Invalid proposed', "Listed shares can't be bought while the market might be voided (INVALID is proposed or backed by a vote).");
    }
  }

  /**
   * Does the seller of a fill earn back all of the buyer's `fee` (a set minter on the public host, while their
   * earn-back lasts)? Then no fee reaches the protocol and its path need not be open. False on the private host.
   */
  private async earnBackCovers(host: Host, market: Address, seller: Address, fee: bigint): Promise<boolean> {
    if (host.kind === 'private') return false;
    const [, , left] = await this.publicClient.readContract({ address: host.address, abi: TrancheMarketAbi, functionName: 'earnBackOf', args: [market, seller] });
    return left >= fee;
  }

  /** One unit of the market's main in raw pair asset (its launch pair reserve / 10,000; at least 1): the smallest new order. */
  private async minOrderOf(md: MarketData): Promise<bigint> {
    const reserve = await this.publicClient.readContract({ address: md.ecosystem, abi: MainTokenAbi, functionName: 'baseReserve1' });
    const unit = reserve / 10_000n;
    return unit === 0n ? 1n : unit;
  }

  /**
   * A new listing or buy offer of `shares` at `price` (pair asset per share, 1e18 scale) must be worth at least one unit
   * of the market's main ('order too small'). Returns its value (raw pair asset).
   */
  private async checkMinOrder(md: MarketData, shares: bigint, price: bigint, what: string): Promise<bigint> {
    const [min, info] = await Promise.all([this.minOrderOf(md), this.client.mains.get(md.ecosystem)]);
    const value = (shares * price * info.pairUnit) / (PRICE_ONE * PRICE_ONE);
    if (value < min) {
      const f = (raw: bigint) => formatUnits(raw, Number(info.pairDecimals));
      throw new ValidationError('order too small', `A ${what} must be worth at least one unit of the market's main (${f(min)} ${info.pairSymbol}); this one is worth ${f(value)}.`);
    }
    return value;
  }

  private async readBuyOffer(host: Host, market: Address, offerId: bigint): Promise<BuyOffer> {
    return buyOfferOf(host, market, offerId, await this.read(host, 'marketBuyOffers', [market, offerId]) as BuyOfferRow);
  }

  /**
   * The checks of a fill that carries a fee: 'convert closed' while the host cannot take fees, 'pair not active' while
   * the market's main is on a paused pair. Either would revert the fill after its approval.
   */
  private async checkFeePath(host: Host, market: Address, md: MarketData): Promise<void> {
    const taxes = this.client.addresses.taxes;
    if (!isZeroAddress(taxes)) {
      const registered = (await this.publicClient.readContract({ address: taxes, abi: TaxesAbi, functionName: 'isPrediction', args: [host.address] }))
        || (await this.publicClient.readContract({ address: taxes, abi: TaxesAbi, functionName: 'isFeeSource', args: [host.address] }));
      if (!registered) {
        throw new ValidationError('convert closed', `The ${host.kind} host ${host.address} cannot pass on an order fill's fee right now: no fills that carry a fee.`);
      }
    }
    const swap = (await this.read(host, 'ecosystems', [md.ecosystem]))[1];
    const active = !isZeroAddress(swap) && (await this.publicClient.readContract({ address: swap, abi: SwapAbi, functionName: 'isMain', args: [md.ecosystem] }));
    if (!active) {
      throw new ValidationError(
        'pair not active',
        `Market ${market} settles through main ${md.ecosystem}, which is on a paused pair: no order fills that carry a fee until the pair is active again.`,
      );
    }
  }

  /**
   * The first reasonless `fill` rule an order breaks (active, not the buyer's own, a price it can fill at now: at or
   * under the book's cap, and market-priced only while betting on its outcome is open), or null.
   */
  private fillBlock(order: MarketOrder, buyer: Address, cap: BookPrice): ValidationError | null {
    if (!order.active) return new ValidationError('orderActive', `Order ${order.orderId} is no longer available.`);
    if (isAddressEqual(order.seller, buyer)) return new ValidationError('ownOrder', `Order ${order.orderId} is your own; you can't buy it.`);
    if (order.isMarketPrice && cap.closed) {
      return new ValidationError('orderPrice', `Order ${order.orderId} follows the pool price and betting on outcome ${order.outcomeId} has closed: it no longer fills.`);
    }
    if (order.isMarketPrice ? cap.price === 0n : order.pricePerShare > cap.price) {
      return new ValidationError(
        'orderPrice',
        `Order ${order.orderId} asks ${order.isMarketPrice ? 'the pool price' : `${order.price} per share`}, above what a share can be bought at now (the book's cap is ${formatUnits(cap.price, 18)} of the pair asset per share): it can't fill now.`,
      );
    }
    return null;
  }

  /** "pair unit": the book settles only when the pair asset's decimals match the market's main. */
  private async checkPairUnit(md: MarketData): Promise<void> {
    const [info, meta] = await Promise.all([this.client.mains.get(md.ecosystem), this.client.mains.tokenMeta(md.usdc)]);
    if (10n ** BigInt(meta.decimals) !== info.pairUnit) {
      throw new ValidationError('pair unit', "The order book can't settle in this market's currency (pair asset decimals do not match the main's PAIR_UNIT).");
    }
  }

  /** The `OrderFilled` logs of `buyer` on `market` from the host, in order. */
  private fillsOf(tx: TxResult, host: Host, market: Address, buyer: Address, pairOf: AmountOf): OrderFill[] {
    return this.events(tx, TrancheMarketAbi, 'OrderFilled', host.address)
      .filter((e) => isAddressEqual(e.marketToken, market) && isAddressEqual(e.buyer, buyer))
      .map((e) => ({
        orderId: e.orderId, seller: e.seller, outcomeId: e.outcomeId, amount: e.amount,
        cost: pairOf(e.usdcSpent), buyerPaid: pairOf(e.buyerPaid), sellerNet: pairOf(e.sellerNet),
      }));
  }

  /** Formatter for a write result's amounts in the market's pair asset (its main's), resolved before sending. */
  /**
   * 'pair asset paused' when the issuer of the market's pair asset has paused it: a fill pays in it. The main is looked
   * up for the symbol only after a paused answer.
   */
  private async refusePausedPair(md: MarketData): Promise<void> {
    if (await isAssetPaused(this.client, md.usdc)) {
      throw pairAssetPaused(md.usdc, (await this.client.mains.get(md.ecosystem)).pairSymbol, 'no order can be paid for in it');
    }
  }

  private async pairOf(md: MarketData): Promise<AmountOf> {
    return amountOf(this.client, md.usdc, await this.client.mains.get(md.ecosystem));
  }

  private async quoteFill(host: Host, market: Address, orderId: bigint, fill: bigint, buyer?: Address) {
    const [baseUsdc, buyerTax, totalCostToBuyer, netToSeller] = await this.read(host, 'getBuyOrderCost', [market, orderId, fill], buyer);
    return { baseUsdc, buyerTax, totalCostToBuyer, netToSeller };
  }

  private async quoteBudget(host: Host, market: Address, orderId: bigint, budget: bigint, buyer?: Address) {
    const [fill, baseUsdc, buyerTax, totalCostToBuyer] = await this.read(host, 'getBuyOrderAmountsOut', [market, orderId, budget], buyer);
    return { fill, baseUsdc, buyerTax, totalCostToBuyer };
  }

  /** Formatter for raw amounts in the market's pair asset. */
  private async pairAmounter(host: Host, market: Address): Promise<(raw: bigint) => Amount> {
    const md = await this.marketData(host, market);
    const meta = await this.client.mains.tokenMeta(md.usdc);
    return (raw) => toAmount(raw, meta.decimals, 'pairAsset', md.usdc, meta.symbol);
  }
}


type PublicAbi = typeof TrancheMarketAbi;
type OrderReadFn = 'getMarketData' | 'getNumOutcomes' | 'getUserShares' | 'sharesLockedInOrders'
  | 'marketOrders' | 'nextOrderId' | 'paused' | 'getBuyOrderCost' | 'getBuyOrderAmountsOut' | 'ecosystems' | 'bookCeiling'
  | 'bookOpen' | 'nextBuyOfferId' | 'marketBuyOffers' | 'nextBundleOfferId' | 'marketBundleOffers';
type OrderWriteFn = 'listOrder' | 'cancelOrder' | 'buyOrder' | 'buyOrdersAndContract' | 'placeBuyOffer' | 'cancelBuyOffer' | 'repriceOrders';

/** `marketBuyOffers(market, id)` as read: buyer, outcome, active, amount, price, escrow. */
type BuyOfferRow = readonly [Address, number, boolean, bigint, bigint, bigint];
/** An offer against outcomes as read: buyer, active, the outcomes it pays on (bit i = outcome i), units, price, escrow. */
type AgainstOfferRow = readonly [Address, boolean, bigint, bigint, bigint, bigint];

/** An offer against outcomes from its row; `n` outcomes give its outcome list (0: left empty, not needed). */
function againstOfferOf(host: Host, market: Address, offerId: bigint, r: AgainstOfferRow, n: number): AgainstOffer {
  const [buyer, active, mask, units, pricePerUnit, escrow] = r;
  const outcomes = Array.from({ length: n }, (_, i) => i).filter((i) => ((mask >> BigInt(i)) & 1n) === 1n);
  return {
    offerId, market, host: host.address, buyer, outcomes, units, pricePerUnit, price: formatUnits(pricePerUnit, 18), active, escrow,
    refundable: !isZeroAddress(buyer) && (active || escrow > 0n),
  };
}

function buyOfferOf(host: Host, market: Address, offerId: bigint, r: BuyOfferRow): BuyOffer {
  const [buyer, outcomeId, active, amount, pricePerShare, escrow] = r;
  return {
    offerId, market, host: host.address, hostKind: host.kind, buyer, outcomeId: Number(outcomeId), amount, pricePerShare,
    price: formatUnits(pricePerShare, 18), active, escrow, refundable: !isZeroAddress(buyer) && (active || escrow > 0n),
  };
}
type ReadArgs<F extends OrderReadFn> = import('viem').ContractFunctionArgs<PublicAbi, 'view' | 'pure', F>;
type ReadResult<F extends OrderReadFn> = import('viem').ContractFunctionReturnType<PublicAbi, 'view' | 'pure', F>;
type WriteArgs<F extends OrderWriteFn> = import('viem').ContractFunctionArgs<PublicAbi, 'nonpayable' | 'payable', F>;

function makeHost(address: Address, kind: HostKind): Host {
  return { address, kind, contract: kind === 'private' ? 'TrancheMarketPrivate' : 'TrancheMarket' };
}

/** A quoted sweep: the ids sent, the orders the host would fill, the quotes and the minimum (raw). */
interface SweepPlan {
  ids: bigint[];
  fillable: MarketOrder[];
  quotedShares: bigint;
  quotedCost: bigint;
  ammAmount: bigint;
  ammShares: bigint;
  minShares: bigint;
}

/** The 'sellerBlocked' refusal for `orders` (their sellers can't receive `symbol`), plus `more` when given. */
function sellerBlocked(orders: readonly MarketOrder[], symbol: string, more?: string): ValidationError {
  const ids = orders.map((o) => o.orderId).join(', ');
  return new ValidationError(
    'sellerBlocked',
    `Order${orders.length > 1 ? 's' : ''} ${ids} can't fill: the seller can't receive ${symbol} right now (the token refuses transfers to that wallet). Pick other orders.${more ? ` Without ${orders.length > 1 ? 'them' : 'it'}: ${more}` : ''}`,
  );
}
