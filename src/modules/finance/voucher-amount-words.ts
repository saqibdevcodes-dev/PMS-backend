import type { Prisma } from '@prisma/client';

const units = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
  'thirteen',
  'fourteen',
  'fifteen',
  'sixteen',
  'seventeen',
  'eighteen',
  'nineteen',
];
const tens = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const denominations = [
  [1000000000000000n, 'padam'],
  [10000000000000n, 'neel'],
  [100000000000n, 'kharab'],
  [1000000000n, 'arab'],
  [10000000n, 'crore'],
  [100000n, 'lakh'],
  [1000n, 'thousand'],
  [100n, 'hundred'],
] as const;

function words(value: bigint): string {
  if (value < 20n) return units[Number(value)]!;
  if (value < 100n) {
    const digit = value % 10n;
    return tens[Number(value / 10n)] + (digit ? '-' + words(digit) : '');
  }
  for (const [divisor, label] of denominations) {
    if (value >= divisor) {
      const rest = value % divisor;
      return words(value / divisor) + ' ' + label + (rest ? ' ' + words(rest) : '');
    }
  }
  return '';
}

export function voucherAmountWords(amount: Prisma.Decimal, currency: string) {
  const [whole, fraction] = amount.toFixed(2).split('.');
  const minor = BigInt(fraction!);
  const major = BigInt(whole!);
  if (currency === 'PKR')
    return (
      words(major) +
      (major === 1n ? ' Pakistani rupee' : ' Pakistani rupees') +
      (minor ? ' and ' + words(minor) + (minor === 1n ? ' paisa' : ' paisas') : '') +
      ' only'
    );
  return (
    words(major) + ' ' + currency + (minor ? ' and ' + words(minor) + ' hundredths' : '') + ' only'
  );
}
