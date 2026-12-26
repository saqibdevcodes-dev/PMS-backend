import { Prisma } from '@prisma/client';
import { DateTime } from 'luxon';
import type { ReportRow } from '../modules/reports/service.js';

export const exportPalette = {
  paper: 'FFFFFF',
  ink: '203249',
  muted: '536477',
  blue: '355E85',
  header: 'EAF0F6',
  stripe: 'F6F8FB',
  border: 'DFE6EE',
};

const monetaryKeys =
  /^(amount|price|basePrice|buyPrice|salePrice|sellingPrice|listedPrice|listPrice|askingPrice|taxes|legalFees|brokerage|otherCosts|charges|discount|deduction|refundable|refundAmount|debit|credit|balance|paid|priorPaid|outstanding|overdue|collected|unallocated|advanceCredit|downPayment|commission|promiseAmount|netIncome|netProfit|revenue|expense|assets|liabilities|equity|netSales|verifiedCollections|total|totalCost|totalBuyPrice|totalExpenses|totalInvestedCost|totalSalesRevenue|totalRealizedProfit|totalNetProfit)$/i;

export type ExportColumn = {
  key: string;
  label: string;
  type: 'text' | 'money' | 'number' | 'date' | 'percent';
  width: number;
};

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Internal database identifiers are useful to the API, but not to report readers. */
export function isInternalIdentifierKey(key: string) {
  return (
    key === 'id' || key === 'ID' || key.endsWith('Id') || key.endsWith('Ids') || /_ids?$/i.test(key)
  );
}

function isUuid(value: unknown) {
  return typeof value === 'string' && uuidPattern.test(value);
}

export function exportFilterEntries(filters: Record<string, unknown> = {}) {
  return Object.entries(filters).filter(
    ([key, value]) =>
      key !== 'kind' &&
      value != null &&
      value !== '' &&
      !isInternalIdentifierKey(key) &&
      !isUuid(value),
  );
}

const exportLabels: Record<string, string> = {
  acquisitionCost: 'Total purchase cost',
  acquisitionDate: 'Purchase date',
  valuationBasis: 'Cost basis',
  askingPrice: 'Demand price',
  listPrice: 'Demand price',
  listedPrice: 'Demand price',
  buyPrice: 'Purchase price',
  salePrice: 'Sale price',
  brokerName: 'Property dealer',
  brokerage: 'Dealer commission',
  brokerageFee: 'Dealer commission',
  sellingBrokerage: 'Sales dealer commission',
  downPayment: 'Advance payment',
  fifoSequence: 'Purchase sequence',
  operatingExpenses: 'Running expenses',
  outstanding: 'Outstanding Balance',
  priorPaid: 'Previously paid',
  paymentStatus: 'Payment status',
  paidTo: 'Payee',
  ownershipTransferredOn: 'Ownership transfer date',
  supplierOutstanding: 'Seller Balance',
  unallocated: 'Unadjusted payment',
  seller: 'Seller (purchase)',
  sellerName: 'Seller (purchase) name',
  sellerPhone: 'Seller (purchase) phone',
  vendor: 'Supplier',
  vendorName: 'Supplier name',
  verifiedCollections: 'Payments Received',
  collected: 'Payments Received',
  totalCost: 'Total Cost',
  netProfit: 'Net Profit / Loss',
};

export function exportLabel(value: string) {
  if (Object.hasOwn(exportLabels, value)) return exportLabels[value]!;
  return value
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[-_]/g, ' ')
    .replace(/\bid\b/gi, 'ID')
    .replace(/^./, (s) => s.toUpperCase());
}

const reportTitles: Record<string, string> = {
  'sales-payment-report': 'Sales and Payments',
  'product-sales-report': 'Sales by Property Type',
  'sales-by-clients-top-5': 'Top 5 Customers by Sales',
  'sales-by-products-top-5': 'Top 5 Property Types by Sales',
  'sale-order-report': 'Draft Bookings',
  'sales-return-report': 'Booking Cancellations',
  'purchase-order-report': 'Draft Purchases',
  'purchase-return-report': 'Voided Purchases',
  'invoice-aging-sales': 'Sales Receivables Ageing',
  'product-purchase-report': 'Purchases by Property Type',
  'invoice-aging-purchase': 'Supplier Balances by Purchase Age',
  'pnl-cogs-periodic': 'Periodic P&L by Cost of Sales',
  'pnl-stock-change-periodic': 'Periodic P&L by Stock Change',
  'pnl-cogs': 'P&L by Cost of Sales',
  'pnl-opening-closing-stock': 'P&L by Opening and Closing Stock',
  'productwise-profit-loss': 'Profit and Loss by Property Type',
  'invoicewise-profit-loss': 'Profit and Loss by Booking',
  'clientwise-profit-loss': 'Profit and Loss by Customer',
  'inventory-valuation-fifo': 'Inventory by Purchase Cost',
  collections: 'Payments Received',
  outstanding: 'Outstanding Balance',
  ageing: 'Overdue Balances',
  defaulters: 'Customers with overdue payments',
  'vendor-ledger': 'Supplier ledger',
  'income-statement': 'Profit & Loss Report',
  'customer-statement': 'Customer Ledger',
  'deal-profitability': 'Property Profit & Loss Report',
};

export function exportReportTitle(kind: string) {
  if (Object.hasOwn(reportTitles, kind)) return reportTitles[kind]!;
  const label = exportLabel(kind);
  return /\breport$/i.test(label) ? label : `${label} report`;
}

export function exportColumns(rows: ReportRow[]): ExportColumn[] {
  const bookingReport = rows.some(
    (row) =>
      Boolean(row.bookingReference) ||
      /^BKG-/i.test(String(row.reference ?? '')) ||
      Boolean(row.customerName && row.propertyNumber && row.reference),
  );
  const keys = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  if (bookingReport) {
    const leading = ['propertyNumber', 'unitNumber', 'customerName'];
    keys.sort((a, b) => {
      const rank = (key: string) =>
        leading.includes(key)
          ? leading.indexOf(key)
          : key === 'reference' || key === 'bookingReference'
            ? leading.length
            : leading.length + 1;
      return rank(a) - rank(b);
    });
  }
  return keys
    .map((key) => ({
      key,
      values: rows.map((row) => row[key]).filter((value) => value != null && value !== ''),
    }))
    .filter(
      ({ key, values }) =>
        values.length > 0 &&
        !isInternalIdentifierKey(key) &&
        !values.every((value) => isUuid(value)),
    )
    .map(({ key, values }) => {
      const type = monetaryKeys.test(key)
        ? 'money'
        : /percent|marginPercent$/i.test(key)
          ? 'percent'
          : /At$|Date$|^date$/i.test(key)
            ? 'date'
            : values.length && values.every((value) => typeof value === 'number')
              ? 'number'
              : 'text';
      const width =
        type === 'money'
          ? 23
          : type === 'date'
            ? 18
            : type === 'number' || type === 'percent'
              ? 16
              : /description|title|name|reference/i.test(key)
                ? 32
                : /Id$|^id$/.test(key)
                  ? 38
                  : 22;
      return { key, label: exportLabel(key), type, width };
    });
}

export function exportMoney(value: unknown) {
  try {
    const amount = new Prisma.Decimal(String(value));
    if (!amount.isFinite()) return '-';
    const [whole, cents] = amount.toFixed(2).split('.');
    return `${whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${cents}`;
  } catch {
    return '-';
  }
}

export function exportAmountWords(value: unknown, currency: string) {
  try {
    const amount = new Prisma.Decimal(String(value));
    if (!amount.isFinite()) return '';
    const rounded = amount.abs().toDecimalPlaces(2);
    let whole = BigInt(rounded.floor().toFixed(0));
    const parts: string[] = [];
    for (const [divisor, label] of [
      [10000000n, 'crore'],
      [100000n, 'lac'],
      [1000n, 'thousand'],
      [100n, 'hundred'],
    ] as const) {
      const count = whole / divisor;
      if (count) parts.push(`${count.toLocaleString('en-US')} ${label}`);
      whole %= divisor;
    }
    if (whole) parts.push(String(whole));
    if (!parts.length) parts.push('0');
    const fraction = rounded.minus(rounded.floor()).mul(100);
    if (fraction.gt(0)) parts.push(`${fraction.toFixed(0)}/100`);
    return `${amount.isNegative() && !rounded.isZero() ? '-' : ''}${parts.join(' ')} ${currency}`.trim();
  } catch {
    return '';
  }
}

export function exportValue(value: unknown, column: ExportColumn, timezone = 'Asia/Karachi') {
  if (value == null || value === '') return '-';
  if (column.type === 'money') return exportMoney(value);
  if (column.type === 'percent') return `${String(value).replace(/%$/, '')}%`;
  if (column.type === 'date') {
    const date = DateTime.fromISO(String(value), { zone: timezone });
    return date.isValid ? date.toFormat('dd MMM yyyy') : String(value);
  }
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (column.key === 'category' && value === 'SELLER') return 'Seller (purchase)';
  if (column.key === 'label' && value === 'Down payment') return 'Advance payment';
  if (column.key === 'treatment' && value === 'OPERATING') return 'Running expense';
  if (column.key === 'treatment' && value === 'CAPITALIZED') return 'Capitalized expense';
  if (column.key === 'type' && value === 'CONTRIBUTION') return 'Capital investment';
  if (column.key === 'status' || column.key === 'dealStatus')
    return exportLabel(String(value).toLowerCase());
  return String(value);
}

/** Excel has 15 significant digits; retain exact decimal text outside that range. */
export function excelNumber(value: unknown): number | string {
  try {
    const amount = new Prisma.Decimal(String(value));
    if (!amount.isFinite()) return String(value);
    const numeric = amount.toNumber();
    return amount.sd() <= 15 &&
      amount.abs().lte(Number.MAX_SAFE_INTEGER) &&
      new Prisma.Decimal(numeric).eq(amount)
      ? numeric
      : amount.toFixed(2);
  } catch {
    return String(value);
  }
}
