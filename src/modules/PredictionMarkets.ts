import { Address, isAddressEqual, zeroAddress } from 'viem';
import type { BasisClient } from '../BasisClient';
import { FactoryTokenAbi, MainTokenAbi, MarketResolverAbi, TrancheMarketAbi, TrancheReaderAbi } from '../abis';
import { isZeroAddress } from '../config/addresses';
import type { TxResult } from '../core/BaseModule';
import { ValidationError } from '../core/errors';
import { addMissingEventWarning } from '../core/events';
import { checkDeadline, isAssetPaused, pairAssetPaused } from '../core/loans';
import { type AmountOf } from '../core/amounts';
import type { MainRef } from '../core/mains';
import { multicall, type MulticallRead } from '../core/multicall';
import { optionKeys, optsOf } from '../core/opts';
import { normalizeRanking, validateTieMask } from '../core/ranking';
import { BasisContractError } from '../core/revert';
import { minWithSlippage, optUint, parseAmount, toAddress, toUint, validateSlippageBps } from '../core/units';
import type { Amount } from '../core/units';
import { MAX_SET_OUTCOMES } from './MarketReader';
import { maxFractionOf, parseBookPrice, returnBlock, returnFractionArg, shrinkForDust } from '../core/marketBook';
import {
  BuyBlock,
  CreateCall,
  CreatePublicMarketParams,
  CreateMarketResult,
  CreateMarketWithMetadataResult,
  MarketData,
  MarketMetadataOptions,
  MarketsBase,
  MarketWhitelistResult,
} from './MarketsBase';

/** A set's size scale: 1e18 = the whole market. */
const ONE = 10n ** 18n;
/** A match takes at most this many buy offers and bundle offers (one transaction's gas). */
export const MAX_MATCH_PIECES = 24;
/** A set above this share of the pot (bps) is flagged `largeSet`. */
const LARGE_SET_BPS = 500;
/** A mint whose fee and price impact cost more than this (bps of the input) is flagged `highCost`. */
const HIGH_COST_BPS = 200;
/** Default `mintSet` deadline: latest block timestamp + 10 min (it bounds the conversion of the input). */
const SET_DEADLINE_SECONDS = 600;
/** How many times `findSetMatch` halves a match that leaves too little before it gives that cover up. */
const MATCH_HALVINGS = 6;
/** Slices of a sliced return, 1-25. */
const MAX_RETURN_SLICES = 25;
/** The chain's gas limit for one transaction: a match estimated above it does not fit. */
const TX_GAS_LIMIT = 32_000_000n;

/** Why sets cannot be minted, returned or matched right now (`blocked` of the quotes). */
export interface SetBlock {
  /** The rule a write would throw: 'Sets closed', 'not whitelisted', 'min bet', 'set too small', 'Set shares', 'leaves dust', 'fraction'. */
  reason: string;
  message: string;
}

export interface QuoteMintSetOptions {
  /** What the set is paid in: the market's pair asset (default), its main, or the market token. */
  input?: Address | null;
  /** Whose fee the quote takes. Default: the signer, else 0x0. */
  minter?: Address | null;
}
const QUOTE_MINT_SET_KEYS = optionKeys<QuoteMintSetOptions>({ input: true, minter: true });

/** `quoteMintSet`: what a set bought with `amount` is worth. */
export interface MintSetQuote {
  input: Address;
  /** The input amount (in the input token). */
  amount: Amount;
  /** Market tokens the input converts to, before the fee. */
  tokens: Amount;
  /** Your fee, in market tokens (you earn it back from your buyers' fees, see `getEarnBack`). */
  fee: Amount;
  /** What the set is worth in market tokens: `tokens - fee`. */
  netTokens: Amount;
  /** The set's size against the pot before the mint (1e18 = the whole market). */
  fraction: bigint;
  /** The set's share of the pot right after the mint, bps. */
  shareOfPotBps: number;
  /** The set is above 5% of the pot: several smaller mints lose far less to price impact than one large one. */
  largeSet: boolean;
  /** `netTokens` at the market token's live price, in the pair asset. */
  spotValue: Amount;
  /** Paid in the pair asset: what the fee and the mint's price impact cost, bps of the input (`amount - spotValue`). Null for another input. */
  costBps: number | null;
  /** `costBps` above 2%. */
  highCost: boolean;
  /** The `minTokens` `mintSet` would send: `netTokens` less the client's trade slippage. */
  minTokens: bigint;
  /** Why `mintSet` would refuse it now (under the minimum, a presale whitelist, an empty market), or null. */
  blocked: SetBlock | null;
}

export interface MintSetOptions {
  /** What the set is paid in: the market's pair asset (default), its main, or the market token. */
  input?: Address | null;
  /**
   * List the new pieces for sale in the same transaction: one price per outcome (pair asset per share, a number/string
   * or a 1e18-scaled bigint; 0 = keep that piece). Every listed piece must be worth at least one unit of the market's
   * main at its price, or nothing is sent ('order too small'). Left out or []: nothing is listed.
   */
  askPrices?: (number | string | bigint)[] | null;
  /** The least market tokens the set may be worth after the fee (raw, never 0). Default: the quote less the slippage. */
  minTokens?: bigint | null;
  slippageBps?: number | null;
  /** Unix seconds (chain time) after which the mint reverts "Deadline". Default: latest block + 600 s. */
  deadline?: bigint | number | null;
}
const MINT_SET_KEYS = optionKeys<MintSetOptions>({ input: true, askPrices: true, minTokens: true, slippageBps: true, deadline: true });

export interface MintSetResult extends TxResult {
  input: Address;
  amount: Amount;
  /** The floor sent (market tokens after the fee). */
  minTokens: Amount;
  deadline: bigint;
  /** The set's size against the pot before it (`SetMinted.fraction`; null when the event is missing). */
  fraction: bigint | null;
  /** Market tokens the set put into the pot, after the fee (`SetMinted.tokens`). */
  tokens: Amount | null;
  /** Your fee, in market tokens (`SetMinted.fee`). */
  fee: Amount | null;
  /** That fee in the pair asset: what you can earn back (`SetMinted.pairFee`). */
  pairFee: Amount | null;
  /** New shares per outcome (`SetMinted.shares`). */
  shares: bigint[] | null;
  /** The pieces listed in the same transaction (`OrderCreated`): outcome and order id. */
  listed: { outcome: number; orderId: bigint }[];
}

export interface QuoteReturnSetOptions {
  /** Whose shares and fee the quote takes. Default: the signer. */
  user?: Address | null;
}
const QUOTE_RETURN_SET_KEYS = optionKeys<QuoteReturnSetOptions>({ user: true });

/** `quoteReturnSet`: what returning a set pays. Money in the pair asset, after the sell fee (less what is waived). */
export interface ReturnSetQuote {
  /** The size returned (1e18 = the whole market); for 'max' the largest your unlocked shares make. */
  fraction: bigint;
  /** The set's share of the pot, market tokens. */
  tokens: Amount;
  /** Sold in one piece: the sell fee charged (after the waiver), the waiver, and what you receive. */
  fee: Amount;
  waived: Amount;
  pairOut: Amount;
  /** The slices `returnSet` would use (a large return pays more in slices). */
  slices: number;
  /** What you receive with `slices`, after the fee and the waiver. */
  slicedPairOut: Amount;
  /** Why `returnSet` would refuse it now ('Sets closed', 'Set shares', 'set too small', 'leaves dust', 'fraction'), or null. */
  blocked: SetBlock | null;
}

export interface ReturnSetOptions {
  /** Sell in 1-25 slices. Default: the recommendation for this size. */
  slices?: number | null;
  /** The least pair asset to receive, after the fee (raw, never 0). Default: the quote of the slices sent, less the slippage. */
  minOut?: bigint | null;
  slippageBps?: number | null;
}
const RETURN_SET_KEYS = optionKeys<ReturnSetOptions>({ slices: true, minOut: true, slippageBps: true });

export interface ReturnSetResult extends TxResult {
  fraction: bigint;
  slices: number;
  minOut: Amount;
  /** The set's share of the pot sold (`SetReturned.tokens`; null when the event is missing). */
  tokens: Amount | null;
  /** The sell fee charged, after the waiver (`SetReturned.fee`). */
  fee: Amount | null;
  waived: Amount | null;
  /** What you received (`SetReturned.pairOut`). */
  pairOut: Amount | null;
  /** Shares returned per outcome (`SetReturned.shares`). */
  shares: bigint[] | null;
}

/** `getEarnBack`: a wallet's set-minting fees on a market and what it has earned back, in the pair asset. */
export interface EarnBackInfo {
  /** Fees paid minting sets on the market (less what returned sets took back with them). */
  paid: Amount;
  /** Collected back from buyers' fees on your sales. */
  collected: Amount;
  /** How much more of your buyers' fees you can still be paid on this market. */
  left: Amount;
}

/** A match `findSetMatch` found: pass it to `matchSet`. */
export interface SetMatchPlan {
  market: Address;
  /** 'offers': one buy offer per outcome; 'yesNo': a buy offer on one outcome plus an offer against it. */
  kind: 'offers' | 'yesNo';
  offerIds: bigint[];
  bundleIds: bigint[];
  /** The set's size (1e18 = the whole market). */
  fraction: bigint;
  /** What the set costs, in market tokens. */
  cost: Amount;
  /** What the pieces pay in, in the pair asset. */
  pairIn: Amount;
  /** Market tokens left over for you (an estimate from the quotes; the simulation passed with `minSurplus`). */
  surplus: Amount;
  /** `surplus` valued in the pair asset. */
  surplusValue: Amount;
  /** The floor `matchSet` sends (raw market tokens, at least 1). */
  minSurplus: bigint;
}

export interface FindSetMatchOptions {
  /** The least market tokens a match must leave you (raw). Default 1: any match that leaves something. */
  minSurplus?: bigint | null;
  slippageBps?: number | null;
}
const FIND_SET_MATCH_KEYS = optionKeys<FindSetMatchOptions>({ minSurplus: true, slippageBps: true });

export interface MatchSetOptions {
  /** The least market tokens the match must leave you (raw, at least 1). Default: the plan's. */
  minSurplus?: bigint | null;
}
const MATCH_SET_KEYS = optionKeys<MatchSetOptions>({ minSurplus: true });

export interface MatchSetResult extends TxResult {
  fraction: bigint;
  minSurplus: Amount;
  /** What the set cost (`SetMatched.cost`; null when the event is missing), market tokens. */
  cost: Amount | null;
  /** What the pieces paid in (`SetMatched.pairIn`), pair asset. */
  pairIn: Amount | null;
  /** What that bought (`SetMatched.tokensIn`), market tokens. */
  tokensIn: Amount | null;
  /** What you kept (`SetMatched.surplus`), market tokens. */
  surplus: Amount | null;
  /** New shares per outcome (`SetMatched.shares`). */
  shares: bigint[] | null;
}

/** An outcome's pot figures, as the set rules read them. */
interface SetOutcome {
  circulatingShares: bigint;
  totalCost: bigint;
}

/** A piece of a match being sized: a buy offer (one outcome) or an offer against (a mask of outcomes). */
interface MatchPiece {
  kind: 'offer' | 'bundle';
  id: bigint;
  outcome: number;
  price: bigint;
  /** Shares (offer) or units of payout (bundle) the piece can pay for now: its size, capped by its escrow. */
  capacity: bigint;
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
const minOf = (a: bigint, b: bigint) => (a < b ? a : b);

/**
 * The largest set every piece of a match pays for (1e18 = the whole market): an offer's new shares,
 * floor(circulating x f / 1e18), at most its capacity; a bundle's set price, ceil(pot x f / 1e18), at most its units.
 * Exact, so the piece that limits the size is used up.
 */
function matchFraction(pieces: readonly MatchPiece[], outs: readonly SetOutcome[], pot: bigint): bigint {
  let f: bigint | null = null;
  for (const p of pieces) {
    const fp = p.kind === 'offer' ? ((p.capacity + 1n) * ONE - 1n) / outs[p.outcome].circulatingShares : (p.capacity * ONE) / pot;
    if (f === null || fp < f) f = fp;
  }
  return f ?? 0n;
}

/**
 * A match of `f` can leave `minSurplus`: every outcome gets new shares, every piece pays something, and the pieces'
 * money, even bought at the market token's live price (`pairPrice`: pair asset per whole token), buys at least the
 * set's price plus `minSurplus`.
 */
function matchFits(pieces: readonly MatchPiece[], f: bigint, outs: readonly SetOutcome[], pot: bigint, pairUnit: bigint, pairPrice: bigint, minSurplus: bigint): boolean {
  if (f === 0n || outs.some((o) => (o.circulatingShares * f) / ONE === 0n)) return false;
  const cost = ceilDiv(pot * f, ONE);
  let pairIn = 0n;
  for (const p of pieces) {
    const amount = p.kind === 'offer' ? (outs[p.outcome].circulatingShares * f) / ONE : cost;
    const base = (amount * p.price * pairUnit) / (ONE * ONE);
    if (amount === 0n || base === 0n) return false;
    pairIn += base;
  }
  return pairPrice === 0n || (pairIn * ONE) / pairPrice >= cost + minSurplus;
}

/**
 * One piece from each slot (a slot's pieces best first) for a match: the best of each, unless the set they make is too
 * small to leave `minSurplus` (matchFits). Then the piece that limits its size is passed over for the next in its
 * slot. Null when a slot runs out, or when the pieces pay no more per token of payout than the token's live price
 * (the next piece in a slot pays less, so none could leave anything).
 */
function pickMatch(
  slots: readonly (readonly MatchPiece[])[], outs: readonly SetOutcome[], pot: bigint, pairUnit: bigint, pairPrice: bigint, minSurplus: bigint,
): MatchPiece[] | null {
  const passed = new Set<MatchPiece>();
  for (;;) {
    const pieces: MatchPiece[] = [];
    for (const slot of slots) {
      const p = slot.find((x) => !passed.has(x));
      if (!p) return null;
      pieces.push(p);
    }
    const perUnit = pieces.reduce((t, p) => t + (p.kind === 'offer' ? (p.price * outs[p.outcome].circulatingShares) / pot : p.price), 0n);
    if (perUnit * pairUnit <= ONE * pairPrice) return null;
    const f = matchFraction(pieces, outs, pot);
    if (matchFits(pieces, f, outs, pot, pairUnit, pairPrice, minSurplus)) return pieces;
    let least = pieces[0];
    let cap = matchFraction([least], outs, pot);
    for (const p of pieces.slice(1)) {
      const fp = matchFraction([p], outs, pot);
      if (fp < cap) [least, cap] = [p, fp];
    }
    passed.add(least);
  }
}

/**
 * The public prediction-market host: ranked / multi-winner markets resolved by proposal, dispute and vote
 * (`client.marketResolver`). Each market keeps the resolver it was created with. When the seed floor (`getMinSeed`) is 0
 * a market may open without a seed.
 */
export class PredictionMarketsModule extends MarketsBase {
  readonly marketType = 'public' as const;
  protected readonly contractName = 'TrancheMarket' as const;

  constructor(client: BasisClient) {
    super(client);
  }

  protected get hostEntry(): Address | undefined {
    return this.client.addresses.tranche;
  }


  /**
   * Create a public market (see `CreatePublicMarketParams`). Say when betting closes (`endTime`, the event's start is
   * best) or pass `openEnded: true` for a question with no date; optionally when the result is due (`eventEnd`) and
   * each answer's own close (`optionCloses`). BASIS approves each new market: with gating on, an approval is requested
   * from `client.api.approveMarket` (marketType "public") unless `approval` is passed, verified locally, and its
   * approved values are sent verbatim. The seed may be 0 where the floor is 0. Returns the market token address.
   * An error after the approval that leaves it unused carries it as `approval` (`ErrorWithMarketApproval`): pass it
   * back as `approval` to try again without another review.
   */
  async createMarket(params: CreatePublicMarketParams): Promise<CreateMarketResult> {
    return this.createMarketInternal(params, false);
  }

  /** `createMarket`, then upload the image (`imageUrl` or `imageFile`, checked first) and register the metadata (with `outcomeArt`, the outcome pictures). */
  async createMarketWithMetadata(params: CreatePublicMarketParams & MarketMetadataOptions): Promise<CreateMarketWithMetadataResult> {
    return this.createMarketWithMetadataInternal(params, false);
  }

  protected async minSeedUnits(): Promise<bigint> {
    return this.publicClient.readContract({ address: this.address, abi: TrancheMarketAbi, functionName: 'minSeed' });
  }

  protected async precheckCreateHost(host: Address): Promise<void> {
    const resolver = await this.publicClient.readContract({ address: host, abi: TrancheMarketAbi, functionName: 'resolver' });
    if (isZeroAddress(resolver)) throw new ValidationError('resolver unset', 'The public market host has no resolver: no market can be created.');
    const approved = await this.publicClient.readContract({ address: resolver, abi: MarketResolverAbi, functionName: 'approvedHost', args: [host] });
    if (!approved) throw new ValidationError('Not an approved host', `The resolver ${resolver} does not approve the public host ${host}.`);
  }

  protected async sendCreate(c: CreateCall): Promise<TxResult> {
    return this.send({
      address: this.address,
      abi: TrancheMarketAbi,
      functionName: 'createMarket',
      args: [
        {
          marketName: c.name,
          symbol: c.symbol,
          endTime: c.endTime,
          eventEnd: c.eventEnd,
          optionCloses: c.optionCloses,
          optionNames: c.outcomes,
          trancheBP: c.trancheBP,
          maintoken: c.main,
          frozen: c.frozen,
          bonding: c.presaleTokens,
          seedAmount: c.seed,
        },
        c.deadline,
        c.signature,
      ],
      value: c.value,
      contract: this.contractName,
    });
  }

  /**
   * endTime first, as on chain; then every market, dated or open-ended, takes no bets while its resolver holds a
   * proposal (a winning EARLY lifts the proposal and reopens betting until endTime).
   */
  protected async precheckBuyHost(market: Address, _md: MarketData, _buyer: Address, closed: BuyBlock | null): Promise<BuyBlock | null> {
    if (closed) return closed;
    const resolver = await this.getResolverOf(market);
    if (isZeroAddress(resolver)) return null;
    const proposed = await this.publicClient.readContract({ address: resolver, abi: MarketResolverAbi, functionName: 'hasProposal', args: [market] });
    return proposed ? { reason: 'Outcome proposed', message: `A result has been proposed for market ${market}: no bets while the proposal is live.` } : null;
  }


  /**
   * Whitelist wallets on the frozen market token. Creator only. The token skips wallets already listed (the creator
   * always is, with cap 0): their cap is unchanged (listed in `capUnchanged`); to change a cap, `removeWhitelist`
   * first. For bets the whitelist is a yes/no gate: the cap limits only direct buys of the market token.
   * @param amount presale cap per wallet: raw 18-decimal tokens (bigint) or a human string/number.
   * @param wallets a non-empty array ('no wallets provided' otherwise) of addresses (rule `wallets`), checked before any read.
   * @param tag a label stored with the entries (default, also for null: ''); well-formed text (rule `tag`), checked before any read.
   */
  async setWhitelistedWallet(market: Address, wallets: Address[], amount: bigint | string | number, tag: string | null = ''): Promise<MarketWhitelistResult> {
    market = toAddress(market, 'market');
    wallets = this.walletList(wallets, 'wallets');
    const t = this.whitelistTag(tag);
    await this.requireCreator(market);
    const tx = await this.send({
      address: this.address, abi: TrancheMarketAbi, functionName: 'setWhitelistedWallet',
      args: [wallets, parseAmount(amount, 18), t, market], contract: this.contractName,
    });
    return this.whitelistResult(tx, market, wallets, true);
  }

  /** Remove a wallet from the market token's whitelist. Creator only. `removed` lists it once the token logged `WhitelistRemoved`. */
  async removeWhitelist(market: Address, wallet: Address): Promise<MarketWhitelistResult> {
    market = toAddress(market, 'market');
    wallet = toAddress(wallet, 'wallet');
    await this.requireCreator(market);
    const tx = await this.send({ address: this.address, abi: TrancheMarketAbi, functionName: 'removeWhitelist', args: [wallet, market], contract: this.contractName });
    return this.whitelistResult(tx, market, [], false);
  }


  /** Seed floor for a new public market on `main` (default: the default main), in its pair asset. */
  async getMinSeed(main?: MainRef): Promise<Amount> {
    return this.minSeedAmount(main, false);
  }

  /** Tie bits of the result (bit i: ranking entry i tied with entry i-1). */
  async getFinalTieMask(market: Address): Promise<bigint> {
    market = toAddress(market, 'market');
    return this.publicClient.readContract({ address: this.address, abi: TrancheMarketAbi, functionName: 'finalTieMask', args: [market] });
  }

  /** Bitmask of the outcomes tied for first (one bit for a single winner); 0 when unresolved or INVALID. */
  async getFinalWinnersMask(market: Address): Promise<bigint> {
    market = toAddress(market, 'market');
    return this.publicClient.readContract({ address: this.address, abi: TrancheMarketAbi, functionName: 'finalWinnersMask', args: [market] });
  }

  /**
   * Is (`ranking`, `tieMask`) a legal result for this market? Picks must be integers 0-255 ('rankingEntry') and
   * `tieMask` a uint256 bigint ('tieMask'): nothing is coerced.
   */
  async isValidRanking(market: Address, ranking: number[], tieMask: bigint = 0n): Promise<boolean> {
    market = toAddress(market, 'market');
    const picks = normalizeRanking(ranking);
    validateTieMask(tieMask);
    return this.publicClient.readContract({ address: this.address, abi: TrancheMarketAbi, functionName: 'isValidRanking', args: [market, picks, tieMask] });
  }

  /** The resolver this market was created with: only it resolves the market. */
  async getResolverOf(market: Address): Promise<Address> {
    market = toAddress(market, 'market');
    return this.publicClient.readContract({ address: this.address, abi: TrancheMarketAbi, functionName: 'marketResolver', args: [market] });
  }

  /** The resolver new markets are registered with. */
  async getResolver(): Promise<Address> {
    return this.publicClient.readContract({ address: this.address, abi: TrancheMarketAbi, functionName: 'resolver' });
  }


  /**
   * The market on this (the public) host. A private market is refused with 'Sets closed' (sets, matching and their
   * earn-back are public only); a market on neither host with 'unknown market'.
   */
  private async publicMarket(market: Address): Promise<MarketData> {
    try {
      return await this.requireMarket(market);
    } catch (e) {
      if (e instanceof ValidationError && e.rule === 'unknown market' && this.client.privateMarkets.deployed) {
        const priv = await this.client.privateMarkets.getMarketData(market).catch(() => null);
        if (priv && !isZeroAddress(priv.marketToken) && isAddressEqual(priv.marketToken, market)) {
          throw new ValidationError('Sets closed', `Market ${market} is a private market: sets and matching are for public markets only.`);
        }
      }
      throw e;
    }
  }

  /**
   * Why sets cannot trade on `market` now, or null: the host paused, the market resolved, open-ended, betting not yet
   * closed (before `endTime`), the book stopped (a void is possible), or more than 150 outcomes. Rule 'Sets closed'.
   */
  private async setsBlock(market: Address, md: MarketData): Promise<SetBlock | null> {
    const host = this.address;
    const [paused, bookOpen, n, now] = await Promise.all([
      this.publicClient.readContract({ address: host, abi: TrancheMarketAbi, functionName: 'paused' }),
      this.publicClient.readContract({ address: host, abi: TrancheMarketAbi, functionName: 'bookOpen', args: [market] }),
      this.getNumOutcomes(market),
      this.chainTime(),
    ]);
    const closed = (why: string): SetBlock => ({ reason: 'Sets closed', message: `Sets are not open on market ${market}: ${why}.` });
    if (paused) return closed('the public market host is paused');
    if (md.resolved) return closed('it is resolved');
    if (md.endTime === 0n) return closed('it is open-ended (sets trade only on a dated market, once betting has closed)');
    if (now < md.endTime) return closed(`betting is open until ${md.endTime} (chain time ${now}); sets open once it has closed`);
    if (!bookOpen) return closed('the book is stopped while the market might be voided (INVALID is proposed or backed by a vote)');
    if (n > MAX_SET_OUTCOMES) return closed(`it has ${n} outcomes; sets take at most ${MAX_SET_OUTCOMES}`);
    return null;
  }

  /** Every outcome's shares and cost, and the pot (general pot + every outcome's cost), in market tokens. */
  private async setOutcomes(market: Address, md: MarketData): Promise<{ outs: SetOutcome[]; pot: bigint }> {
    const rows = await this.reader.getAllOutcomes(this.address, market);
    const outs = rows.map((o) => ({ circulatingShares: o.circulatingShares, totalCost: o.totalCost }));
    return { outs, pot: outs.reduce((s, o) => s + o.totalCost, md.generalPot) };
  }

  /** One unit of the market's main: raw pair asset (the smallest listing), and in market tokens (the least a part return leaves). */
  private async mainUnit(md: MarketData): Promise<{ pair: bigint; tokens: bigint; pairUnit: bigint }> {
    const info = await this.client.mains.get(md.main);
    const reserve = await this.publicClient.readContract({ address: md.main, abi: MainTokenAbi, functionName: 'baseReserve1' });
    const pair = reserve / 10_000n === 0n ? 1n : reserve / 10_000n;
    const tokens = (ONE * pair) / info.pairUnit;
    return { pair, tokens: tokens === 0n ? 1n : tokens, pairUnit: info.pairUnit };
  }

  /** The input of a set: the market's pair asset (default), its main or the market token ('input' otherwise). */
  private setInput(market: Address, md: MarketData, input: Address | undefined): Address {
    const i = input ?? md.pairAsset;
    if (!isAddressEqual(i, md.pairAsset) && !isAddressEqual(i, md.main) && !isAddressEqual(i, market)) {
      throw new ValidationError('input', `A set is paid in the market's pair asset (${md.pairAsset}), its main (${md.main}) or the market token; got ${i}.`);
    }
    return i;
  }

  /**
   * What a set bought with `amount` (raw bigint, or a human number/string in the input's decimals) is worth: the market
   * tokens it converts to, your fee, the set's size and share of the pot, its value at the live price, what the fee and
   * the price impact cost you (paid in the pair asset), and `blocked` when `mintSet` would refuse it now. `input`: the
   * market's pair asset (default), its main, or the market token. Public markets only ('Sets closed' for a private one).
   * Refused ('Sets closed', naming why) while sets cannot trade: betting still open, the market open-ended, resolved or
   * paused, the book stopped, more than 150 outcomes. Large sets lose more to price impact than several small ones
   * (`largeSet`, `highCost`).
   */
  async quoteMintSet(market: Address, amount: bigint | number | string, opts: QuoteMintSetOptions | null = {}): Promise<MintSetQuote> {
    const o = optsOf(opts, QUOTE_MINT_SET_KEYS);
    market = toAddress(market, 'market');
    const inputIn = o.input == null ? undefined : toAddress(o.input, 'input');
    const minter = o.minter == null ? (this.client.account ?? zeroAddress) : toAddress(o.minter, 'minter');
    const md = await this.publicMarket(market);
    const input = this.setInput(market, md, inputIn);
    const raw = typeof amount === 'bigint' ? toUint(amount, 'amount') : parseAmount(amount, (await this.client.mains.tokenMeta(input)).decimals);
    if (raw === 0n) throw new ValidationError('amount', 'amount must be above 0.');
    const closed = await this.setsBlock(market, md);
    if (closed) throw new ValidationError(closed.reason, closed.message);
    return this.mintQuote(market, md, input, raw, minter, null);
  }

  private async mintQuote(market: Address, md: MarketData, input: Address, raw: bigint, minter: Address, slippageBps: number | null): Promise<MintSetQuote> {
    const [[tokens, fee, fraction, spotValue], [inputOf, tokensOf], minBet, block, frozen] = await Promise.all([
      this.publicClient.readContract({
        address: this.readerAddress, abi: TrancheReaderAbi, functionName: 'quoteMintSet', args: [this.address, market, input, raw, minter],
      }),
      this.marketFormatters(market, md, input),
      this.publicClient.readContract({ address: this.readerAddress, abi: TrancheReaderAbi, functionName: 'sizesFor', args: [this.address, md.main, 2n] }).then((r) => r[2]),
      this.setsBlock(market, md),
      this.publicClient.readContract({ address: market, abi: FactoryTokenAbi, functionName: 'frozen' }),
    ]);
    const pairOf = (await this.marketFormatters(market, md))[0];
    if (tokens === 0n) throw new ValidationError('quote', `${raw} of ${input} does not convert into market ${market} now.`);
    const net = tokens - fee;
    const shareOfPotBps = Number((fraction * 10_000n) / (ONE + fraction));
    const costBps = isAddressEqual(input, md.pairAsset) ? Number(raw > spotValue ? ((raw - spotValue) * 10_000n) / raw : 0n) : null;
    let blocked: SetBlock | null = block;
    if (!blocked && frozen && !isZeroAddress(minter)
        && !(await this.publicClient.readContract({ address: market, abi: FactoryTokenAbi, functionName: 'whitelisted', args: [minter] }))) {
      blocked = { reason: 'not whitelisted', message: `Market token ${market} is still in its presale and ${minter} is not on its whitelist: it cannot mint sets.` };
    }
    if (!blocked && tokens < minBet) {
      blocked = { reason: 'min bet', message: `The input converts to ${tokens} market tokens, under the minimum bet of ${minBet}: mint more.` };
    }
    if (!blocked && fraction === 0n) {
      blocked = { reason: 'set too small', message: `Market ${market} has nothing in its pot (or the set rounds to nothing): no set can be minted.` };
    }
    return {
      input, amount: inputOf(raw), tokens: tokensOf(tokens), fee: tokensOf(fee), netTokens: tokensOf(net), fraction,
      shareOfPotBps, largeSet: shareOfPotBps > LARGE_SET_BPS, spotValue: pairOf(spotValue), costBps,
      highCost: costBps !== null && costBps > HIGH_COST_BPS,
      minTokens: minWithSlippage(net, slippageBps ?? this.client.slippageBps.trade),
      blocked,
    };
  }

  /**
   * Mint a set: the same slice of every outcome, paid with `amount` of `input` (the market's pair asset by default, its
   * main, or the market token). You pay your fee like a bet and earn it back from your buyers' fees (`getEarnBack`).
   * With `askPrices`, every new piece is listed for sale in the same transaction (one price per outcome, 0 = keep that
   * piece). One transaction. Public markets once betting has closed. Refused before the approval: sets not open
   * ('Sets closed', naming why), a presale token without your wallet on its whitelist ('not whitelisted'), an input other
   * than those three ('input'), under the minimum bet ('min bet'), an empty market or an outcome that would get no
   * shares ('set too small'), `askPrices` not one per outcome ('one price per option') or a listed piece worth under one
   * unit of the market's main at the least the mint can give ('order too small'), an explicit `minTokens` above the
   * quote ('minTokens'), the balance, a paused pair asset. `minTokens` (the least the set may be worth after the fee)
   * defaults to the quote less the slippage.
   */
  async mintSet(market: Address, amount: bigint | number | string, opts: MintSetOptions | null = {}): Promise<MintSetResult> {
    const o = optsOf(opts, MINT_SET_KEYS);
    market = toAddress(market, 'market');
    const inputIn = o.input == null ? undefined : toAddress(o.input, 'input');
    const pricesIn: unknown = o.askPrices ?? [];
    if (!Array.isArray(pricesIn)) throw new ValidationError('askPrices', 'askPrices must be an array: one price per outcome (0 = keep that piece), or [].');
    const askPrices = pricesIn.map((p) => parseBookPrice(p as number | string | bigint, true));
    const minTokensIn = optUint(o.minTokens ?? undefined, 'minTokens');
    if (minTokensIn === 0n) throw new ValidationError('minTokens', 'A zero minTokens is never sent; omit it to derive it from a quote.');
    if (o.slippageBps != null) validateSlippageBps(o.slippageBps);
    const explicitDeadline = o.deadline == null ? undefined : toUint(o.deadline, 'deadline');
    const host = this.address;
    const me = this.account;
    const md = await this.publicMarket(market);
    const input = this.setInput(market, md, inputIn);
    const raw = typeof amount === 'bigint' ? toUint(amount, 'amount') : parseAmount(amount, (await this.client.mains.tokenMeta(input)).decimals);
    if (raw === 0n) throw new ValidationError('amount', 'amount must be above 0.');
    const q = await this.mintQuote(market, md, input, raw, me, o.slippageBps ?? null);
    if (q.blocked) throw new ValidationError(q.blocked.reason, q.blocked.message);
    const net = q.netTokens.raw;
    if (minTokensIn !== undefined && minTokensIn > net) {
      throw new ValidationError('minTokens', `minTokens ${minTokensIn} is above what the set is worth now (${net} market tokens after the fee): lower it, or omit it.`);
    }
    const minTokens = minTokensIn ?? q.minTokens;
    if (minTokens === 0n) throw new ValidationError('minTokens', 'The quote rounds to a zero minTokens: mint more.');
    const { outs, pot } = await this.setOutcomes(market, md);
    if (askPrices.length !== 0 && askPrices.length !== outs.length) {
      throw new ValidationError('one price per option', `askPrices needs one price per outcome (${outs.length}; 0 = keep that piece), or none; got ${askPrices.length}.`);
    }
    const expected = outs.map((x) => (x.circulatingShares * q.fraction) / ONE);
    const empty = expected.findIndex((a) => a === 0n);
    if (empty >= 0) throw new ValidationError('set too small', `Outcome ${empty} would get no shares from this set: mint more.`);
    if (askPrices.some((p) => p !== 0n)) {
      const least = pot === 0n ? 0n : (minTokens * ONE) / pot;
      const unit = await this.mainUnit(md);
      const small = outs.flatMap((x, i) => {
        if (askPrices[i] === 0n) return [];
        const shares = (x.circulatingShares * least) / ONE;
        return (shares * askPrices[i] * unit.pairUnit) / (ONE * ONE) < unit.pair ? [i] : [];
      });
      if (small.length) {
        throw new ValidationError('order too small', `The piece${small.length > 1 ? 's' : ''} of outcome${small.length > 1 ? 's' : ''} ${small.join(', ')} would be worth under one unit of the market's main at the price given, and the whole mint would fail: keep ${small.length > 1 ? 'them' : 'it'} (price 0), raise the price, or mint more.`);
      }
    }
    const balance = await this.balanceOf(input, me);
    if (balance < raw) throw new ValidationError('insufficient balance', `The set needs ${raw} raw units of ${input}; the wallet holds ${balance}.`);
    if (await isAssetPaused(this.client, md.pairAsset)) {
      throw pairAssetPaused(md.pairAsset, (await this.client.mains.get(md.main)).pairSymbol, 'no set can be minted (its fee converts through it)');
    }
    if (explicitDeadline !== undefined) checkDeadline(explicitDeadline, await this.chainTime());
    await this.ensureAllowance(input, host, raw);
    const [inputOf, tokensOf] = await this.marketFormatters(market, md, input);
    const pairOf = (await this.marketFormatters(market, md))[0];
    const deadline = explicitDeadline ?? await this.blockDeadline(SET_DEADLINE_SECONDS);
    const tx = await this.send({
      address: host, abi: TrancheMarketAbi, functionName: 'mintSet', args: [market, input, raw, minTokens, deadline, askPrices],
      contract: this.contractName,
    });
    const ev = this.events(tx, TrancheMarketAbi, 'SetMinted', host).find((e) => isAddressEqual(e.marketToken, market) && isAddressEqual(e.user, me));
    if (!ev) addMissingEventWarning(tx, this.contractName, 'SetMinted', ['fraction', 'tokens', 'fee', 'pairFee', 'shares']);
    const listed = this.events(tx, TrancheMarketAbi, 'OrderCreated', host)
      .filter((e) => isAddressEqual(e.marketToken, market) && isAddressEqual(e.seller, me))
      .map((e) => ({ outcome: Number(e.outcomeId), orderId: e.orderId }));
    return {
      ...tx, input, amount: inputOf(raw), minTokens: tokensOf(minTokens), deadline,
      fraction: ev ? ev.fraction : null, tokens: ev ? tokensOf(ev.tokens) : null, fee: ev ? tokensOf(ev.fee) : null,
      pairFee: ev ? pairOf(ev.pairFee) : null, shares: ev ? [...ev.shares] : null, listed,
    };
  }

  /** `user`'s unlocked shares of every outcome (held minus listed). */
  private async unlockedShares(market: Address, user: Address, n: number): Promise<bigint[]> {
    const host = this.address;
    const [held, locked] = await Promise.all([
      this.reader.getAllUserShares(host, market, user),
      multicall(this.client, Array.from({ length: n }, (_, i): MulticallRead => ({
        address: host, abi: TrancheMarketAbi, functionName: 'sharesLockedInOrders', args: [market, user, i], contract: 'TrancheMarket',
      }))) as Promise<bigint[]>,
    ]);
    return Array.from({ length: n }, (_, i) => ((held[i] ?? 0n) > locked[i] ? (held[i] ?? 0n) - locked[i] : 0n));
  }

  /**
   * What returning `fraction` of the market (raw, 1e18 = the whole market; or 'max': the largest your unlocked shares
   * make) pays `user` (default the signer) now, after the sell fee less the part of your own mint fee not earned back
   * yet: sold in one piece, and in the slices `returnSet` would use. `blocked` says why `returnSet` would refuse it now
   * ('Sets closed', 'Set shares': not enough unlocked shares of an outcome, 'set too small', 'leaves dust': less than
   * one unit of the main would stay in the pot, 'fraction'). Public markets only.
   */
  async quoteReturnSet(market: Address, fraction: bigint | 'max', opts: QuoteReturnSetOptions | null = {}): Promise<ReturnSetQuote> {
    const o = optsOf(opts, QUOTE_RETURN_SET_KEYS);
    market = toAddress(market, 'market');
    const fIn = fraction === 'max' ? 'max' : returnFractionArg(fraction);
    const user = o.user == null ? this.account : toAddress(o.user, 'user');
    const md = await this.publicMarket(market);
    const plan = await this.returnPlan(market, md, user, fIn);
    const sliced = plan.tokens === 0n ? null : await this.slicedReturn(market, md, user, plan.tokens, null);
    const [pairOf, tokensOf] = await this.marketFormatters(market, md);
    return {
      fraction: plan.fraction, tokens: tokensOf(plan.tokens), fee: pairOf(plan.fee), waived: pairOf(plan.waived), pairOut: pairOf(plan.pairOut),
      slices: sliced?.slices ?? 1, slicedPairOut: pairOf(sliced?.pairOut ?? 0n), blocked: plan.blocked,
    };
  }

  /**
   * A return of `fIn` by `user`: the size ('max' sized from holdings, never from the minted size, and lowered when it
   * would leave dust), the one-sale quote and why the host would refuse it now.
   */
  private async returnPlan(market: Address, md: MarketData, user: Address, fIn: bigint | 'max') {
    const host = this.address;
    const [{ outs, pot }, unit, setsBlock] = await Promise.all([this.setOutcomes(market, md), this.mainUnit(md), this.setsBlock(market, md)]);
    const unlocked = await this.unlockedShares(market, user, outs.length);
    let fraction = fIn === 'max' ? maxFractionOf(outs, unlocked) : fIn;
    if (fIn === 'max' && fraction > 0n && fraction < ONE) fraction = shrinkForDust(fraction, md.generalPot, outs, pot, unit.tokens);
    let blocked: SetBlock | null = setsBlock ?? returnBlock(fraction, md.generalPot, outs, unlocked, unit.tokens);
    let tokens = 0n;
    let fee = 0n;
    let waived = 0n;
    let pairOut = 0n;
    if (fraction > 0n && fraction <= ONE) {
      [tokens, fee, waived, pairOut] = await this.publicClient.readContract({
        address: this.readerAddress, abi: TrancheReaderAbi, functionName: 'quoteReturnSet', args: [host, market, fraction, user],
      });
      if (!blocked && pairOut === 0n) blocked = { reason: 'set too small', message: 'This return would be paid nothing: return more.' };
    }
    return { fraction, tokens, fee, waived, pairOut, blocked, unlocked };
  }

  /**
   * A sliced return of `tokens` market tokens by `user`: the slices (given, else the recommendation for that size) and
   * what they pay after the sell fee and the waiver (the same rule as the one-sale quote).
   */
  private async slicedReturn(market: Address, md: MarketData, user: Address, tokens: bigint, slicesIn: number | null): Promise<{ slices: number; pairOut: bigint }> {
    let slices = slicesIn;
    if (slices == null) {
      const r = await this.reader.quoteRedemption(market, tokens);
      slices = Math.min(Math.max(r.recommendedSlices, 1), MAX_RETURN_SLICES);
    }
    const [sim, rate, earn] = await Promise.all([
      this.reader.simulateSlicedSell(market, tokens, slices),
      this.client.taxes.getTaxRate(market, user),
      this.publicClient.readContract({ address: this.address, abi: TrancheMarketAbi, functionName: 'earnBackOf', args: [market, user] }),
    ]);
    void md;
    let fee = (sim.totalOut * BigInt(rate)) / 10_000n;
    const [paid, collected] = earn;
    let waived = paid > collected ? paid - collected : 0n;
    if (waived > fee) waived = fee;
    fee -= waived;
    return { slices, pairOut: sim.totalOut - fee };
  }

  /**
   * Return a set: `fraction` of every outcome's shares (raw, 1e18 = the whole market; or 'max': the largest your
   * unlocked shares make, sized from your holdings, never from the minted size) for that share of the pot, sold to the
   * pair asset in `slices` (1-25; default: the recommendation for the size). Your sell fee comes off, waived up to the
   * part of your own mint fee you have not earned back. Refused before sending: sets not open ('Sets closed'), a fraction
   * out of range ('fraction'), not enough unlocked shares of an outcome ('Set shares': cancel listings first), an outcome
   * with no shares, a part return taking an outcome's last share, or a return paid nothing ('set too small'), a return
   * leaving less than one unit of the main in the pot ('leaves dust': return a little less, or the whole market), slices
   * ('slices 1-25'), an explicit `minOut` above the quote ('minOut'), a paused pair asset. `minOut` defaults to the quote
   * of the slices sent, less the slippage. A 'max' return that a mint by someone else breaks between the read and the
   * send is sized again once.
   */
  async returnSet(market: Address, fraction: bigint | 'max', opts: ReturnSetOptions | null = {}): Promise<ReturnSetResult> {
    const o = optsOf(opts, RETURN_SET_KEYS);
    market = toAddress(market, 'market');
    const fIn = fraction === 'max' ? 'max' : returnFractionArg(fraction);
    const slicesIn = o.slices ?? null;
    if (slicesIn !== null && (typeof slicesIn !== 'number' || !Number.isInteger(slicesIn) || slicesIn < 1 || slicesIn > MAX_RETURN_SLICES)) {
      throw new ValidationError('slices 1-25', `slices must be 1-${MAX_RETURN_SLICES}; got ${String(slicesIn)}.`);
    }
    const minOutIn = optUint(o.minOut ?? undefined, 'minOut');
    if (minOutIn === 0n) throw new ValidationError('minOut', 'A zero minOut is never sent; omit it to derive it from a quote.');
    if (o.slippageBps != null) validateSlippageBps(o.slippageBps);
    const me = this.account;
    const md = await this.publicMarket(market);
    if (await isAssetPaused(this.client, md.pairAsset)) {
      throw pairAssetPaused(md.pairAsset, (await this.client.mains.get(md.main)).pairSymbol, 'no set can be returned (it is paid out in it)');
    }
    const [pairOf, tokensOf] = await this.marketFormatters(market, md);
    /** `fresh`: read the market again first (a retry: the mint that broke the first try also moved the pot). */
    const attempt = async (fresh: boolean) => {
      const m = fresh ? await this.publicMarket(market) : md;
      const plan = await this.returnPlan(market, m, me, fIn);
      if (plan.blocked) throw new ValidationError(plan.blocked.reason, plan.blocked.message);
      const sliced = await this.slicedReturn(market, m, me, plan.tokens, slicesIn);
      if (sliced.pairOut === 0n) throw new ValidationError('set too small', 'This return would be paid nothing in these slices: return more, or use fewer slices.');
      if (minOutIn !== undefined && minOutIn > sliced.pairOut) {
        throw new ValidationError('minOut', `minOut ${minOutIn} is above what this return pays now (${sliced.pairOut}): lower it, or omit it.`);
      }
      const minOut = minOutIn ?? minWithSlippage(sliced.pairOut, o.slippageBps ?? this.client.slippageBps.trade);
      if (minOut === 0n) throw new ValidationError('minOut', `The quote (${sliced.pairOut}) rounds to a zero minOut: return more.`);
      const tx = await this.send({
        address: this.address, abi: TrancheMarketAbi, functionName: 'returnSet', args: [market, plan.fraction, BigInt(sliced.slices), minOut],
        contract: this.contractName,
      });
      return { tx, fraction: plan.fraction, slices: sliced.slices, minOut };
    };
    let r: Awaited<ReturnType<typeof attempt>>;
    try {
      r = await attempt(false);
    } catch (e) {
      if (fIn !== 'max' || !(e instanceof BasisContractError) || e.reason !== 'Set shares') throw e;
      r = await attempt(true);
    }
    const { tx } = r;
    const ev = this.events(tx, TrancheMarketAbi, 'SetReturned', this.address).find((e) => isAddressEqual(e.marketToken, market) && isAddressEqual(e.user, me));
    if (!ev) addMissingEventWarning(tx, this.contractName, 'SetReturned', ['tokens', 'fee', 'waived', 'pairOut', 'shares']);
    return {
      ...tx, fraction: r.fraction, slices: r.slices, minOut: pairOf(r.minOut),
      tokens: ev ? tokensOf(ev.tokens) : null, fee: ev ? pairOf(ev.fee) : null, waived: ev ? pairOf(ev.waived) : null,
      pairOut: ev ? pairOf(ev.pairOut) : null, shares: ev ? [...ev.shares] : null,
    };
  }

  /**
   * A wallet's (default the signer) set-minting fees on a public market and what it has earned back from its buyers'
   * fees: `paid`, `collected` and `left` (how much more it can still be paid), in the pair asset. While `left` is above
   * 0 the fee buyers pay on your sales on that market goes to you, up to `left`.
   */
  async getEarnBack(market: Address, wallet?: Address | null): Promise<EarnBackInfo> {
    market = toAddress(market, 'market');
    const who = wallet == null ? this.account : toAddress(wallet, 'wallet');
    const md = await this.publicMarket(market);
    const [[paid, collected, left], [pairOf]] = await Promise.all([
      this.publicClient.readContract({ address: this.address, abi: TrancheMarketAbi, functionName: 'earnBackOf', args: [market, who] }),
      this.marketFormatters(market, md),
    ]);
    return { paid: pairOf(paid), collected: pairOf(collected), left: pairOf(left) };
  }

  /**
   * Look for a set the market's offers make between them, for you to match (`matchSet`): one buy offer on every outcome
   * (markets of at most 24 outcomes), or a buy offer on one outcome plus an offer against it. Each piece pays its own
   * price and fee out of its locked money; you pay nothing and keep the market tokens left over. Each outcome takes its
   * best-priced offer, passing over one too small to make a match that leaves `minSurplus`. Every cover is sized to the
   * most the pieces' sizes and money pay for (so the smallest piece is used up), checked by a simulation of the match
   * itself, and halved up to six times when it leaves less than `minSurplus` (default 1: anything). Returns the plan
   * that leaves the most (valued in the pair asset), or null when none does. Refused when sets are not open ('Sets
   * closed') or the market token is still in its presale ('Frozen'). Reads every offer of the market.
   */
  async findSetMatch(market: Address, opts: FindSetMatchOptions | null = {}): Promise<SetMatchPlan | null> {
    const o = optsOf(opts, FIND_SET_MATCH_KEYS);
    market = toAddress(market, 'market');
    const minSurplus = optUint(o.minSurplus ?? undefined, 'minSurplus') ?? 1n;
    if (o.slippageBps != null) validateSlippageBps(o.slippageBps);
    const md = await this.publicMarket(market);
    await this.requireMatchOpen(market, md);
    const host = this.address;
    const caller = this.client.account ?? md.creator;
    const [{ outs, pot }, unit, offers, bundles, pairPrice] = await Promise.all([
      this.setOutcomes(market, md),
      this.mainUnit(md),
      this.client.orderBook.getBuyOffers(market, { activeOnly: true, host: 'public' }),
      this.readBundles(market),
      this.publicClient.readContract({ address: market, abi: FactoryTokenAbi, functionName: 'getPairPrice' }),
    ]);
    const n = outs.length;
    if (pot === 0n || outs.some((x) => x.circulatingShares === 0n)) return null;
    const ceilings = await multicall(this.client, outs.map((_, i): MulticallRead => ({
      address: host, abi: TrancheMarketAbi, functionName: 'bookCeiling', args: [market, i], contract: 'TrancheMarket',
    }))) as (readonly [bigint, boolean])[];
    const unitCeiling = (9_900n * 10n ** 14n * pairPrice) / unit.pairUnit;
    const rates = new Map<string, bigint>();
    const rateOf = async (buyer: Address) => {
      const k = buyer.toLowerCase();
      if (!rates.has(k)) rates.set(k, BigInt(await this.client.taxes.getTaxRate(market, buyer)));
      return rates.get(k)!;
    };
    const affordable = async (buyer: Address, escrow: bigint, price: bigint) => (escrow * ONE * ONE * 10_000n) / (price * unit.pairUnit * (10_000n + await rateOf(buyer)));
    const offersOn: MatchPiece[][] = Array.from({ length: n }, () => []);
    for (const b of offers) {
      if (isAddressEqual(b.buyer, caller) || b.pricePerShare > ceilings[b.outcomeId][0]) continue;
      const capacity = minOf(b.amount, await affordable(b.buyer, b.escrow, b.pricePerShare));
      if (capacity > 0n) offersOn[b.outcomeId].push({ kind: 'offer', id: b.offerId, outcome: b.outcomeId, price: b.pricePerShare, capacity });
    }
    const all = (1n << BigInt(n)) - 1n;
    const againstOn: MatchPiece[][] = Array.from({ length: n }, () => []);
    for (const b of bundles) {
      if (isAddressEqual(b.buyer, caller) || b.price > unitCeiling) continue;
      const missing = all ^ b.mask;
      if (b.mask & ~all || missing === 0n || (missing & (missing - 1n)) !== 0n) continue;
      const x = missing.toString(2).length - 1;
      const capacity = minOf(b.units, await affordable(b.buyer, b.escrow, b.price));
      if (capacity > 0n) againstOn[x].push({ kind: 'bundle', id: b.bundleId, outcome: x, price: b.price, capacity });
    }
    const best1st = (a: MatchPiece, b: MatchPiece) => (b.price > a.price ? 1 : b.price < a.price ? -1 : b.capacity > a.capacity ? 1 : b.capacity < a.capacity ? -1 : 0);
    for (const list of [...offersOn, ...againstOn]) list.sort(best1st);
    const covers: { kind: SetMatchPlan['kind']; pieces: MatchPiece[] }[] = [];
    const addCover = (kind: SetMatchPlan['kind'], slots: MatchPiece[][]) => {
      const pieces = pickMatch(slots, outs, pot, unit.pairUnit, pairPrice, minSurplus);
      if (pieces) covers.push({ kind, pieces });
    };
    if (n <= MAX_MATCH_PIECES) addCover('offers', offersOn);
    for (let x = 0; x < n; x++) addCover('yesNo', [offersOn[x], againstOn[x]]);
    const [pairOf, tokensOf] = await this.marketFormatters(market, md);
    let best: SetMatchPlan | null = null;
    for (const cover of covers) {
      let f = matchFraction(cover.pieces, outs, pot);
      for (let i = 0; i <= MATCH_HALVINGS && f > 0n; i++, f /= 2n) {
        const plan = await this.priceMatch(market, md, cover.kind, cover.pieces, f, outs, pot, unit.pairUnit, minSurplus, o.slippageBps ?? null, caller, pairOf, tokensOf);
        if (!plan) continue;
        if (!best || plan.surplusValue.raw > best.surplusValue.raw) best = plan;
        break;
      }
    }
    return best;
  }

  /**
   * One sized cover: what it pays in and buys (quotes), the surplus it leaves (at least `minSurplus`), then a simulation
   * of `matchSet` with the floor it would send and a gas estimate within one transaction. Null when it does not work.
   */
  private async priceMatch(
    market: Address, md: MarketData, kind: SetMatchPlan['kind'], pieces: readonly MatchPiece[], f: bigint, outs: readonly SetOutcome[],
    pot: bigint, pairUnit: bigint, minSurplus: bigint, slippageBps: number | null, caller: Address, pairOf: AmountOf, tokensOf: AmountOf,
  ): Promise<SetMatchPlan | null> {
    const cost = ceilDiv(pot * f, ONE);
    let pairIn = 0n;
    for (const p of pieces) {
      const amount = p.kind === 'offer' ? (outs[p.outcome].circulatingShares * f) / ONE : cost;
      if (amount === 0n || amount > p.capacity) return null;
      const base = (amount * p.price * pairUnit) / (ONE * ONE);
      if (base === 0n) return null;
      pairIn += base;
    }
    const [tokensIn] = await this.publicClient.readContract({
      address: this.readerAddress, abi: TrancheReaderAbi, functionName: 'quoteMintSet', args: [this.address, market, md.pairAsset, pairIn, zeroAddress],
    });
    if (tokensIn <= cost || tokensIn - cost < minSurplus) return null;
    const surplus = tokensIn - cost;
    const floor = minWithSlippage(surplus, slippageBps ?? this.client.slippageBps.trade);
    const sendMin = floor > minSurplus ? floor : minSurplus;
    const offerIds = pieces.filter((p) => p.kind === 'offer').map((p) => p.id);
    const bundleIds = pieces.filter((p) => p.kind === 'bundle').map((p) => p.id);
    const call = { address: this.address, abi: TrancheMarketAbi, functionName: 'matchSet', args: [market, offerIds, bundleIds, f, sendMin], account: caller } as const;
    try {
      await this.publicClient.simulateContract(call);
      const gas = await this.publicClient.estimateContractGas(call);
      if (gas > TX_GAS_LIMIT) return null;
    } catch {
      return null;
    }
    const value = await this.reader.valueInPairAsset(this.address, market, surplus);
    return {
      market, kind, offerIds, bundleIds, fraction: f, cost: tokensOf(cost), pairIn: pairOf(pairIn), surplus: tokensOf(surplus),
      surplusValue: value, minSurplus: sendMin,
    };
  }

  /** The open offers against outcomes of `market` (bundle offers): id, buyer, outcomes mask, units, price, escrow. */
  private async readBundles(market: Address): Promise<{ bundleId: bigint; buyer: Address; mask: bigint; units: bigint; price: bigint; escrow: bigint }[]> {
    const host = this.address;
    const next = await this.publicClient.readContract({ address: host, abi: TrancheMarketAbi, functionName: 'nextBundleOfferId', args: [market] });
    const ids: bigint[] = [];
    for (let id = 0n; id < next; id++) ids.push(id);
    const rows = await multicall(this.client, ids.map((id): MulticallRead => ({
      address: host, abi: TrancheMarketAbi, functionName: 'marketBundleOffers', args: [market, id], contract: 'TrancheMarket',
    }))) as (readonly [Address, boolean, bigint, bigint, bigint, bigint])[];
    return ids.flatMap((bundleId, i) => {
      const [buyer, active, mask, units, price, escrow] = rows[i];
      return active ? [{ bundleId, buyer, mask, units, price, escrow }] : [];
    });
  }

  /** Matching needs sets open and a market token past its presale ('Sets closed' / 'Frozen'). */
  private async requireMatchOpen(market: Address, md: MarketData): Promise<void> {
    const block = await this.setsBlock(market, md);
    if (block) throw new ValidationError(block.reason, block.message);
    if (await this.publicClient.readContract({ address: market, abi: FactoryTokenAbi, functionName: 'frozen' })) {
      throw new ValidationError('Frozen', `Market token ${market} is still in its presale: offers can't be matched into sets until it ends.`);
    }
  }

  /**
   * Match offers into a set (a plan from `findSetMatch`, or your own: `offerIds`, `bundleIds`, `fraction`): together
   * they must cover every outcome once, at most 24 pieces. Each piece pays its own price and fee out of its locked
   * money; you pay nothing and keep the market tokens left over, at least `minSurplus` (default the plan's; never under
   * 1: a match that leaves nothing is refused). Always simulated before sending (the send pipeline simulates; a piece
   * filled or cancelled meanwhile shows as its reason). Refused before sending: sets not open ('Sets closed'), a
   * presale token ('Frozen'), a plan that is not one ('plan'), no pieces or more than 24 ('pieces'), a piece twice
   * ('option twice').
   */
  async matchSet(market: Address, plan: Pick<SetMatchPlan, 'offerIds' | 'bundleIds' | 'fraction'> & { minSurplus?: bigint | null }, opts: MatchSetOptions | null = {}): Promise<MatchSetResult> {
    const o = optsOf(opts, MATCH_SET_KEYS);
    market = toAddress(market, 'market');
    const p: unknown = plan;
    if (typeof p !== 'object' || p === null || Array.isArray(p)) throw new ValidationError('plan', 'plan must be { offerIds, bundleIds, fraction } (findSetMatch returns one).');
    const pl = p as { offerIds?: unknown; bundleIds?: unknown; fraction?: unknown; minSurplus?: unknown };
    const ids = (v: unknown, field: string): bigint[] => {
      if (v == null) return [];
      if (!Array.isArray(v)) throw new ValidationError('plan', `plan.${field} must be an array of ids.`);
      return v.map((x) => toUint(x as bigint | number, field));
    };
    const offerIds = ids(pl.offerIds, 'offerIds');
    const bundleIds = ids(pl.bundleIds, 'bundleIds');
    const fraction = toUint(pl.fraction as bigint | number, 'fraction');
    if (fraction === 0n) throw new ValidationError('set too small', 'A match of fraction 0 makes no set.');
    const pieces = offerIds.length + bundleIds.length;
    if (pieces === 0 || pieces > MAX_MATCH_PIECES) throw new ValidationError('pieces', `A match takes 1 to ${MAX_MATCH_PIECES} pieces; got ${pieces}.`);
    if (new Set(offerIds.map(String)).size !== offerIds.length || new Set(bundleIds.map(String)).size !== bundleIds.length) {
      throw new ValidationError('option twice', 'A piece may appear once per match.');
    }
    const minIn = o.minSurplus ?? (pl.minSurplus as bigint | null | undefined) ?? 1n;
    const minSurplus = toUint(minIn, 'minSurplus');
    if (minSurplus === 0n) throw new ValidationError('minSurplus', 'A match must leave you something: minSurplus is at least 1.');
    const me = this.account;
    const md = await this.publicMarket(market);
    await this.requireMatchOpen(market, md);
    const [pairOf, tokensOf] = await this.marketFormatters(market, md);
    const tx = await this.send({
      address: this.address, abi: TrancheMarketAbi, functionName: 'matchSet', args: [market, offerIds, bundleIds, fraction, minSurplus],
      contract: this.contractName,
    });
    const ev = this.events(tx, TrancheMarketAbi, 'SetMatched', this.address).find((e) => isAddressEqual(e.marketToken, market) && isAddressEqual(e.matcher, me));
    if (!ev) addMissingEventWarning(tx, this.contractName, 'SetMatched', ['cost', 'pairIn', 'tokensIn', 'surplus', 'shares']);
    return {
      ...tx, fraction, minSurplus: tokensOf(minSurplus),
      cost: ev ? tokensOf(ev.cost) : null, pairIn: ev ? pairOf(ev.pairIn) : null, tokensIn: ev ? tokensOf(ev.tokensIn) : null,
      surplus: ev ? tokensOf(ev.surplus) : null, shares: ev ? [...ev.shares] : null,
    };
  }

  /** The reader's address (TrancheReader). */
  private get readerAddress(): Address {
    return this.require(this.client.addresses.trancheReader, 'TrancheReader');
  }
}
