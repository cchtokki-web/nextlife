import { describe, expect, it } from 'vitest';
import { compareNominalCash, runNominalCash, validateCashMonth } from '@/core/usecases/ledger/nominalCashLedger';

const policy = { version: 'nominal-ledger-v2' as const, currency: 'KRW' as const, startYear: 2026, years: 2, openingCash: 1000, monthlyContribution: 100, monthlySpending: 100, annualInflationBasisPoints: 1000 };

describe('isolated nominal cash ledger', () => {
  it('matches independent monthly F1 arithmetic and year-close price timing', () => {
    const before = structuredClone(policy);
    const r = runNominalCash(policy);
    expect(policy).toEqual(before);
    expect(r.months).toHaveLength(24);
    for (let t = 0; t < 24; t++) {
      const m = r.months[t];
      const expectedClose = t < 12 ? 1000 : 1000 - 10 * (t - 11);
      expect(m.openingCash).toBeCloseTo(t < 13 ? 1000 : expectedClose + 10, 7);
      expect(m.contribution).toBe(100);
      expect(m.target).toBeCloseTo(t < 12 ? 100 : 110, 7);
      expect(m.paid).toBeCloseTo(m.target, 7);
      expect(m.shortfall).toBe(0);
      expect(m.closingCash).toBeCloseTo(expectedClose, 7);
      expect(m.events.map(e => e.category)).toEqual(['contribution', 'spending']);
      expect(() => validateCashMonth(m)).not.toThrow();
    }
    expect(r.years[0].paid).toBeCloseTo(1200, 7);
    expect(r.years[1].paid).toBeCloseTo(1320, 7);
    expect(r.years[1].closingRealCash).toBeCloseTo(88000 / 121, 7);
  });

  it('records depletion and unpaid target, not imaginary expense', () => {
    const r = runNominalCash({ ...policy, openingCash: 1200, monthlyContribution: 0 });
    expect(r.months[11].closingCash).toBe(0);
    expect(r.months[12].target).toBeCloseTo(110, 7);
    expect(r.months[12].paid).toBe(0);
    expect(r.months[12].shortfall).toBeCloseTo(110, 7);
    expect(r.years[0].paid).toBe(1200);
    expect(r.years[1].shortfall).toBeCloseTo(1320, 7);
  });

  it('compares identical nominal policy with inclusive shock only at year-end', () => {
    const c = compareNominalCash({ ...policy, years: 4, annualInflationBasisPoints: 0 }, { startYear: 1, endYear: 2, increaseBasisPoints: 1000 });
    expect(c.baseline.months[12].target).toBe(100);
    expect(c.stress.months[12].target).toBe(100);
    expect(c.stress.months[24].target).toBeCloseTo(110, 7);
    expect(c.stress.months[36].target).toBeCloseTo(121, 7);
    expect(c.stress.years[3].closingPriceIndex).toBeCloseTo(1.21, 10);
  });

  it('emits immutable journals and supports the documented maximum horizon and zero shock', () => {
    const result = compareNominalCash({ ...policy, years: 121, annualInflationBasisPoints: 2000 }, { startYear: 0, endYear: 120, increaseBasisPoints: 0 });
    expect(result.stress.months).toHaveLength(1452);
    expect(result.stress.years[120].closingCash).toBe(result.baseline.years[120].closingCash);
    expect(Object.isFrozen(result.stress.months[0].events[0])).toBe(true);
    expect(Object.isFrozen(result.stress.months[0])).toBe(true);
  });

  it('rejects mutated journals and invalid or unsupported values', () => {
    const m = structuredClone(runNominalCash(policy).months[0]);
    m.events[1].amount += 1;
    expect(() => validateCashMonth(m)).toThrow();
    for (const bad of [{ years: 0 }, { years: 122 }, { openingCash: -1 }, { monthlyContribution: NaN }, { monthlySpending: Infinity }, { annualInflationBasisPoints: -1 }, { currency: 'USD' }, { version: 'legacy' }, { extra: true }]) {
      expect(() => runNominalCash({ ...policy, ...bad } as typeof policy)).toThrow();
    }
    expect(() => compareNominalCash(policy, { startYear: 1, endYear: 2, increaseBasisPoints: 1 })).toThrow();
    const zero = runNominalCash({ ...policy, years: 1, openingCash: 0, monthlyContribution: 0, monthlySpending: 0, annualInflationBasisPoints: 0 });
    expect(zero.years[0].closingCash).toBe(0);
    expect(zero.years[0].shortfall).toBe(0);
  });
});