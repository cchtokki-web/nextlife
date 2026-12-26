import { describe, expect, it } from 'vitest';
import { cashInflationIllustration } from '@/core/usecases/dashboard/cashInflationIllustration';

describe('synthetic cash-only inflation illustration', () => {
  it('tracks spending, depletion and permanent price increases with whole-won rounding', () => {
    const input = { startingCashWon: 350, monthlySpendingWon: 10, annualInflationBasisPoints: 1000, years: 4 };
    const saved = structuredClone(input);
    const result = cashInflationIllustration(input);
    expect(input).toEqual(saved);
    // Independent hand ledger: yearly monthly bills baseline 10,11,12,13;
    // elevated path 10,11,13,14. Cash is spent until exhausted.
    expect(result.baseline.map(x => [x.monthlyBillWon, x.closingCashWon, x.unmetWon])).toEqual([
      [10, 230, 0], [11, 98, 0], [12, 0, 46], [13, 0, 156],
    ]);
    expect(result.elevatedInflation.map(x => [x.monthlyBillWon, x.closingCashWon, x.unmetWon])).toEqual([
      [10, 230, 0], [11, 98, 0], [13, 0, 58], [14, 0, 168],
    ]);
    expect(result.baseline[2].firstUnmetMonth).toBe(9);
    expect(result.elevatedInflation[2].firstUnmetMonth).toBe(8);
    expect(result.baseline[0].openingPriceIndex).toEqual({ numerator: '1', denominator: '1' });
    expect(result.elevatedInflation[0].closingPriceIndex).toEqual({ numerator: '11300', denominator: '10000' });
    expect(result.elevatedInflation[3].openingPriceIndex).toEqual({ numerator: '1442897000000', denominator: '1000000000000' });
    expect(result.baseline[0].closingRealCashWon).toBe(209); // round(230 / 1.1)
    expect(result.elevatedInflation[1].closingRealCashWon).toBe(77); // round(98 / 1.13²)
  });

  it('agrees with an independent monthly ledger across boundaries', () => {
    for (const input of [
      { startingCashWon: 0, monthlySpendingWon: 1, annualInflationBasisPoints: 0, years: 3 },
      { startingCashWon: 1200, monthlySpendingWon: 100, annualInflationBasisPoints: 0, years: 4 },
      { startingCashWon: 10000, monthlySpendingWon: 5, annualInflationBasisPoints: 1000, years: 4 },
      { startingCashWon: 1, monthlySpendingWon: 0, annualInflationBasisPoints: 2000, years: 5 },
    ]) {
      const out = cashInflationIllustration(input);
      for (const [rows, extra] of [[out.baseline, 0], [out.elevatedInflation, 300]] as const) {
        let balance = input.startingCashWon, price = 1;
        for (let y = 0; y < input.years; y++) {
          const bill = Math.round(input.monthlySpendingWon * price + 1e-10);
          let unmet = 0, first: number | null = null;
          for (let month = 1; month <= 12; month++) {
            const unpaid = Math.max(0, bill - balance);
            balance = Math.max(0, balance - bill);
            unmet += unpaid;
            if (unpaid > 0 && first === null) first = month;
          }
          price *= 1 + (input.annualInflationBasisPoints + (y < 3 ? extra : 0)) / 10000;
          expect(rows[y]).toMatchObject({ monthlyBillWon: bill, closingCashWon: balance,
            unmetWon: unmet, firstUnmetMonth: first, closingRealCashWon: Math.round(balance / price + 1e-10) });
        }
      }
    }
  });

  it('rejects unsupported or unsafe inputs rather than silently changing them', () => {
    const valid = { startingCashWon: 100, monthlySpendingWon: 5, annualInflationBasisPoints: 100, years: 3 };
    for (const bad of [
      { ...valid, startingCashWon: -1 }, { ...valid, monthlySpendingWon: 1.2 },
      { ...valid, annualInflationBasisPoints: NaN }, { ...valid, annualInflationBasisPoints: -1 },
      { ...valid, years: 2 }, { ...valid, years: 122 }, { ...valid, income: 2 },
      { ...valid, monthlySpendingWon: Number.MAX_SAFE_INTEGER, years: 121, annualInflationBasisPoints: 2000 },
    ]) expect(() => cashInflationIllustration(bad)).toThrow('Unsupported cash inflation illustration input');
  });
});
