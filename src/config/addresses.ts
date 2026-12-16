import { Address, getAddress, isAddress } from 'viem';
import { ValidationError } from '../core/errors';
import { didYouMean } from '../core/opts';

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as Address;

/**
 * One main token (STASIS, tNVDA+, ...) with its own pair asset.
 */
export interface MainEntry {
  /** Stable identifier, e.g. "stasis-usdg". */
  key: string;
  /** Display fallback only; read the real name/symbol from the main. */
  label: string;
  main: Address;
  pairAsset: Address;
  /** The vault for this main (`client.vault`). */
  vault: Address;
  pairSymbol?: string;
  pairDecimals?: number;
  /**
   * The supplyMultiplier that launches a token at about $1 on this main: the pair asset's USD price, for a pair asset
   * whose price never moves (a dollar coin, a paper play token). Left out for a live-priced pair asset.
   */
  dollarSupplyMultiplier?: number;
}

/**
 * Every address the SDK talks to on one chain. A zero address means "not deployed": the module using it throws
 * `NotDeployedError` without an RPC call.
 */
export interface AddressBook {
  swap: Address;
  factory: Address;
  taxes: Address;
  leverage: Address;
  /** Read-only quotes for a main (loans, leverage, main/pair conversions). */
  mainLens: Address;
  loanHub: Address;
  vesting: Address;
  liquidator: Address;
  hopExecutor: Address;
  /** Public prediction markets. */
  tranche: Address;
  /** Private prediction markets. */
  tranchePrivate: Address;
  resolver: Address;
  /** Optional: another public market host that `client.resolver` also serves. Absent / zero by default (none). */
  extraRankedHost?: Address;
  trancheReader: Address;
  redemptionReader: Address;
  /** Up/Down markets. */
  upDown: Address;
  /** The token resolver bonds are paid in. */
  bondToken: Address;
  wrappedNative: Address;
  /** The referral registry (`client.referrals`). */
  referrals: Address;
  /**
   * ERC-8004 Identity Registry: an outside contract at one address for the whole chain (both Robinhood books carry it).
   * Zero: agent calls throw `NotDeployedError`.
   */
  erc8004Registry: Address;
  mains: MainEntry[];
  /** `key` of the default main in `mains`. */
  defaultMain: string;
}

const Z = ZERO_ADDRESS;

/** All zeros: nothing deployed. */
export const EMPTY_ADDRESS_BOOK: AddressBook = {
  swap: Z, factory: Z, taxes: Z, leverage: Z, mainLens: Z, loanHub: Z, vesting: Z, liquidator: Z, hopExecutor: Z,
  tranche: Z, tranchePrivate: Z, resolver: Z, trancheReader: Z, redemptionReader: Z, upDown: Z,
  bondToken: Z, wrappedNative: Z, referrals: Z, erc8004Registry: Z,
  mains: [],
  defaultMain: 'stasis-usdg',
};

/**
 * Robinhood Chain (4663), the real-money site. Zero = not deployed yet: a module using it throws `NotDeployedError`
 * (Python mirror: basis/config/addresses.py).
 */
export const ROBINHOOD_ADDRESSES: AddressBook = {
  ...EMPTY_ADDRESS_BOOK,
  swap: ZERO_ADDRESS,
  factory: ZERO_ADDRESS,
  taxes: ZERO_ADDRESS,
  leverage: ZERO_ADDRESS,
  mainLens: ZERO_ADDRESS,
  loanHub: ZERO_ADDRESS,
  vesting: ZERO_ADDRESS,
  liquidator: ZERO_ADDRESS,
  hopExecutor: ZERO_ADDRESS,
  tranche: ZERO_ADDRESS,
  tranchePrivate: ZERO_ADDRESS,
  resolver: ZERO_ADDRESS,
  trancheReader: ZERO_ADDRESS,
  redemptionReader: ZERO_ADDRESS,
  upDown: ZERO_ADDRESS,
  bondToken: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168',
  wrappedNative: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73',
  referrals: '0xd324299e3487b5efcd6C431FD45363E41D41F151',
  erc8004Registry: '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432',
  mains: [
    {
      key: 'stasis-usdg', label: 'STASIS',
      main: '0x0000000000000000000000000000000000000000',
      pairAsset: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168',
      vault: '0x0000000000000000000000000000000000000000',
      pairSymbol: 'USDG', pairDecimals: 6, dollarSupplyMultiplier: 1,
    },
  ],
  defaultMain: 'stasis-usdg',
};

/**
 * Robinhood Chain (4663), the paper site: the same contracts at other addresses, on play tokens (tUSDG / tNVDA /
 * tETH). Zero = not deployed yet.
 */
export const ROBINHOOD_PAPER_ADDRESSES: AddressBook = {
  ...EMPTY_ADDRESS_BOOK,
  swap: '0x06ddc643C882A020444009d83511776184730B26',
  factory: '0xE5aa604E4F796551169cb16fa5eB4F9B79a7769E',
  taxes: '0xFf4552Ab3a1a175b0c8dF64E59144eE54ab3F712',
  leverage: '0x68193EA18448981Be1511C175211265B3C783e80',
  mainLens: '0x1811e63B0751a50c3ae9C73FF2BE15F1f696cfcc',
  loanHub: '0x7E545c2562c506848fc5d057581274dE65E14135',
  vesting: '0x8d59A68E5eD1587Baac8107D0Fea085F510e72A0',
  liquidator: '0xF50C94A0161727703eeADa9689D082dc14940518',
  hopExecutor: '0xf2ebC14db5EA603Ffa523Fe9A0aA12cA6a548eb0',
  tranche: '0x6C540d82d30e210B896e4a27607fa5bc5a82B112',
  tranchePrivate: '0x7943Ba12cB8f7c261201e8D4c88b15b0902Ea270',
  resolver: '0x0e3Ed3024a279a9bb4d60E1AF01cA2368fead7d8',
  trancheReader: '0xbC0dc854D041a69975c2cb808A6e257d60a92C67',
  redemptionReader: '0xE0262E6748e9c41DeffDDFEb787762CCefBBe344',
  upDown: '0xd802d4444f671E628f3980a186D240617F22F4A8',
  bondToken: '0x477b7223Ce57f920A5e8F215112362bDA0d2B1f9',
  wrappedNative: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73',
  referrals: '0xAB0E1e92Bfd4484140E0085231EcC4cB44228f6e',
  erc8004Registry: '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432',
  mains: [
    {
      key: 'stasis-usdg', label: 'STASIS',
      main: '0xF67A81FD67f70CE23ef549966d14f09e73A375c2',
      pairAsset: '0x477b7223Ce57f920A5e8F215112362bDA0d2B1f9',
      vault: '0x5ffDf1030160Fc11699fC363711427a2D5B7D669',
      pairSymbol: 'tUSDG', pairDecimals: 6, dollarSupplyMultiplier: 1,
    },
    {
      key: 'tnvdaplus-tnvda', label: 'tNVDA+',
      main: '0xDAe1DC94A2780226eF3B67e2b3ACf60BdffCc772',
      pairAsset: '0xc6614201D7789FCB5b7B782D58De19ea8B900821',
      vault: '0x5ffDf1030160Fc11699fC363711427a2D5B7D669',
      pairSymbol: 'tNVDA', pairDecimals: 18, dollarSupplyMultiplier: 200,
    },
    {
      key: 'tethplus-teth', label: 'tETH+',
      main: '0xb846F84A3bA5CB18131c3EF1D7cEDFB35ae12ad1',
      pairAsset: '0x7d2F1D4e3Af725CAE4D1b795352f3aB6323B1dED',
      vault: '0x5ffDf1030160Fc11699fC363711427a2D5B7D669',
      pairSymbol: 'tETH', pairDecimals: 18, dollarSupplyMultiplier: 2500,
    },
  ],
  defaultMain: 'stasis-usdg',
};

/** A valid address: `0x` + 40 hex digits (all lower, all upper, or a correct EIP-55 checksum). */
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const ZERO_RE = /^0x0{40}$/;

/**
 * "Not deployed": absent (undefined / null / '') or the zero address (`0x` + 40 zeros). The one zero check of the SDK
 * (PY `is_zero_address` is the same): a short form such as `0x0` is not an address, so it is not zero either (the
 * address book refuses it in `mergeAddressBook`).
 */
export const isZeroAddress = (a: string | undefined | null): boolean =>
  !a || (typeof a === 'string' && ZERO_RE.test(a));

/** Keys of single-contract addresses (every `AddressBook` key except `mains` / `defaultMain`), optional ones included. */
export const ADDRESS_KEYS = [
  'swap', 'factory', 'taxes', 'leverage', 'mainLens', 'loanHub', 'vesting', 'liquidator', 'hopExecutor', 'tranche',
  'tranchePrivate', 'resolver', 'trancheReader', 'redemptionReader', 'upDown', 'bondToken', 'wrappedNative',
  'referrals', 'erc8004Registry',
] as const;
/** Optional keys: absent / zero by default, passed with the `addresses` option only (PY `OPTIONAL_ADDRESS_KEYS`). */
export const OPTIONAL_ADDRESS_KEYS = ['extraRankedHost'] as const;
const MAIN_ENTRY_KEYS = new Set(['key', 'label', 'main', 'pairAsset', 'vault', 'pairSymbol', 'pairDecimals', 'dollarSupplyMultiplier']);

function bookAddress(v: unknown, where: string): Address {
  if (typeof v !== 'string' || !ADDRESS_RE.test(v)) {
    throw new ValidationError('addresses', `addresses.${where} must be an address (0x + 40 hex digits), got ${typeof v === 'string' ? JSON.stringify(v) : String(v)}.`);
  }
  const body = v.slice(2);
  if (body !== body.toLowerCase() && body !== body.toUpperCase() && !isAddress(v, { strict: true })) {
    throw new ValidationError('addresses', `addresses.${where} has a bad EIP-55 checksum (${v}): check it, or pass it all lower-case.`);
  }
  return getAddress(v.toLowerCase());
}

function bookMain(m: unknown, i: number): MainEntry {
  if (m === null || typeof m !== 'object' || Array.isArray(m)) {
    throw new ValidationError('addresses', `addresses.mains[${i}] must be an object, got ${String(m)}.`);
  }
  const e = m as Record<string, unknown>;
  for (const k of Object.keys(e)) {
    if (!MAIN_ENTRY_KEYS.has(k)) throw new ValidationError('addresses', `addresses.mains[${i}] has an unknown key "${k}".${didYouMean([k], [...MAIN_ENTRY_KEYS])}`);
  }
  if (typeof e.key !== 'string' || !e.key) throw new ValidationError('addresses', `addresses.mains[${i}].key must be a non-empty string.`);
  if (e.label != null && typeof e.label !== 'string') throw new ValidationError('addresses', `addresses.mains[${i}].label must be a string.`);
  if (e.pairSymbol != null && typeof e.pairSymbol !== 'string') {
    throw new ValidationError('addresses', `addresses.mains[${i}].pairSymbol must be a string.`);
  }
  if (e.pairDecimals != null && (typeof e.pairDecimals !== 'number' || !Number.isInteger(e.pairDecimals) || e.pairDecimals < 0 || e.pairDecimals > 255)) {
    throw new ValidationError('addresses', `addresses.mains[${i}].pairDecimals must be a whole number 0-255, got ${String(e.pairDecimals)}.`);
  }
  if (e.dollarSupplyMultiplier != null && (typeof e.dollarSupplyMultiplier !== 'number' || !Number.isInteger(e.dollarSupplyMultiplier) || e.dollarSupplyMultiplier < 1)) {
    throw new ValidationError('addresses', `addresses.mains[${i}].dollarSupplyMultiplier must be a whole number of at least 1, got ${String(e.dollarSupplyMultiplier)}.`);
  }
  const out: MainEntry = {
    key: e.key, label: (e.label as string | undefined) ?? e.key,
    main: bookAddress(e.main, `mains[${i}].main`),
    pairAsset: bookAddress(e.pairAsset, `mains[${i}].pairAsset`),
    vault: bookAddress(e.vault, `mains[${i}].vault`),
  };
  if (e.pairSymbol != null) out.pairSymbol = e.pairSymbol as string;
  if (e.pairDecimals != null) out.pairDecimals = e.pairDecimals as number;
  if (e.dollarSupplyMultiplier != null) out.dollarSupplyMultiplier = e.dollarSupplyMultiplier as number;
  return out;
}

/**
 * Shallow-merge overrides over a preset; `mains` is replaced as a whole when given. Every override is checked first
 * (`ValidationError('addresses')`): a plain `{ ... }` (a Map or a class instance is refused: read as an object it would
 * be empty, and the override lost without a word; PY: a dict), a known key only, addresses `0x` + 40 hex digits
 * (checksummed on the way in; the zero address = not deployed), `mains` entries with a key and their three addresses,
 * `defaultMain` a non-empty string. Overrides left out or null, and keys set to `undefined` or null, are skipped (null =
 * left out, as PY None).
 */
export function mergeAddressBook(base: AddressBook, overrides: Partial<AddressBook> | null = {}): AddressBook {
  if (overrides === null) overrides = {};
  const proto = typeof overrides === 'object' ? Object.getPrototypeOf(overrides) : undefined;
  if (typeof overrides !== 'object' || Array.isArray(overrides) || (proto !== Object.prototype && proto !== null)) {
    const got = typeof overrides === 'object' && !Array.isArray(overrides) ? 'an object that is not a plain { ... }' : String(overrides);
    throw new ValidationError('addresses', `addresses must be an object of address-book overrides, got ${got}.`);
  }
  const single = new Set<string>([...ADDRESS_KEYS, ...OPTIONAL_ADDRESS_KEYS]);
  const out: AddressBook = { ...base, mains: [...base.mains] };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined || v === null) continue;
    if (k === 'mains') {
      if (!Array.isArray(v)) throw new ValidationError('addresses', `addresses.mains must be an array, got ${String(v)}.`);
      out.mains = v.map((m, i) => bookMain(m, i));
    } else if (k === 'defaultMain') {
      if (typeof v !== 'string' || !v) throw new ValidationError('addresses', `addresses.defaultMain must be a non-empty string, got ${String(v)}.`);
      out.defaultMain = v;
    } else if (single.has(k)) {
      (out as unknown as Record<string, Address>)[k] = bookAddress(v, k);
    } else {
      const known = [...single, 'mains', 'defaultMain'];
      throw new ValidationError('addresses', `addresses has an unknown key "${k}" (known: ${known.join(', ')}).${didYouMean([k], known)}`);
    }
  }
  return out;
}
