import { toDateOnlyKey } from '../../common/utils/date-only.util';

export type FixedExpenseForTotals = {
  id: string;
  amount: number | string;
  currency?: string | null;
  date: Date | string;
  templateId: string;
};

export type AmountByCurrency = {
  currency: string;
  amount: number;
};

export type AggregatedFixedExpenseMonth = {
  expenseId: string;
  expenseAmount: number;
  expenseCurrency: string;
  expenseDate: string;
  expenseCount: number;
  amountsByCurrency: AmountByCurrency[];
};

export type MonthPaidTotals = {
  paidAmount: number;
  paidCurrency: string;
  paidAmountArs?: number;
  paidAmountUsd?: number;
  amountsByCurrency: AmountByCurrency[];
};

export function templateMonthKey(templateId: string, month: number): string {
  return `${templateId}-${month}`;
}

function yearMonthFromDate(date: Date | string): { year: number; month: number; dateKey: string } | null {
  const dateKey = toDateOnlyKey(date);
  if (!dateKey) return null;
  const [year, month] = dateKey.split('-').map(Number);
  if (!year || month < 1 || month > 12) return null;
  return { year, month, dateKey };
}

function normalizeCurrency(currency?: string | null): string {
  const value = (currency || 'ARS').trim().toUpperCase();
  return value || 'ARS';
}

function getTemplateDefaultCurrency(
  templateId: string,
  defaults?: Map<string, string> | Record<string, string>,
): string | undefined {
  if (!defaults) return undefined;
  const raw = defaults instanceof Map ? defaults.get(templateId) : defaults[templateId];
  return raw ? normalizeCurrency(raw) : undefined;
}

function pickPrimaryCurrency(
  amountsByCurrency: AmountByCurrency[],
  countByCurrency: Map<string, number>,
  preferred?: string,
): string {
  if (amountsByCurrency.length === 0) return 'ARS';
  if (amountsByCurrency.length === 1) return amountsByCurrency[0].currency;
  if (preferred && amountsByCurrency.some((row) => row.currency === preferred)) {
    return preferred;
  }
  return [...countByCurrency.entries()].sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    return a[0].localeCompare(b[0]);
  })[0][0];
}

export function aggregateExpensesByTemplateMonth(
  expenses: FixedExpenseForTotals[],
  templateDefaultCurrency?: Map<string, string> | Record<string, string>,
): Map<string, AggregatedFixedExpenseMonth> {
  type Item = { id: string; amount: number; currency: string; date: string };
  const buckets = new Map<string, { templateId: string; items: Item[] }>();

  for (const expense of expenses) {
    if (!expense.templateId) continue;
    const ym = yearMonthFromDate(expense.date);
    if (!ym) continue;
    const amount = Number(expense.amount);
    if (!Number.isFinite(amount)) continue;
    const key = templateMonthKey(expense.templateId, ym.month);
    const bucket = buckets.get(key) ?? { templateId: expense.templateId, items: [] };
    bucket.items.push({
      id: expense.id,
      amount,
      currency: normalizeCurrency(expense.currency),
      date: ym.dateKey,
    });
    buckets.set(key, bucket);
  }

  const result = new Map<string, AggregatedFixedExpenseMonth>();
  for (const [key, bucket] of buckets) {
    const sorted = [...bucket.items].sort((a, b) => {
      if (a.date !== b.date) return a.date < b.date ? 1 : -1;
      return a.id < b.id ? 1 : -1;
    });
    const latest = sorted[0];
    const byCurrency = new Map<string, number>();
    const countByCurrency = new Map<string, number>();
    for (const item of sorted) {
      byCurrency.set(item.currency, (byCurrency.get(item.currency) ?? 0) + item.amount);
      countByCurrency.set(item.currency, (countByCurrency.get(item.currency) ?? 0) + 1);
    }
    const amountsByCurrency = [...byCurrency.entries()].map(([currency, amount]) => ({
      currency,
      amount,
    }));
    const primaryCurrency = pickPrimaryCurrency(
      amountsByCurrency,
      countByCurrency,
      getTemplateDefaultCurrency(bucket.templateId, templateDefaultCurrency),
    );

    result.set(key, {
      expenseId: latest.id,
      expenseAmount: byCurrency.get(primaryCurrency) ?? 0,
      expenseCurrency: primaryCurrency,
      expenseDate: latest.date,
      expenseCount: sorted.length,
      amountsByCurrency,
    });
  }

  return result;
}

export function sumMonthPaidAmounts(
  expenses: FixedExpenseForTotals[],
  year: number,
  month: number,
): MonthPaidTotals {
  const byCurrency = new Map<string, number>();
  for (const expense of expenses) {
    const ym = yearMonthFromDate(expense.date);
    if (!ym || ym.year !== year || ym.month !== month) continue;
    const amount = Number(expense.amount);
    if (!Number.isFinite(amount)) continue;
    const currency = normalizeCurrency(expense.currency);
    byCurrency.set(currency, (byCurrency.get(currency) ?? 0) + amount);
  }

  const amountsByCurrency = [...byCurrency.entries()].map(([currency, amount]) => ({
    currency,
    amount,
  }));
  const ars = byCurrency.get('ARS');
  const usd = byCurrency.get('USD');
  const primary =
    amountsByCurrency.length === 1
      ? amountsByCurrency[0]
      : ars != null
        ? { currency: 'ARS', amount: ars }
        : amountsByCurrency[0];

  return {
    paidAmount: primary?.amount ?? 0,
    paidCurrency: primary?.currency ?? 'ARS',
    ...(ars != null && usd != null ? { paidAmountArs: ars, paidAmountUsd: usd } : {}),
    amountsByCurrency,
  };
}
