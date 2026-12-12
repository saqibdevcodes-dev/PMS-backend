import type { Prisma } from '@prisma/client';
import { z } from 'zod';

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
  .max(100)
  .refine(
    (items) => new Set(items.map(({ name }) => name.toLowerCase())).size === items.length,
    'Expense category names must be unique.',
  );

export const defaultExpenseCategories: z.infer<typeof expenseCategories> = [
  'Food & Refreshments',
  'Office Rent',
  'Utilities',
  'Internet & Telephone',
  'Salaries & Wages',
  'Labour Charges',
  'Fuel & Transport',
  'Office Supplies',
  'Marketing',
  'Commission',
  'Construction',
  'Development Charges',
  'Repair & Maintenance',
  'Transfer & Registration',
  'Legal & Professional Fees',
  'Government Fees & Taxes',
  'Other Expenses',
].map((name) => ({ name, appliesTo: 'BOTH', accountId: null }));

export function readExpenseCategories(value: unknown) {
  return value == null ? defaultExpenseCategories : expenseCategories.parse(value);
}

export function expenseSearch(search: string | undefined): Prisma.ExpenseWhereInput {
  const term = search?.trim();
  if (!term) return {};
  const contains = { contains: term, mode: 'insensitive' as const };
  return {
    OR: [
      { reference: contains },
      { description: contains },
      { category: contains },
      { paidTo: contains },
      { transactionReference: contains },
      { unit: { number: contains } },
      { vendor: { name: contains } },
    ],
  };
}
