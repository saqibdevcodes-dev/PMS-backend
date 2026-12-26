import { decimal, sum } from '../../common/money.js';
import { requireState } from '../../common/errors.js';

type Item = { id?: string; name: string; category?: string; amount: string };
type Costs = {
  taxes: unknown;
  legalFees: unknown;
  brokerage: unknown;
  otherCosts: unknown;
  expenseItems: unknown;
};
export function requireSavedExpenses(
  current: Costs,
  next: {
    expenseItems: Item[];
    taxes?: unknown;
    legalFees?: unknown;
    brokerage?: unknown;
    otherCosts?: unknown;
  },
) {
  const previous = current.expenseItems as Item[];
  requireState(
    Array.isArray(previous),
    'SAVED_EXPENSES_LOCKED',
    'The saved expense breakdown cannot be replaced.',
    409,
  );
  const ids = next.expenseItems.map((item) => item.id).filter(Boolean);
  requireState(
    new Set(ids).size === ids.length,
    'DUPLICATE_EXPENSE_ID',
    'Each expense must have a unique ID.',
    422,
  );
  for (const [index, item] of previous.entries()) {
    const id = item.id || `expense-${index}`;
    const match = next.expenseItems.find((candidate) => candidate.id === id);
    requireState(
      Boolean(
        match &&
        match.name === item.name &&
        (match.category ?? 'Renovation & Building') ===
          (item.category ?? 'Renovation & Building') &&
        decimal(match.amount).eq(item.amount),
      ),
      'SAVED_EXPENSES_LOCKED',
      'Saved expenses cannot be edited or deleted. You can add new expenses.',
      409,
    );
  }
  const previousBase = decimal(String(current.otherCosts)).minus(
    sum(previous.map((item) => item.amount)),
  );
  for (const key of ['taxes', 'legalFees', 'brokerage', 'otherCosts'] as const) {
    const saved = key === 'otherCosts' ? previousBase : decimal(String(current[key]));
    requireState(
      next[key] === undefined || saved.isZero() || saved.eq(String(next[key])),
      'SAVED_EXPENSES_LOCKED',
      'Saved expense amounts cannot be edited or deleted. Add a new expense line instead.',
      409,
    );
  }
}
