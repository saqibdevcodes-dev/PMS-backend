import { expect, it } from 'vitest';
import { requireSavedExpenses } from '../src/modules/finance/saved-expenses.js';
const item = { id: 'saved', name: 'Paint', category: 'Works', amount: '100.00' };
const current = {
  expenseItems: [item],
  taxes: '10',
  legalFees: '0',
  brokerage: '0',
  otherCosts: '105',
};
it('allows appended expenses while preserving every saved line and amount', () => {
  expect(() =>
    requireSavedExpenses(current, {
      expenseItems: [item, { name: 'New work', amount: '20' }],
      otherCosts: '5',
      taxes: '10.00',
      legalFees: '5',
    }),
  ).not.toThrow();
});
it('rejects removal, renaming, recategorization, amount edits, ID replacement and duplicate IDs', () => {
  for (const expenseItems of [
    [],
    [{ ...item, name: 'Changed' }],
    [{ ...item, category: 'Changed' }],
    [{ ...item, amount: '101' }],
    [{ ...item, id: 'replacement' }],
    [item, item],
  ])
    expect(() => requireSavedExpenses(current, { expenseItems })).toThrow();
});
it('locks saved scalar costs and supports legacy expense IDs', () => {
  for (const change of [{ taxes: '0' }, { taxes: '11' }, { otherCosts: '4' }])
    expect(() => requireSavedExpenses(current, { expenseItems: [item], ...change })).toThrow();
  expect(() =>
    requireSavedExpenses(
      { ...current, expenseItems: [{ name: 'Old', amount: '100' }] },
      { expenseItems: [{ id: 'expense-0', name: 'Old', amount: '100.00' }] },
    ),
  ).not.toThrow();
});
