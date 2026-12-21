// Port of the frontend's formatPrice (src/lib/utils/money.ts): messages that show amounts
// (e.g. COUPON_MIN_ORDER) must read exactly like the mock's.

const wholeFormatter = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 });
const fractionFormatter = new Intl.NumberFormat('en-IN', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/** ৳1,250 / ৳1,250.50 / ৳10,00,000 from integer poisha. */
export function formatPrice(amount: number): string {
  if (!Number.isSafeInteger(amount)) throw new TypeError(`Money must be integer poisha: ${amount}`);
  const abs = Math.abs(amount);
  const text =
    abs % 100 === 0 ? wholeFormatter.format(abs / 100) : fractionFormatter.format(abs / 100);
  return `${amount < 0 ? '-' : ''}৳${text}`;
}
