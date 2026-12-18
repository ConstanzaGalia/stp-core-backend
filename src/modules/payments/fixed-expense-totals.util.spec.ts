import {
  aggregateExpensesByTemplateMonth,
  sumMonthPaidAmounts,
  templateMonthKey,
} from './fixed-expense-totals.util';

const VIC = 'tpl-vic';
const BEA = 'tpl-bea';
const INSUMOS = 'tpl-insumos';

function expense(partial: {
  id: string;
  templateId: string;
  amount: number;
  date: string;
  currency?: string;
}) {
  return {
    currency: 'ARS',
    ...partial,
  };
}

describe('aggregateExpensesByTemplateMonth', () => {
  it('suma todos los pagos semanales de una plantilla en el mismo mes', () => {
    const result = aggregateExpensesByTemplateMonth([
      expense({ id: 'e1', templateId: VIC, amount: 20000, date: '2026-12-07' }),
      expense({ id: 'e2', templateId: VIC, amount: 20000, date: '2026-12-14' }),
      expense({ id: 'e3', templateId: VIC, amount: 20000, date: '2026-12-21' }),
      expense({ id: 'e4', templateId: VIC, amount: 20000, date: '2026-12-28' }),
    ]);

    const cell = result.get(templateMonthKey(VIC, 12));
    expect(cell).toMatchObject({
      expenseAmount: 80000,
      expenseCurrency: 'ARS',
      expenseCount: 4,
      expenseDate: '2026-12-28',
      expenseId: 'e4',
    });
  });

  it('un solo pago queda igual que antes', () => {
    const result = aggregateExpensesByTemplateMonth([
      expense({ id: 'alquiler', templateId: 'tpl-alquiler', amount: 150000, date: '2026-12-05' }),
    ]);

    expect(result.get(templateMonthKey('tpl-alquiler', 12))).toMatchObject({
      expenseAmount: 150000,
      expenseCount: 1,
      expenseId: 'alquiler',
      expenseDate: '2026-12-05',
    });
  });

  it('no mezcla plantillas distintas (Bea vs insumos)', () => {
    const result = aggregateExpensesByTemplateMonth([
      expense({ id: 'b1', templateId: BEA, amount: 15000, date: '2026-12-04' }),
      expense({ id: 'b2', templateId: BEA, amount: 15000, date: '2026-12-11' }),
      expense({ id: 'i1', templateId: INSUMOS, amount: 8000, date: '2026-12-10' }),
    ]);

    expect(result.get(templateMonthKey(BEA, 12))).toMatchObject({
      expenseAmount: 30000,
      expenseCount: 2,
    });
    expect(result.get(templateMonthKey(INSUMOS, 12))).toMatchObject({
      expenseAmount: 8000,
      expenseCount: 1,
    });
  });

  it('separa meses y no mezcla ARS con USD en un solo número', () => {
    const result = aggregateExpensesByTemplateMonth(
      [
        expense({ id: 'nov', templateId: VIC, amount: 10000, date: '2026-11-30' }),
        expense({ id: 'ars', templateId: VIC, amount: 20000, date: '2026-12-07' }),
        expense({ id: 'usd', templateId: VIC, amount: 50, date: '2026-12-14', currency: 'USD' }),
      ],
      { [VIC]: 'ARS' },
    );

    expect(result.get(templateMonthKey(VIC, 11))?.expenseAmount).toBe(10000);
    const december = result.get(templateMonthKey(VIC, 12));
    expect(december?.expenseAmount).toBe(20000);
    expect(december?.expenseCurrency).toBe('ARS');
    expect(december?.expenseCount).toBe(2);
    expect(december?.amountsByCurrency).toEqual(
      expect.arrayContaining([
        { currency: 'ARS', amount: 20000 },
        { currency: 'USD', amount: 50 },
      ]),
    );
  });
});

describe('sumMonthPaidAmounts', () => {
  it('suma todos los gastos fijos del mes', () => {
    const totals = sumMonthPaidAmounts(
      [
        expense({ id: 'e1', templateId: VIC, amount: 20000, date: '2026-12-07' }),
        expense({ id: 'e2', templateId: VIC, amount: 20000, date: '2026-12-14' }),
        expense({ id: 'b1', templateId: BEA, amount: 15000, date: '2026-12-04' }),
        expense({ id: 'nov', templateId: VIC, amount: 99999, date: '2026-11-30' }),
      ],
      2026,
      12,
    );

    expect(totals).toMatchObject({
      paidAmount: 55000,
      paidCurrency: 'ARS',
    });
  });

  it('expone ARS y USD por separado si hay ambas monedas', () => {
    const totals = sumMonthPaidAmounts(
      [
        expense({ id: 'ars', templateId: VIC, amount: 10000, date: '2026-12-07' }),
        expense({ id: 'usd', templateId: BEA, amount: 40, date: '2026-12-08', currency: 'USD' }),
      ],
      2026,
      12,
    );

    expect(totals.paidAmount).toBe(10000);
    expect(totals.paidCurrency).toBe('ARS');
    expect(totals.paidAmountArs).toBe(10000);
    expect(totals.paidAmountUsd).toBe(40);
  });
});
