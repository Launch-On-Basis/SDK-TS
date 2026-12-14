import { Address, concat, encodeAbiParameters, encodePacked, Hex, hexToBigInt, keccak256, recoverTypedDataAddress, size, stringToHex } from 'viem';
import { ValidationError } from './errors';
import { optionKeys, optsOf } from './opts';
import { checkText, toAddress, toUint } from './units';

/**
 * `eventEnd` for "the result can come in any time" (before betting closes: the first proposal, or a private market's
 * first vote, closes betting). One fixed value, so a retry of the same market is the same signed content. PY:
 * RESULT_ANY_TIME.
 */
export const RESULT_ANY_TIME = 1n;

/** EIP-712 domain name/version of both market hosts; `verifyingContract` is the host, so each host needs its own signature. */
export const MARKET_APPROVAL_DOMAIN = { name: 'BASIS Markets', version: '1' } as const;

export const MARKET_APPROVAL_TYPES = {
  MarketApproval: [
    { name: 'creator', type: 'address' },
    { name: 'contentHash', type: 'bytes32' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;

/** secp256k1 n/2: a signature with a higher `s` is refused. */
const HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

/** Which host an approval is for: `public` (settled by the resolver) or `private` (settled by the creator's panel). */
export type MarketType = 'public' | 'private';

/** The exact values BASIS signed. Submit them to `createMarket` unchanged. */
export interface MarketApprovalSigned {
  name: string;
  symbol: string;
  outcomes: string[];
  /** When betting closes, unix seconds (0 = open-ended): part of what is signed. */
  endTime?: number | bigint;
  /** When the result is due, unix seconds (0 = when betting closes; 1 = any time): part of what is signed. */
  eventEnd?: number | bigint;
  /** Each answer's own betting close ([] = none; 0 = with the market): part of what is signed (public markets). */
  optionCloses?: (number | bigint)[];
}

/** An approval ready for `createMarket`: signature, deadline (unix seconds) and the signed strings. */
export interface MarketApproval {
  signature: Hex;
  deadline: bigint;
  signed: MarketApprovalSigned;
}

/** `POST /api/v1/markets/approve` request body. */
export interface ApproveMarketParams {
  marketType: MarketType;
  name: string;
  symbol: string;
  description?: string;
  outcomes: string[];
  /** When betting closes, unix seconds (0 = open-ended): the signature covers it. */
  endTime?: number | bigint;
  /**
   * When the result is due, unix seconds: 0 (the default) = when betting closes, `RESULT_ANY_TIME` (1) = it can come in
   * any time before the close, a later time = from then. Needs a dated market. The signature covers it.
   */
  eventEnd?: number | bigint;
  /**
   * Public markets: each answer's own betting close, one per answer (0 = with the market), or [] (the default) when no
   * answer closes early. Private markets send []. The signature covers it.
   */
  optionCloses?: (number | bigint)[];
  /** Optional, not part of the review: lets the route check the seed rule before spending a screening. */
  main?: Address;
  /** Raw pair-asset seed (optional, with `main`): a whole number (bigint, or a safe-integer number). */
  seedAmount?: number | bigint;
  /** Private host only: invite-only market (selects the private-event seed floor), with `main`. */
  privateEvent?: boolean;
}

/** Approved: pass `signed.*`, `deadline` and `signature` to `createMarket` on `verifyingContract`, from the same wallet. */
export interface MarketApprovalGranted {
  approved: true;
  decision: 'approve';
  marketType: MarketType;
  signed: MarketApprovalSigned;
  signature: Hex;
  /** Unix seconds (a JSON number on the wire). */
  deadline: bigint;
  contentHash: Hex;
  verifyingContract: Address;
  /** Who signed the approval. */
  signer: Address;
  chainId?: number;
  /** The market host to call `createMarket` on (= `verifyingContract`). */
  host?: Address;
  escalated?: boolean;
  model?: string;
}

/** BASIS refused the market (HTTP 200). */
export interface MarketApprovalRejected {
  approved: false;
  decision: 'reject';
  category?: string;
  reason?: string;
  escalated?: boolean;
  model?: string;
  cached?: boolean;
}

/** `approveMarket`'s answer. A route error (400/401/413/429/500/503) throws BasisApiError with its `code` instead. */
export type MarketApprovalResponse = MarketApprovalGranted | MarketApprovalRejected;

/** What a value is in a refusal message (`typeof`; null is 'null'), as the API's outcomes check words it. */
const kindOf = (v: unknown): string => (v === null ? 'null' : typeof v);

/** A list of unix-seconds values (`field`): an array of whole numbers (`toUint`), else `ValidationError(field)`. */
function secondsList(v: unknown, field: string): bigint[] {
  if (v == null) return [];
  if (!Array.isArray(v)) throw new ValidationError(field, `${field} must be an array of unix seconds ([] for none), got ${kindOf(v)}.`);
  return v.map((c) => toUint(c as number | bigint, field));
}

/**
 * The approval's `contentHash` of a market, as the host computes it:
 * `content5 = keccak256(abi.encode(keccak(name), keccak(symbol), keccak(concat(keccak(option_i))), endTime, eventEnd))`,
 * and with per-answer closes (public host) `keccak256(abi.encode(content5, keccak256(abi.encodePacked(optionCloses))))`.
 * The private host always signs `content5` (pass no `optionCloses`, or []).
 * The values are hashed exactly as given: `0` and `endTime` in `optionCloses` (or `eventEnd` equal to `endTime`) mean the
 * same market on chain but hash differently. `createMarket` and `approveMarket` send the one canonical form
 * (`canonicalMarketTimes`).
 * `name` and `symbol` must be strings and `outcomes` an array of strings (anything else is `ValidationError` 'name' /
 * 'symbol' / 'outcomes', never converted to text). They are hashed as UTF-8, so each must be well-formed text: a lone
 * surrogate is refused with the same rules (`checkText`; it would hash as U+FFFD, PY cannot encode it). The times are
 * whole numbers of seconds (`ValidationError` 'endTime' / 'eventEnd' / 'optionCloses'); left out or null: 0 / []. Same
 * rules and messages in PY.
 */
export function marketContentHash(
  name: string, symbol: string, outcomes: readonly string[], endTime: bigint | number | null = 0n, eventEnd: bigint | number | null = 0n,
  optionCloses: readonly (bigint | number)[] | null = null,
): Hex {
  for (const [v, field] of [[name as unknown, 'name'], [symbol as unknown, 'symbol']] as const) {
    if (typeof v !== 'string') throw new ValidationError(field, `${field} must be a string, got ${kindOf(v)}.`);
  }
  const list: unknown = outcomes;
  if (!Array.isArray(list) || list.some((o) => typeof o !== 'string')) {
    const got = Array.isArray(list) ? 'an array with a non-string entry' : kindOf(list);
    throw new ValidationError('outcomes', `outcomes must be an array of answer strings, got ${got}.`);
  }
  checkText(name, 'name');
  checkText(symbol, 'symbol');
  for (const o of outcomes) checkText(o, 'outcomes');
  const end = endTime == null ? 0n : toUint(endTime, 'endTime');
  const ev = eventEnd == null ? 0n : toUint(eventEnd, 'eventEnd');
  const closes = secondsList(optionCloses, 'optionCloses');
  const h = (s: string) => keccak256(stringToHex(s));
  const optionsHash = keccak256(outcomes.length ? concat(outcomes.map(h)) : '0x');
  const content5 = keccak256(encodeAbiParameters(
    [{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'uint256' }],
    [h(name), h(symbol), optionsHash, end, ev],
  ));
  if (closes.length === 0) return content5;
  const closesHash = keccak256(encodePacked(['uint256[]'], [closes]));
  return keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }], [content5, closesHash]));
}

/** A market's two times and per-answer closes, in the one canonical form the hosts and the approval signer use. */
export interface MarketTimes {
  /** When betting closes; 0 = open-ended. */
  endTime: bigint;
  /** When the result is due: 0 = when betting closes; `RESULT_ANY_TIME` (1) = any time; a later time = from then. */
  eventEnd: bigint;
  /** [] when no answer closes early; else one per answer, 0 = with the market (never `endTime` itself). */
  optionCloses: bigint[];
}

/**
 * The canonical form of a market's times (the signed hash is over the values as sent, so one market must have one
 * spelling): `eventEnd` equal to `endTime` becomes 0; `optionCloses` entries equal to `endTime` become 0, and a list of
 * only 0s becomes []. A private market takes no per-answer closes (a list with one is `ValidationError('optionCloses')`).
 * Nothing else is changed or checked here (an `eventEnd` on an open-ended market is the create's refusal). Whole numbers
 * only (`ValidationError` 'endTime' / 'eventEnd' / 'optionCloses'). Same rules in PY (`canonical_market_times`).
 */
export function canonicalMarketTimes(
  endTime: bigint | number, eventEnd: bigint | number | null | undefined, optionCloses: readonly (bigint | number)[] | null | undefined,
  marketType: MarketType = 'public',
): MarketTimes {
  const end = toUint(endTime, 'endTime');
  let ev = eventEnd == null ? 0n : toUint(eventEnd, 'eventEnd');
  if (end !== 0n && ev === end) ev = 0n;
  let closes = secondsList(optionCloses, 'optionCloses').map((c) => (end !== 0n && c === end ? 0n : c));
  if (closes.every((c) => c === 0n)) closes = [];
  if (marketType === 'private' && closes.length) {
    throw new ValidationError('optionCloses', 'Answers cannot close on their own dates on a private market: send optionCloses [] (or leave it out).');
  }
  return { endTime: end, eventEnd: ev, optionCloses: closes };
}

export interface VerifyMarketApprovalParams {
  /** The market host the approval is for (EIP-712 `verifyingContract`). */
  host: Address;
  chainId: number;
  /** The wallet that will send `createMarket` (`msg.sender`). */
  creator: Address;
  name: string;
  symbol: string;
  outcomes: readonly string[];
  /** When betting closes, as sent to `createMarket` (default 0, open-ended; null too). */
  endTime?: bigint | number | null;
  /** When the result is due, as sent to `createMarket` (default 0, at the close; null too). */
  eventEnd?: bigint | number | null;
  /** Each answer's own close, as sent to `createMarket` (default [], none; null too). The private host takes none. */
  optionCloses?: readonly (bigint | number)[] | null;
  deadline: bigint;
  signature: Hex;
  /** The signer the host accepts (read it from the host). The recovered signer must equal it. */
  expectedSigner: Address;
  /** The gateway's `contentHash`, when it sent one: must match the local hash. */
  contentHash?: Hex;
}
const VERIFY_MARKET_APPROVAL_KEYS = optionKeys<VerifyMarketApprovalParams>({
  host: true, chainId: true, creator: true, name: true, symbol: true, outcomes: true, endTime: true, eventEnd: true,
  optionCloses: true, deadline: true, signature: true, expectedSigner: true, contentHash: true,
});

/**
 * Check a market approval locally, the way the host will: a well-formed EIP-712 signature by `expectedSigner`, for
 * this host, creator, market strings, times (`endTime`, `eventEnd`, `optionCloses`, hashed as given: pass the values
 * that go on chain) and deadline.
 * Returns the recovered signer; throws `ValidationError` on any mismatch (a string that is not well-formed text: rule
 * 'name' / 'symbol' / 'outcomes', as `marketContentHash`). Does not check expiry or single use.
 * `host`, `creator` and `expectedSigner` are strict addresses (`toAddress`: a wrong checksum is refused, rule = the field).
 * A `params` that is not an object, or with a key `VerifyMarketApprovalParams` does not have, is
 * `ValidationError('options')` (null: every field missing, so 'host').
 */
export async function verifyMarketApproval(params: VerifyMarketApprovalParams): Promise<Address> {
  const p = optsOf(params, VERIFY_MARKET_APPROVAL_KEYS);
  const host = toAddress(p.host, 'host');
  const creator = toAddress(p.creator, 'creator');
  const expectedSigner = toAddress(p.expectedSigner, 'expectedSigner');
  const contentHash = marketContentHash(p.name, p.symbol, p.outcomes, p.endTime ?? 0n, p.eventEnd ?? 0n, p.optionCloses ?? null);
  if (p.contentHash && p.contentHash.toLowerCase() !== contentHash.toLowerCase()) {
    throw new ValidationError(
      'Invalid approval',
      `The approval's contentHash ${p.contentHash} does not match the name/symbol/outcomes/times being sent (${contentHash}): submit the signed values unchanged.`,
    );
  }
  if (!/^0x[0-9a-fA-F]*$/.test(p.signature) || size(p.signature) !== 65) {
    throw new ValidationError('Invalid approval', 'The approval signature must be 65 bytes (r, s, v).');
  }
  const s = hexToBigInt(`0x${p.signature.slice(66, 130)}`);
  const v = parseInt(p.signature.slice(130, 132), 16);
  if (v !== 27 && v !== 28) throw new ValidationError('Invalid approval', `The approval signature has v = ${v}; the host accepts only 27 or 28.`);
  if (s > HALF_N) throw new ValidationError('Invalid approval', 'The approval signature has a high s value; the host refuses it.');

  let recovered: Address;
  try {
    recovered = await recoverTypedDataAddress({
      domain: { ...MARKET_APPROVAL_DOMAIN, chainId: p.chainId, verifyingContract: host },
      types: MARKET_APPROVAL_TYPES,
      primaryType: 'MarketApproval',
      message: { creator, contentHash, deadline: p.deadline },
      signature: p.signature,
    });
  } catch (e) {
    throw new ValidationError('Invalid approval', `The approval signature cannot be recovered: ${(e as Error)?.message ?? e}`);
  }
  if (recovered.toLowerCase() !== expectedSigner.toLowerCase()) {
    throw new ValidationError(
      'Invalid approval',
      `The approval was signed by ${recovered}, not the host's approval signer ${expectedSigner}. ` +
      'It was issued for another wallet, host, chain or content, or by another key: request a new approval.',
    );
  }
  return recovered;
}
