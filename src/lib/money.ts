/**
 * Money in its original currency: amounts are whole minor units (pence for
 * GBP, yen for JPY) with an ISO 4217 code, so unlike currencies are never
 * added. Parsing, formatting and conversion use exact integer arithmetic.
 */

const KNOWN_CURRENCIES = new Set(Intl.supportedValuesOf('currency'));

/**
 * ISO 4217 minor units for currencies that do not use two decimal places.
 * Pinned here rather than read from the runtime's locale data, so stored
 * minor units always mean the same amount.
 */
const ISO_4217_DIGITS: Record<string, number> = {
  BHD: 3, IQD: 3, JOD: 3, KWD: 3, LYD: 3, OMR: 3, TND: 3,
  CLF: 4, UYW: 4,
  BIF: 0, CLP: 0, DJF: 0, GNF: 0, ISK: 0, JPY: 0, KMF: 0, KRW: 0, PYG: 0,
  RWF: 0, UGX: 0, UYI: 0, VND: 0, VUV: 0, XAF: 0, XOF: 0, XPF: 0,
};

/** The largest amount accepted, in minor units: far beyond any real price. */
const MAX_MINOR = 10 ** 12;

export class MoneyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MoneyError';
  }
}

/** The ISO 4217 code in upper case, or a MoneyError when it is not one. */
export function parseCurrency(value: unknown, field = 'Currency'): string {
  const code = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (!KNOWN_CURRENCIES.has(code)) {
    throw new MoneyError(`${field} must be an ISO 4217 currency code such as GBP`);
  }
  return code;
}

/** How many decimal places a currency's amounts have (2 for GBP, 0 for JPY). */
export function currencyDigits(currency: string): number {
  return ISO_4217_DIGITS[currency] ?? 2;
}

/**
 * Parses a non-negative amount such as "12.99" (or the number 12.99) into
 * minor units, rejecting more decimal places than the currency has.
 */
export function parseAmount(value: unknown, currency: string, field = 'Amount'): number {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  const digits = currencyDigits(currency);
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match || (match[2] ?? '').length > digits) {
    throw new MoneyError(
      `${field} must be a non-negative amount with at most ${digits} decimal places for ${currency}`
    );
  }
  const minor = Number(`${match[1]}${(match[2] ?? '').padEnd(digits, '0')}`);
  if (minor > MAX_MINOR) {
    throw new MoneyError(`${field} is too large`);
  }
  return minor;
}

/** Minor units as a plain decimal string, e.g. 1299 GBP → "12.99". */
export function formatAmount(minor: number, currency: string): string {
  const digits = currencyDigits(currency);
  if (digits === 0) {
    return String(minor);
  }
  const text = String(minor).padStart(digits + 1, '0');
  return `${text.slice(0, -digits)}.${text.slice(-digits)}`;
}

/** A decimal amount for display, e.g. "12.99" GBP → "£12.99". Exact: no float. */
export function displayAmount(amount: string, currency: string): string {
  const digits = currencyDigits(currency);
  return new Intl.NumberFormat('en-GB', {
    style: 'currency',
    currency,
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(amount as unknown as number);
}

/** Parses a positive exchange rate written as a decimal, kept as written. */
export function parseRate(value: unknown, field = 'Rate'): string {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (!/^\d+(\.\d+)?$/.test(text) || !/[1-9]/.test(text)) {
    throw new MoneyError(`${field} must be a positive decimal number`);
  }
  return text;
}

/**
 * Converts an amount with a Reader-supplied rate (target units per source
 * unit), rounding half up to the target's minor units. Exact: the rate's
 * decimal digits are used as an integer, so no binary rounding can creep in.
 */
export function convertMinor(
  minor: number,
  fromCurrency: string,
  rate: string,
  toCurrency: string
): number {
  const [whole, fraction = ''] = rate.split('.');
  const rateUnits = BigInt(`${whole}${fraction}`);
  // minor × rate × 10^(toDigits − fromDigits), as numerator / denominator.
  const shift = currencyDigits(toCurrency) - currencyDigits(fromCurrency) - fraction.length;
  let numerator = BigInt(minor) * rateUnits;
  let denominator = 1n;
  if (shift >= 0) {
    numerator *= 10n ** BigInt(shift);
  } else {
    denominator = 10n ** BigInt(-shift);
  }
  const quotient = numerator / denominator;
  const rounded = (numerator % denominator) * 2n >= denominator ? quotient + 1n : quotient;
  if (rounded > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new MoneyError('The converted amount is too large');
  }
  return Number(rounded);
}
