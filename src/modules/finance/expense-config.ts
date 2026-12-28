import type { Prisma } from '@prisma/client';
import { z } from 'zod';

export const voucherCompany = z
  .object({
    name: z.string().trim().max(200),
    address: z.string().trim().max(500),
    phone: z.string().trim().max(100),
    email: z.union([z.email().max(200), z.literal('')]),
  })
  .strict();

export const expenseType = z.enum(['GENERAL', 'PROPERTY']);
export const expenseMethod = z.enum(['CASH', 'BANK_TRANSFER', 'CHEQUE', 'CARD', 'OTHER']);
export const categoryConfig = z
  .object({
    name: z.string().trim().min(2).max(100),
    appliesTo: z.enum(['BOTH', 'GENERAL', 'PROPERTY']),
    accountId: z.uuid().nullable(),
  })
  .strict();
export const expenseCategories = z
  .array(categoryConfig)
  .min(1)
  .max(150)
  .refine(
    (items) => new Set(items.map(({ name }) => name.toLowerCase())).size === items.length,
    'Expense category names must be unique.',
  );

export const specialCategories = {
  DEALER_COMMISSION: 'Dealer Commission',
  BUYBACK: 'Property Buyback',
  CUSTOMER_REFUND: 'Customer Refund',
  SUPPLIER_PAYMENT: 'Supplier Payment',
} as const;

export const defaultExpenseCategories: z.infer<typeof expenseCategories> = [
  'Office Expenses',
  'Staff Salaries',
  'Labour Expenses',
  'Utility Bills',
  'Food & Refreshments',
  'Transportation',
  'Marketing & Advertising',
  'Property Development',
  'Maintenance & Repairs',
  'Agent Commission',
  'Miscellaneous Expenses',
  ...Object.values(specialCategories),
].map((name) => ({ name, appliesTo: 'BOTH', accountId: null }));

export function readExpenseCategories(value: unknown) {
  if (value == null) return defaultExpenseCategories;
  const configured = expenseCategories.parse(value);
  const managed = Object.values(specialCategories);
  return [
    ...configured.filter(
      ({ name }) => !managed.some((entry) => entry.toLowerCase() === name.toLowerCase()),
    ),
    ...defaultExpenseCategories.filter(({ name }) => managed.some((entry) => entry === name)),
  ];
}

export function expenseSearch(search: string | undefined): Prisma.ExpenseWhereInput {
  const term = search?.trim();
  if (!term) return {};
  const contains = { contains: term, mode: 'insensitive' as const };
  return {
    OR: [
      { reference: contains },
      { title: contains },
      { description: contains },
      { category: contains },
      { paidTo: contains },
      { transactionReference: contains },
      { unit: { number: contains } },
      { vendor: { name: contains } },
    ],
  };
}
