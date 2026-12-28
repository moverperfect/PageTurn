/** Sums the digits with weights that repeat across them. */
const weighted = (digits: string, weights: number[]) =>
  [...digits].reduce((sum, digit, index) => sum + Number(digit) * weights[index % weights.length], 0);

const isbn13From = (first12: string) => first12 + ((10 - (weighted(first12, [1, 3]) % 10)) % 10);
const isbn10From = (first9: string) => {
  const check = (11 - (weighted(first9, [10, 9, 8, 7, 6, 5, 4, 3, 2]) % 11)) % 11;
  return first9 + (check === 10 ? 'X' : check);
};

/**
 * Both forms of an ISBN, without hyphens, or null when it isn't a valid one.
 * An ISBN-13 that doesn't start with 978 has no ISBN-10.
 */
export function parseIsbn(value: string): { isbn13: string; isbn10: string | null } | null {
  const isbn = value.replace(/[-\s]/g, '').toUpperCase();
  if (/^\d{9}[\dX]$/.test(isbn) && isbn10From(isbn.slice(0, 9)) === isbn) {
    return { isbn13: isbn13From('978' + isbn.slice(0, 9)), isbn10: isbn };
  }
  if (/^\d{13}$/.test(isbn) && isbn13From(isbn.slice(0, 12)) === isbn) {
    return { isbn13: isbn, isbn10: isbn.startsWith('978') ? isbn10From(isbn.slice(3, 12)) : null };
  }
  return null;
}
