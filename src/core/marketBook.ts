import { formatUnits, parseUnits } from 'viem';
import { ValidationError } from './errors';
import { toUint } from './units';

/** Book prices are whole pair-asset units per share, scaled by 1e18 (1e18 = one pair asset per share). */
export const PRICE_ONE = 10n ** 18n;
/** Lowest price the host takes: 0.001 of the pair asset per share (0 means market-priced, on a listing only). */
export const PRICE_MIN = PRICE_ONE / 1000n;
/** Highest price the host takes: 1,000,000 of the pair asset per share. */
export const PRICE_MAX = PRICE_ONE * 1_000_000n;
/** A set's size scale: 1e18 = the whole market. */
export const SET_ONE = 10n ** 18n;

/** ASCII whitespace only, as in PY (str.strip with the ASCII set). */
const trimAscii = (s: string) => s.replace(/^[\t\n\v\f\r ]+|[\t\n\v\f\r ]+$/g, '');

/**
 * Book price (pair asset per share) to a 1e18-scaled bigint, validated: 0.001 to 1,000,000, or 0 (market price) where
 * `allowZero` (a listing, a set's piece kept; buy offers and reprices need a price). A number/string like 0.42, or a
 * bigint already scaled. Rule 'pricePerShare'. Same rules in PY.
 */
export function parseBookPrice(v: number | string | bigint, allowZero = true): bigint {
  let raw: bigint;
  if (typeof v === 'bigint') raw = v;
  else {
    const s = trimAscii(String(v));
    if (!/^\d*\.?\d+$/.test(s)) throw new ValidationError('pricePerShare', `pricePerShare must be a decimal like 0.42 (or a 1e18-scaled bigint), got ${v}.`);
    try {
      raw = parseUnits(s, 18);
    } catch {
      throw new ValidationError('pricePerShare', `pricePerShare must be a decimal like 0.42, got ${v}.`);
    }
  }
  if (raw === 0n && !allowZero) {
    throw new ValidationError('pricePerShare', 'A price is needed here: between 0.001 and 1,000,000 of the pair asset per share (0 is not a price).');
  }
  if (raw !== 0n && (raw < PRICE_MIN || raw > PRICE_MAX)) {
    throw new ValidationError(
      'pricePerShare',
      `Limit price must be ${allowZero ? '0 (market price) or ' : ''}between 0.001 and 1,000,000 of the pair asset per share, got ${formatUnits(raw, 18)}.`,
    );
  }
  return raw;
}

/** An outcome's pot figures as the set rules read them (market tokens, shares). */
export interface SetOutcomeFigures {
  circulatingShares: bigint;
  totalCost: bigint;
}

/** A set fraction given by a caller: a whole number from 1 to 1e18 (the whole market). Rule 'fraction'. */
export function returnFractionArg(v: unknown): bigint {
  const f = toUint(v as bigint | number, 'fraction');
  if (f === 0n || f > SET_ONE) throw new ValidationError('fraction', `fraction is the share of the market to return: 1 to 1e18 (the whole market), or 'max'; got ${f}.`);
  return f;
}

/**
 * The largest set a wallet can return from its holdings: the smallest, over the outcomes, of
 * floor(unlocked_i x 1e18 / circulating_i), capped at 1e18 (the whole market). 0 when an outcome has no shares.
 * Never the minted fraction: a wallet's own set is f / (1 + f) of the market once it is in it.
 */
export function maxFractionOf(outs: readonly SetOutcomeFigures[], unlocked: readonly bigint[]): bigint {
  let f = SET_ONE;
  outs.forEach((o, i) => {
    if (o.circulatingShares === 0n) {
      f = 0n;
      return;
    }
    const fi = ((unlocked[i] ?? 0n) * SET_ONE) / o.circulatingShares;
    if (fi < f) f = fi;
  });
  return f;
}

/** The market tokens a return of `fraction` takes out of the pot: of the general pot and of each outcome's cost, rounded down. */
export function returnTokensOf(fraction: bigint, generalPot: bigint, outs: readonly SetOutcomeFigures[]): bigint {
  return outs.reduce((t, o) => t + (o.totalCost * fraction) / SET_ONE, (generalPot * fraction) / SET_ONE);
}

/**
 * Why the host would refuse a return of `fraction` by a wallet holding `unlocked` shares per outcome, or null (its own
 * order): 'fraction' (0 or above the whole market); per outcome 'set too small' (an outcome with no shares, or a part
 * return taking its last share) then 'Set shares' (not enough unlocked shares: cancel listings first); 'set too small'
 * (a return paid nothing); 'leaves dust' (a part return leaving less than one unit of the main, `minLeft` market
 * tokens, in the pot). The burn rounds up per outcome. Same rules and order in PY.
 */
export function returnBlock(
  fraction: bigint, generalPot: bigint, outs: readonly SetOutcomeFigures[], unlocked: readonly bigint[], minLeft: bigint,
): { reason: string; message: string } | null {
  if (fraction === 0n || fraction > SET_ONE) {
    return { reason: fraction === 0n ? 'set too small' : 'fraction', message: fraction === 0n ? 'Your unlocked shares make no set to return (an outcome you hold none of, or every share listed): buy or unlist the missing outcome first.' : `fraction ${fraction} is above the whole market (1e18).` };
  }
  for (let i = 0; i < outs.length; i++) {
    const circ = outs[i].circulatingShares;
    const burned = (circ * fraction + SET_ONE - 1n) / SET_ONE;
    if (burned === 0n || (fraction !== SET_ONE && burned >= circ)) {
      return { reason: 'set too small', message: burned === 0n ? `Outcome ${i} has no shares: no set can be returned.` : `A part return would take outcome ${i}'s last share: return a little less, or the whole market.` };
    }
    if ((unlocked[i] ?? 0n) < burned) {
      return { reason: 'Set shares', message: `Returning this set takes ${burned} shares of outcome ${i}; ${unlocked[i] ?? 0n} of yours are unlocked (cancel listings first, or return less).` };
    }
  }
  const tokens = returnTokensOf(fraction, generalPot, outs);
  if (tokens === 0n) return { reason: 'set too small', message: 'This return would be paid nothing: return more.' };
  const pot = outs.reduce((s, o) => s + o.totalCost, generalPot);
  const left = pot - tokens;
  if (left !== 0n && left < minLeft) {
    if (pot <= minLeft) {
      return { reason: 'leaves dust', message: `The pot holds ${pot} market tokens, not more than one unit of the main (${minLeft}): any part return would leave dust, so only the whole market can be returned.` };
    }
    return { reason: 'leaves dust', message: `This return would leave ${left} market tokens in the pot, under one unit of the main (${minLeft}): return a little less, or the whole market.` };
  }
  return null;
}

/**
 * A 'max' part return lowered until it leaves at least `minLeft` market tokens in the pot (a 'leaves dust' refusal
 * otherwise). Unchanged when it already does, or when it is the whole market. Also unchanged when no smaller part
 * return can leave that much (a pot of at most one unit of the main): `returnBlock` then refuses it as 'leaves dust'
 * (only the whole market can be returned), never as an empty set.
 */
export function shrinkForDust(fraction: bigint, generalPot: bigint, outs: readonly SetOutcomeFigures[], pot: bigint, minLeft: bigint): bigint {
  if (fraction >= SET_ONE || pot === 0n || pot <= minLeft) return fraction;
  let f = fraction;
  for (let i = 0; i < 4 && f > 0n; i++) {
    const left = pot - returnTokensOf(f, generalPot, outs);
    if (left === 0n || left >= minLeft) return f;
    const room = ((pot - minLeft) * SET_ONE) / pot;
    f = room > 0n ? (room < f ? room : f) - 1n : 0n;
  }
  return f > 0n ? f : fraction;
}
