import { randomInt } from 'node:crypto';

/** Human-readable date-scoped identifier used for newly created records. */
export function friendlyId(now = new Date()): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Manila',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
    }).formatToParts(now).map(({ type, value }) => [type, value]),
  );

  return `${parts.year}-${parts.month}-${parts.day}-T${randomInt(100, 1_000_000)}`;
}

export function formatInvoiceNumber(invoiceId: string): string {
  return invoiceId.replace(/^(\d{4})-(\d{1,2})-(\d{1,2})(?=$|-T\d+$)/, (_, year, month, day) =>
    [year, month.padStart(2, "0"), day.padStart(2, "0")].join("-"));
}
