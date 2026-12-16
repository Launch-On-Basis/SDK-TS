import { type Address, formatUnits, getAddress, isAddressEqual, zeroAddress } from 'viem';
import { ERC20Abi, FactoryTokenAbi, MainTokenAbi, SwapAbi, TaxesAbi, TrancheMarketAbi, TrancheMarketPrivateAbi } from '../abis';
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
import { type Amount, maxWithSlippage, minWithSlippage, optUint, parseAmount, toAddress, toAmount, toBool, toUint, validateSlippageBps } from '../core/units';
import { parseBookPrice, PRICE_ONE } from '../core/marketBook';

/** Order reads per batch in `getMarketOrders`. */
const READ_BATCH = 50;
/** A sweep spends its rest on the pool only above this (raw pair asset: fill dust). */
const AMM_DUST = 255n;
/** Sell orders one sweep takes at most (about 360k gas each on the full fee path; the contract sets no limit). */
export const MAX_SWEEP_ORDERS = 25;
/** Headroom on a buy offer's escrow approval, bps of its price: the fee rate can move between the quote and the send. */
const ESCROW_HEADROOM_BPS = 100n;
/** Buy offers one sale into them takes at most (about 430k gas each on the full fee path; the contract sets no limit). */
export const MAX_SALE_OFFERS = 24;
/** The most a unit of payout of an offer against outcomes fills at: 99% of a market token at its live price (bps). */
const UNIT_CEILING_BP = 9_900n;
/** Most outcomes a set (and so an offer against outcomes) can span. */
const MAX_AGAINST_OUTCOMES = 150;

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

/** Why a sale into buy offers, or an offer against outcomes, would be refused now (the rule a write would throw). */
export interface BookBlock {
  reason: string;
  message: string;
}

export interface QuoteSellIntoBuyOffersOptions extends HostOptions {
  /**
   * The buy offers to sell into, in the order given (at most 24, none twice). Left out: the outcome's offers that can
   * take a sale now (open, at or under the book's cap, not the seller's own), the best price first, as many as the
   * shares need.
   */
  offerIds?: readonly (bigint | number)[] | null;
  /** Whose shares and earn-back the quote takes. Default: the signer. */
  seller?: Address | null;
}
const QUOTE_SELL_INTO_KEYS = optionKeys<QuoteSellIntoBuyOffersOptions>({ host: true, offerIds: true, seller: true });

/** `quoteSellIntoBuyOffers`: what selling `shares` into buy offers pays now. */
export interface SellIntoBuyOffersQuote {
  outcome: number;
  /** The shares asked (raw, 18 decimals). */
  shares: bigint;
  /** The buy offers the sale goes into, in order. */
  offerIds: bigint[];
  /** Shares the offers take (raw, 18 decimals): at most `shares`. */
  sold: bigint;
  /** What the seller receives: each offer's whole price (plus any buyer's fee the seller earns back as a set minter). */
  net: Amount;
  /** Why `sellIntoBuyOffers` would refuse it now, or null. */
  blocked: BookBlock | null;
}

export interface SellIntoBuyOffersOptions extends HostOptions {
  /** The buy offers to sell into, in order (at most 24, none twice). Left out: picked as `quoteSellIntoBuyOffers` does. */
  offerIds?: readonly (bigint | number)[] | null;
  /** The least pair asset to receive (raw, never 0). Default: the quote less the slippage. */
  minNet?: bigint | null;
  slippageBps?: number | null;
}
const SELL_INTO_KEYS = optionKeys<SellIntoBuyOffersOptions>({ host: true, offerIds: true, minNet: true, slippageBps: true });

/** One sale into a buy offer (`BuyOfferFilled`). Shares raw (18 decimals); money in the market's pair asset. */
export interface OfferSale {
  offerId: bigint;
  buyer: Address;
  /** Shares sold into it. */
  amount: bigint;
  /** The offer's price for them. */
  base: Amount;
  /** What its buyer paid: the price plus their fee. */
  buyerPaid: Amount;
  /** What you received: the price, plus any part of the buyer's fee you earned back. */
  sellerNet: Amount;
}

export interface SellIntoBuyOffersResult extends TxResult {
  outcome: number;
  offerIds: bigint[];
  /** The floor sent. */
  minNet: Amount;
  /** Shares sold (the sales' amounts; null when the logs show none). */
  sold: bigint | null;
  /** What you received (null when the logs show none). */
  net: Amount | null;
  /** Each sale, in log order (`BuyOfferFilled`). */
  sales: OfferSale[];
}

export interface QuoteAgainstOfferOptions {
  /** Whose fee and whitelist the quote takes. Default: the signer. */
  buyer?: Address | null;
}
const QUOTE_AGAINST_KEYS = optionKeys<QuoteAgainstOfferOptions>({ buyer: true });

/** `quoteAgainstOffer`: what an offer against outcomes locks, and whether it could fill now. */
export interface AgainstOfferQuote {
  market: Address;
  /** The outcomes it is against. */
  against: number[];
  /** The outcomes it pays on: every other outcome. */
  outcomes: number[];
  /** Payout wanted (raw market tokens, 18 decimals). */
  units: bigint;
  /** The price: pair asset per unit of payout, scaled by 1e18. */
  pricePerUnit: bigint;
  /** The price of the payout (units x price), the buyer's fee on it, and what is locked (both). */
  cost: Amount;
  fee: Amount;
  escrow: Amount;
  /** The most a unit of payout fills at now (pair asset per unit, 1e18 scale): 99% of a market token at its live price. */
  ceiling: bigint;
  /** The price is at or under `ceiling`: it can fill now. Above it, the offer waits. */
  fillsNow: boolean;
  /** Why `placeAgainstOffer` would refuse it now, or null. */
  blocked: BookBlock | null;
}

export interface PlaceAgainstOfferResult extends TxResult {
  /** The new offer's id (null when the event is missing): cancel it with `cancelAgainstOffer`. */
  offerId: bigint | null;
  against: number[];
  outcomes: number[];
  units: bigint;
  pricePerUnit: bigint;
  /** The money locked (from the event; the quote when the event is missing). */
  escrow: Amount;
}

export interface QuoteFillAgainstOfferOptions {
  /**
   * One sell order per outcome the offer pays on, in outcome order. Left out: for each of those outcomes the cheapest
   * priced sell order that holds enough shares for its leg and is not the offer buyer's own.
   */
  askIds?: readonly (bigint | number)[] | null;
}
const QUOTE_FILL_AGAINST_KEYS = optionKeys<QuoteFillAgainstOfferOptions>({ askIds: true });

/** One leg of a fill of an offer against outcomes: the shares one sell order hands to the offer's buyer. */
export interface AgainstFillLeg {
  outcome: number;
  orderId: bigint;
  seller: Address;
  /** Shares of the outcome (raw, 18 decimals). */
  shares: bigint;
  /** The order's price for them (before the buyer's fee, which the offer pays). */
  cost: Amount;
}

/** `quoteFillAgainstOffer`: what filling `units` of an offer against outcomes from sell orders leaves the filler. */
export interface FillAgainstOfferQuote {
  offerId: bigint;
  buyer: Address;
  outcomes: number[];
  /** Payout units filled (raw market tokens). */
  units: bigint;
  /** The sell orders used, in outcome order (empty when blocked before they were picked). */
  askIds: bigint[];
  legs: AgainstFillLeg[];
  /** What the offer pays for these units (before its buyer's fee). */
  pays: Amount;
  /** What the sell orders cost together. */
  spent: Amount;
  /** What you keep: `pays - spent`. */
  leftover: Amount;
  /** Why `fillAgainstOffer` would refuse it now, or null. */
  blocked: BookBlock | null;
}

export interface FillAgainstOfferOptions extends QuoteFillAgainstOfferOptions {
  /** The least pair asset to keep (raw). Default: the quoted leftover (sell orders repriced meanwhile revert the fill). */
  minLeftover?: bigint | null;
}
const FILL_AGAINST_KEYS = optionKeys<FillAgainstOfferOptions>({ askIds: true, minLeftover: true });

export interface FillAgainstOfferResult extends TxResult {
  offerId: bigint;
  units: bigint;
  askIds: bigint[];
  /** The floor sent. */
  minLeftover: Amount;
  /** The legs filled (`OrderFilled`, buyer = the offer's buyer). */
  fills: OrderFill[];
  /** What the offer paid for the units, its buyer's fee included, and what you kept (`BundleOfferFilled`; null when missing). */
  pays: Amount | null;
  buyerPaid: Amount | null;
  leftover: Amount | null;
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
   * What selling `shares` of `outcome` (raw bigint, 18 decimals, or a human number/string) into buy offers pays now:
   * the offers it goes into (`opts.offerIds`, or picked: the outcome's offers that can take a sale now, the best price
   * first, as many as the shares need, at most 24), the shares they take and what you receive (each offer's whole
   * price; the buyers pay their own fee). `blocked` says why `sellIntoBuyOffers` would refuse it now: 'host paused',
   * 'market resolved', 'Book closed' (the market might be voided), 'Unlocked shares' (you hold fewer unlisted shares),
   * 'no buy offers' (none takes a sale now). Both hosts.
   */
  async quoteSellIntoBuyOffers(market: Address, outcome: number, shares: bigint | number | string, opts: QuoteSellIntoBuyOffersOptions | null = {}): Promise<SellIntoBuyOffersQuote> {
    const o = optsOf(opts, QUOTE_SELL_INTO_KEYS);
    market = toAddress(market, 'market');
    this.checkOutcomeId(outcome);
    const amount = parseAmount(shares, 18, 'shares');
    if (amount === 0n) throw new ValidationError('shares', 'Sell at least some shares (shares must be above 0).');
    const idsIn = o.offerIds == null ? null : saleOfferIds(o.offerIds);
    const seller = o.seller == null ? this.account : toAddress(o.seller, 'seller');
    const host = await this.resolveHost(market, o.host);
    const md = await this.marketData(host, market);
    await this.checkOutcome(host, market, outcome);
    return this.saleQuote(host, market, md, outcome, amount, idsIn, seller);
  }

  /**
   * Sell `shares` of `outcome` (raw bigint, 18 decimals, or a human number/string) into the buy offers waiting on it:
   * each offer pays its whole price, and its buyer pays their fee on top out of its locked money. The offers are
   * `opts.offerIds` (in that order, at most 24) or picked as `quoteSellIntoBuyOffers` does; an offer that can no longer
   * take a sale when it lands is passed over, as on chain. `minNet` (the least pair asset to receive) defaults to the
   * quote less the slippage; an explicit one above the quote is refused ('minNet'). Refused before sending: the
   * quote's `blocked` reasons, `offerIds` not 1 to 24 whole numbers without repeats ('offerIds'), a host that cannot
   * take the buyers' fees ('convert closed', 'pair not active'), a paused pair asset ('pair asset paused'). Shares in
   * sell orders are locked: cancel those to sell them here. Both hosts.
   */
  async sellIntoBuyOffers(market: Address, outcome: number, shares: bigint | number | string, opts: SellIntoBuyOffersOptions | null = {}): Promise<SellIntoBuyOffersResult> {
    const o = optsOf(opts, SELL_INTO_KEYS);
    market = toAddress(market, 'market');
    this.checkOutcomeId(outcome);
    const amount = parseAmount(shares, 18, 'shares');
    if (amount === 0n) throw new ValidationError('shares', 'Sell at least some shares (shares must be above 0).');
    const idsIn = o.offerIds == null ? null : saleOfferIds(o.offerIds);
    const minNetIn = optUint(o.minNet ?? undefined, 'minNet');
    if (minNetIn === 0n) throw new ValidationError('minNet', 'A zero minNet is never sent; omit it to derive it from a quote.');
    if (o.slippageBps != null) validateSlippageBps(o.slippageBps);
    const me = this.account;
    const host = await this.resolveHost(market, o.host);
    const md = await this.marketData(host, market);
    await this.checkOutcome(host, market, outcome);
    const q = await this.saleQuote(host, market, md, outcome, amount, idsIn, me);
    if (q.blocked) throw new ValidationError(q.blocked.reason, q.blocked.message);
    if (minNetIn !== undefined && minNetIn > q.net.raw) {
      throw new ValidationError('minNet', `minNet ${minNetIn} is above what this sale pays now (${q.net.raw}): lower it, or omit it.`);
    }
    const minNet = minNetIn ?? minWithSlippage(q.net.raw, o.slippageBps ?? this.client.slippageBps.trade);
    if (minNet === 0n) throw new ValidationError('minNet', `The quote (${q.net.raw}) rounds to a zero minNet: sell more.`);
    await this.checkFeePath(host, market, md);
    await this.refusePausedPair(md);
    const pairOf = await this.pairOf(md);
    const tx = await this.write(host, 'sellIntoBuyOffers', [market, outcome, q.offerIds, amount, minNet]);
    const sales = this.events(tx, TrancheMarketAbi, 'BuyOfferFilled', host.address)
      .filter((e) => isAddressEqual(e.marketToken, market) && isAddressEqual(e.seller, me))
      .map((e): OfferSale => ({
        offerId: e.offerId, buyer: e.buyer, amount: e.amount, base: pairOf(e.base), buyerPaid: pairOf(e.buyerPaid), sellerNet: pairOf(e.sellerNet),
      }));
    if (!sales.length) addMissingEventWarning(tx, host.contract, 'BuyOfferFilled', ['sold', 'net']);
    return {
      ...tx, outcome, offerIds: q.offerIds, minNet: pairOf(minNet),
      sold: sales.length ? sales.reduce((t, x) => t + x.amount, 0n) : null,
      net: sales.length ? pairOf(sales.reduce((t, x) => t + x.sellerNet.raw, 0n)) : null,
      sales,
    };
  }

  /**
   * A sale of `amount` shares of `outcome` by `seller`: the offers (given, else picked), the host's own quote, and why
   * it would be refused now.
   */
  private async saleQuote(
    host: Host, market: Address, md: MarketData, outcome: number, amount: bigint, idsIn: bigint[] | null, seller: Address,
  ): Promise<SellIntoBuyOffersQuote> {
    const pairOf = await this.pairOf(md);
    const out = (offerIds: bigint[], sold: bigint, net: bigint, blocked: BookBlock | null): SellIntoBuyOffersQuote => ({
      outcome, shares: amount, offerIds, sold, net: pairOf(net), blocked,
    });
    const [paused, open] = await Promise.all([this.read(host, 'paused', []), this.read(host, 'bookOpen', [market])]);
    if (paused) return out(idsIn ?? [], 0n, 0n, { reason: 'host paused', message: 'Trading is paused on this market host right now: no sales into buy offers.' });
    if (md.resolved) return out(idsIn ?? [], 0n, 0n, { reason: 'market resolved', message: 'This market is resolved: no sales into buy offers.' });
    if (!open) {
      return out(idsIn ?? [], 0n, 0n, { reason: 'Book closed', message: 'Buy offers take no sales while the market might be voided (INVALID is proposed or backed by a vote).' });
    }
    const [held, locked] = await Promise.all([
      this.read(host, 'getUserShares', [market, seller, outcome]),
      this.read(host, 'sharesLockedInOrders', [market, seller, outcome]),
    ]);
    const free = held > locked ? held - locked : 0n;
    if (free < amount) {
      return out(idsIn ?? [], 0n, 0n, {
        reason: 'Unlocked shares',
        message: `${seller} holds ${free} unlisted shares of outcome ${outcome} (raw), below the ${amount} to sell${locked > 0n ? ' (shares in sell orders are locked: cancel those to sell them here)' : ''}.`,
      });
    }
    let ids = idsIn;
    if (ids === null) {
      const cap = await this.ceiling(host, market, outcome);
      const offers = (await this.getBuyOffers(market, { activeOnly: true, outcome, host: host.kind }))
        .filter((b) => !isAddressEqual(b.buyer, seller) && b.pricePerShare <= cap.price && b.escrow > 0n)
        .sort((a, b) => (b.pricePerShare > a.pricePerShare ? 1 : b.pricePerShare < a.pricePerShare ? -1 : a.offerId < b.offerId ? -1 : 1));
      ids = [];
      let room = 0n;
      for (const b of offers) {
        if (room >= amount || ids.length >= MAX_SALE_OFFERS) break;
        ids.push(b.offerId);
        room += b.amount;
      }
    }
    if (!ids.length) {
      return out([], 0n, 0n, { reason: 'no buy offers', message: `No buy offer on outcome ${outcome} takes a sale now (none open at or under the book's cap, or only your own).` });
    }
    const [sold, net] = await this.read(host, 'quoteSellIntoBuyOffers', [market, outcome, ids, amount, seller]);
    if (sold === 0n) {
      return out(ids, 0n, 0n, { reason: 'no buy offers', message: `None of buy offers ${ids.join(', ')} takes a sale of outcome ${outcome} now (done, another outcome, your own, or priced above the book's cap).` });
    }
    return out(ids, sold, net, null);
  }


  /**
   * What an offer against `against` (one outcome or a list: the offer pays if any other outcome wins) for `units` of
   * payout (raw market tokens, or a human number/string) at `pricePerUnit` (pair asset per unit of payout: a
   * number/string like 0.4, or a bigint scaled by 1e18) would lock: the price of the payout plus the buyer's fee, the
   * most a unit fills at now, and `blocked` when `placeAgainstOffer` would refuse it. Inputs as `placeAgainstOffer`.
   */
  async quoteAgainstOffer(
    market: Address, against: number | readonly number[], units: bigint | number | string, pricePerUnit: number | string | bigint,
    opts: QuoteAgainstOfferOptions | null = {},
  ): Promise<AgainstOfferQuote> {
    const o = optsOf(opts, QUOTE_AGAINST_KEYS);
    market = toAddress(market, 'market');
    const list = againstList(against);
    const price = parseBookPrice(pricePerUnit, false);
    const amount = parseAmount(units, 18, 'units');
    if (amount === 0n) throw new ValidationError('units', 'units must be above 0: the payout wanted, in market tokens.');
    const buyer = o.buyer == null ? this.account : toAddress(o.buyer, 'buyer');
    return this.againstQuote(market, list, amount, price, buyer);
  }

  /**
   * Bet against outcomes: offer to buy a payout of `units` market tokens (raw, or a human number/string) if any outcome
   * but `against` wins (one outcome, "NO on it", or a list), at `pricePerUnit` of the pair asset per unit of payout (a
   * number/string like 0.4, or a bigint scaled by 1e18; 0.001 to 1,000,000). Public winner-takes-all markets, once
   * betting has closed. Locks the price of the payout plus your fee (approved to the host with a little headroom for a
   * fee change); sellers of the other outcomes fill it, all of them together or not at all, and part of it can fill. It
   * fills only while its price is at or under 99% of a market token at its live price (`quoteAgainstOffer().ceiling`):
   * above it, it waits. Worth at least one unit of the market's main. Cancel it with `cancelAgainstOffer` (also what is
   * left after the result: nothing refunds an open offer by itself). Refused before the approval: `against` not a list
   * of 1 or more outcomes without repeats that leaves at least one outcome ('against' / 'outcome'), sets not open on the
   * market ('Sets closed', naming why: a private, open-ended or podium market, betting still open, paused, resolved,
   * the book stopped, more than 150 outcomes), a presale token without your wallet on its whitelist ('not
   * whitelisted'), the pair asset's decimals ('pair unit'), 'order too small', the balance ('insufficient balance'), a
   * paused pair asset.
   */
  async placeAgainstOffer(
    market: Address, against: number | readonly number[], units: bigint | number | string, pricePerUnit: number | string | bigint,
  ): Promise<PlaceAgainstOfferResult> {
    market = toAddress(market, 'market');
    const list = againstList(against);
    const price = parseBookPrice(pricePerUnit, false);
    const amount = parseAmount(units, 18, 'units');
    if (amount === 0n) throw new ValidationError('units', 'units must be above 0: the payout wanted, in market tokens.');
    const me = this.account;
    const q = await this.againstQuote(market, list, amount, price, me);
    if (q.blocked) throw new ValidationError(q.blocked.reason, q.blocked.message);
    const host = this.publicHost();
    const md = await this.marketData(host, market);
    const balance = await this.balanceOf(md.usdc, me);
    if (balance < q.escrow.raw) {
      throw new ValidationError('insufficient balance', `Not enough pair asset: the offer locks ${q.escrow.raw} (the price plus your fee), you hold ${balance} (raw).`);
    }
    await this.refusePausedPair(md);
    const withHeadroom = q.escrow.raw + (q.cost.raw * ESCROW_HEADROOM_BPS) / 10_000n;
    await this.ensureAllowance(md.usdc, host.address, withHeadroom > balance ? balance : withHeadroom);
    const pairOf = await this.pairOf(md);
    const mask = maskOf(q.outcomes);
    const tx = await this.send({ address: host.address, abi: TrancheMarketAbi, functionName: 'placeBundleOffer', args: [market, mask, amount, price], contract: host.contract });
    const ev = this.events(tx, TrancheMarketAbi, 'BundleOfferCreated', host.address).find((e) => isAddressEqual(e.marketToken, market) && isAddressEqual(e.buyer, me));
    if (!ev) addMissingEventWarning(tx, host.contract, 'BundleOfferCreated', ['offerId']);
    return {
      ...tx, offerId: ev ? ev.bundleId : null, against: q.against, outcomes: q.outcomes, units: amount, pricePerUnit: price,
      escrow: ev ? pairOf(ev.escrow) : q.escrow,
    };
  }

  /** The figures and refusals of an offer against `list` on `market` (the public host), for `buyer`. */
  private async againstQuote(market: Address, list: number[], units: bigint, price: bigint, buyer: Address): Promise<AgainstOfferQuote> {
    const host = this.publicHost();
    const md = await this.marketData(host, market);
    const n = Number(await this.read(host, 'getNumOutcomes', [market]));
    const bad = list.find((x) => x >= n);
    if (bad !== undefined) throw new ValidationError('outcome', `Outcome ${bad} is out of range (the market has ${n}).`);
    if (list.length >= n) throw new ValidationError('against', `An offer must pay on at least one outcome: it can't be against all ${n}.`);
    const outcomes = Array.from({ length: n }, (_, i) => i).filter((i) => !list.includes(i));
    const [info, rate, tokenPrice] = await Promise.all([
      this.client.mains.get(md.ecosystem),
      this.client.taxes.getTaxRate(market, buyer),
      this.publicClient.readContract({ address: market, abi: FactoryTokenAbi, functionName: 'getPairPrice' }),
    ]);
    const cost = (units * price * info.pairUnit) / (PRICE_ONE * PRICE_ONE);
    const fee = (cost * BigInt(rate)) / 10_000n;
    const ceiling = (UNIT_CEILING_BP * 10n ** 14n * tokenPrice) / info.pairUnit;
    const pairOf = await this.pairOf(md);
    let blocked = await this.againstBlock(host, market, md, n);
    if (!blocked && await this.publicClient.readContract({ address: market, abi: FactoryTokenAbi, functionName: 'frozen' })
        && !(await this.publicClient.readContract({ address: market, abi: FactoryTokenAbi, functionName: 'whitelisted', args: [buyer] }))) {
      blocked = { reason: 'not whitelisted', message: `Market token ${market} is still in its presale and ${buyer} is not on its whitelist.` };
    }
    if (!blocked) {
      const meta = await this.client.mains.tokenMeta(md.usdc);
      if (10n ** BigInt(meta.decimals) !== info.pairUnit) {
        blocked = { reason: 'pair unit', message: "The order book can't settle in this market's currency (pair asset decimals do not match the main's PAIR_UNIT)." };
      }
    }
    if (!blocked) {
      const min = await this.minOrderOf(md);
      if (cost < min) {
        const f = (raw: bigint) => formatUnits(raw, info.pairDecimals);
        blocked = { reason: 'order too small', message: `An offer against outcomes must be worth at least one unit of the market's main (${f(min)} ${info.pairSymbol}); this one is worth ${f(cost)}.` };
      }
    }
    return {
      market, against: [...list].sort((a, b) => a - b), outcomes, units, pricePerUnit: price, cost: pairOf(cost), fee: pairOf(fee),
      escrow: pairOf(cost + fee), ceiling, fillsNow: price <= ceiling, blocked,
    };
  }

  /**
   * Why offers against outcomes can't be placed or filled on `market` now ('Sets closed', naming why), or null: the host
   * paused, the market resolved, open-ended, betting still open (before `endTime`), the book stopped, more than 150
   * outcomes, or (placing only, `n` given) a podium market (a payout by place has no single price).
   */
  private async againstBlock(host: Host, market: Address, md: MarketData, n: number | null): Promise<BookBlock | null> {
    const [paused, open, block] = await Promise.all([
      this.read(host, 'paused', []), this.read(host, 'bookOpen', [market]), this.publicClient.getBlock(),
    ]);
    const closed = (why: string): BookBlock => ({ reason: 'Sets closed', message: `Offers against outcomes are not open on market ${market}: ${why}.` });
    const outcomes = n ?? Number(await this.read(host, 'getNumOutcomes', [market]));
    if (paused) return closed('the public market host is paused');
    if (md.resolved) return closed('it is resolved');
    if (md.endTime === 0n) return closed('it is open-ended (they trade only on a dated market, once betting has closed)');
    if (block.timestamp < md.endTime) return closed(`betting is open until ${md.endTime} (chain time ${block.timestamp}); they open once it has closed`);
    if (!open) return closed('the book is stopped while the market might be voided (INVALID is proposed or backed by a vote)');
    if (outcomes > MAX_AGAINST_OUTCOMES) return closed(`it has ${outcomes} outcomes; at most ${MAX_AGAINST_OUTCOMES}`);
    if (n !== null && (await this.read(host, 'getTrancheBP', [market])).length !== 1) {
      return closed('it pays by place (a podium market): offers against outcomes need a winner-takes-all market');
    }
    return null;
  }

  /**
   * What filling `units` of offer against outcomes `offerId` (raw market tokens of payout, a human number/string, or
   * 'max': all it has left that its money pays for) from sell orders leaves you: one priced sell order per outcome it
   * pays on (`opts.askIds`, in outcome order, or the cheapest that hold enough), each handing the offer's buyer the
   * shares that pay those units if its outcome wins, at the order's price. The offer pays its price for the units (its
   * buyer pays their fee on top); you keep what the orders leave of it. You pay nothing but gas, and you may be the
   * seller of the orders yourself. `blocked` says why `fillAgainstOffer` would refuse it now.
   */
  async quoteFillAgainstOffer(market: Address, offerId: bigint | number, units: bigint | number | string, opts: QuoteFillAgainstOfferOptions | null = {}): Promise<FillAgainstOfferQuote> {
    const o = optsOf(opts, QUOTE_FILL_AGAINST_KEYS);
    market = toAddress(market, 'market');
    const id = toUint(offerId, 'offerId');
    const unitsIn = units === 'max' ? 'max' : parseAmount(units, 18, 'units');
    if (unitsIn === 0n) throw new ValidationError('units', "units must be above 0 (or 'max').");
    const asks = o.askIds == null ? null : askIdList(o.askIds);
    return this.fillQuote(market, id, unitsIn, asks);
  }

  /**
   * Fill `units` of an offer against outcomes from sell orders (see `quoteFillAgainstOffer`): you keep what the orders
   * leave of the offer's price, at least `minLeftover` (default: the quoted leftover, so an order repriced meanwhile
   * makes it revert instead of leaving you less). Nothing to approve: the offer's locked money pays the sellers.
   * Refused before sending: the quote's `blocked` reasons ('Sets closed', 'bundle': done, more units than it has left
   * or its money pays for, 'above ceiling': its price is above what a unit fills at now, 'set too small', 'ask' / 'no
   * ask' / 'one ask per option', 'asks above the bundle'), an explicit `minLeftover` above the quote ('minLeftover'), a
   * host that cannot take the fees ('convert closed', 'pair not active'), a paused pair asset.
   */
  async fillAgainstOffer(market: Address, offerId: bigint | number, units: bigint | number | string, opts: FillAgainstOfferOptions | null = {}): Promise<FillAgainstOfferResult> {
    const o = optsOf(opts, FILL_AGAINST_KEYS);
    market = toAddress(market, 'market');
    const id = toUint(offerId, 'offerId');
    const unitsIn = units === 'max' ? 'max' : parseAmount(units, 18, 'units');
    if (unitsIn === 0n) throw new ValidationError('units', "units must be above 0 (or 'max').");
    const asks = o.askIds == null ? null : askIdList(o.askIds);
    const minIn = optUint(o.minLeftover ?? undefined, 'minLeftover');
    const q = await this.fillQuote(market, id, unitsIn, asks);
    if (q.blocked) throw new ValidationError(q.blocked.reason, q.blocked.message);
    if (minIn !== undefined && minIn > q.leftover.raw) {
      throw new ValidationError('minLeftover', `minLeftover ${minIn} is above what this fill leaves you now (${q.leftover.raw}): lower it, or omit it.`);
    }
    const minLeftover = minIn ?? q.leftover.raw;
    const host = this.publicHost();
    const md = await this.marketData(host, market);
    await this.checkFeePath(host, market, md);
    await this.refusePausedPair(md);
    const pairOf = await this.pairOf(md);
    const tx = await this.send({
      address: host.address, abi: TrancheMarketAbi, functionName: 'fillBundleOffer', args: [market, id, q.askIds, q.units, minLeftover], contract: host.contract,
    });
    const fills = this.fillsOf(tx, host, market, q.buyer, pairOf);
    const ev = this.events(tx, TrancheMarketAbi, 'BundleOfferFilled', host.address).find((e) => isAddressEqual(e.marketToken, market) && e.bundleId === id);
    if (!ev) addMissingEventWarning(tx, host.contract, 'BundleOfferFilled', ['pays', 'buyerPaid', 'leftover']);
    return {
      ...tx, offerId: id, units: q.units, askIds: q.askIds, minLeftover: pairOf(minLeftover), fills,
      pays: ev ? pairOf(ev.base) : null, buyerPaid: ev ? pairOf(ev.buyerPaid) : null, leftover: ev ? pairOf(ev.leftover) : null,
    };
  }

  /** A fill of offer against outcomes `id`: the units, the legs (given orders, else the cheapest that fit), the money, and why it would be refused. */
  private async fillQuote(market: Address, id: bigint, unitsIn: bigint | 'max', asks: bigint[] | null): Promise<FillAgainstOfferQuote> {
    const host = this.publicHost();
    const md = await this.marketData(host, market);
    const n = Number(await this.read(host, 'getNumOutcomes', [market]));
    const offer = againstOfferOf(host, market, id, await this.read(host, 'marketBundleOffers', [market, id]) as AgainstOfferRow, n);
    const [info, pairOf] = await Promise.all([this.client.mains.get(md.ecosystem), this.pairOf(md)]);
    const rate = isZeroAddress(offer.buyer) ? 0n : BigInt(await this.client.taxes.getTaxRate(market, offer.buyer));
    const affordable = offer.pricePerUnit === 0n ? 0n
      : (offer.escrow * PRICE_ONE * PRICE_ONE * 10_000n) / (offer.pricePerUnit * info.pairUnit * (10_000n + rate));
    const units = unitsIn === 'max' ? (offer.units < affordable ? offer.units : affordable) : unitsIn;
    const base = (units * offer.pricePerUnit * info.pairUnit) / (PRICE_ONE * PRICE_ONE);
    const q: FillAgainstOfferQuote = {
      offerId: id, buyer: offer.buyer, outcomes: offer.outcomes, units, askIds: [], legs: [], pays: pairOf(base), spent: pairOf(0n),
      leftover: pairOf(0n), blocked: null,
    };
    const stop = (reason: string, message: string): FillAgainstOfferQuote => ({ ...q, blocked: { reason, message } });
    const closed = await this.againstBlock(host, market, md, null);
    if (closed) return { ...q, blocked: closed };
    if (!offer.active || units === 0n || units > offer.units) {
      return stop('bundle', !offer.active ? `Offer against outcomes ${id} is closed (filled or cancelled), or does not exist.`
        : `Offer ${id} has ${offer.units} units of payout left (raw); ${units} can't fill.`);
    }
    const tokenPrice = await this.publicClient.readContract({ address: market, abi: FactoryTokenAbi, functionName: 'getPairPrice' });
    const ceiling = (UNIT_CEILING_BP * 10n ** 14n * tokenPrice) / info.pairUnit;
    if (offer.pricePerUnit > ceiling) {
      return stop('above ceiling', `Offer ${id} pays ${offer.price} per unit, above the ${formatUnits(ceiling, 18)} a unit fills at now (99% of a market token at its live price): it waits.`);
    }
    if (base === 0n || base + (base * rate) / 10_000n > offer.escrow) {
      return stop('bundle', `Offer ${id}'s money pays for ${affordable} units of payout now (raw); ${units} is more.`);
    }
    const rows = await this.client.marketReader.getAllOutcomes(host.address, market);
    const pot = rows.reduce((t, r) => t + r.totalCost, md.generalPot);
    if (pot === 0n) return stop('set too small', `Market ${market} is empty (every share was returned): no outcome has a share to buy.`);
    if (asks !== null && asks.length !== offer.outcomes.length) {
      return stop('one ask per option', `Offer ${id} pays on ${offer.outcomes.length} outcomes (${offer.outcomes.join(', ')}): give one sell order for each, in outcome order; got ${asks.length}.`);
    }
    const book = asks === null ? await this.getMarketOrders(market, { activeOnly: true, host: 'public' }) : [];
    const legs: AgainstFillLeg[] = [];
    let spent = 0n;
    for (const [k, outcome] of offer.outcomes.entries()) {
      const shares = (units * rows[outcome].circulatingShares) / pot;
      const fits = (x: MarketOrder) => x.active && x.outcomeId === outcome && !x.isMarketPrice && !isAddressEqual(x.seller, offer.buyer)
        && shares > 0n && shares <= x.amount && (shares * x.pricePerShare * info.pairUnit) / (PRICE_ONE * PRICE_ONE) > 0n;
      let order: MarketOrder | undefined;
      if (asks !== null) {
        order = await this.readOrder(host, market, asks[k]);
        if (!fits(order)) {
          return stop('ask', `Sell order ${asks[k]} can't fill outcome ${outcome}'s leg (${shares} shares, raw): it must be open, of that outcome, priced, not the offer buyer's own, and hold enough.`);
        }
      } else {
        order = book.filter(fits).sort((a, b) => (a.pricePerShare < b.pricePerShare ? -1 : a.pricePerShare > b.pricePerShare ? 1 : a.orderId < b.orderId ? -1 : 1))[0];
        if (!order) return stop('no ask', `No priced sell order on outcome ${outcome} holds the ${shares} shares (raw) its leg needs (or only the offer buyer's own).`);
      }
      const cost = (shares * order.pricePerShare * info.pairUnit) / (PRICE_ONE * PRICE_ONE);
      spent += cost;
      legs.push({ outcome, orderId: order.orderId, seller: order.seller, shares, cost: pairOf(cost) });
    }
    const filled: FillAgainstOfferQuote = {
      ...q, askIds: legs.map((l) => l.orderId), legs, spent: pairOf(spent), leftover: pairOf(spent <= base ? base - spent : 0n),
    };
    if (spent > base) {
      return { ...filled, blocked: { reason: 'asks above the bundle', message: `The sell orders cost ${spent} together (raw), above the ${base} offer ${id} pays for these units.` } };
    }
    return filled;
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
  | 'bookOpen' | 'nextBuyOfferId' | 'marketBuyOffers' | 'nextBundleOfferId' | 'marketBundleOffers' | 'quoteSellIntoBuyOffers' | 'getTrancheBP';
type OrderWriteFn = 'listOrder' | 'cancelOrder' | 'buyOrder' | 'buyOrdersAndContract' | 'placeBuyOffer' | 'cancelBuyOffer' | 'repriceOrders' | 'sellIntoBuyOffers';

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

/** `offerIds` of a sale into buy offers: 1 to 24 whole numbers, none twice ('offerIds'). */
function saleOfferIds(v: unknown): bigint[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > MAX_SALE_OFFERS) {
    throw new ValidationError('offerIds', `offerIds must be an array of 1 to ${MAX_SALE_OFFERS} buy offer ids.`);
  }
  const ids = v.map((x) => toUint(x as bigint | number, 'offerIds'));
  if (new Set(ids.map(String)).size !== ids.length) throw new ValidationError('offerIds', 'A buy offer may appear once per sale.');
  return ids;
}

/** The outcomes an offer is against: one outcome, or a non-empty array of them, each 0-255, none twice ('against'). */
function againstList(v: unknown): number[] {
  const list = typeof v === 'number' ? [v] : v;
  if (!Array.isArray(list) || list.length === 0) throw new ValidationError('against', 'against must be an outcome (a whole number) or a non-empty array of them.');
  for (const x of list) {
    if (typeof x !== 'number' || !Number.isInteger(x) || x < 0 || x > 255) throw new ValidationError('outcome', `Outcome must be 0-255, got ${String(x)}.`);
  }
  if (new Set(list).size !== list.length) throw new ValidationError('against', 'An outcome may appear once in against.');
  return [...(list as number[])];
}

/** `askIds` of a fill: a non-empty array of whole numbers ('askIds'). */
function askIdList(v: unknown): bigint[] {
  if (!Array.isArray(v) || v.length === 0) throw new ValidationError('askIds', 'askIds must be a non-empty array of sell order ids (one per outcome the offer pays on).');
  return v.map((x) => toUint(x as bigint | number, 'askIds'));
}

/** The outcomes as a bit mask (bit i = outcome i). */
function maskOf(outcomes: readonly number[]): bigint {
  return outcomes.reduce((m, i) => m | (1n << BigInt(i)), 0n);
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
