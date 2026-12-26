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
    expect(r.years[1].closingRealCash).toBe(727); // half-up(88000/121)
    expect(r.years[1].closingPriceIndex).toEqual({ numerator: '121000000', denominator: '100000000' });
  });

  it('rounds exact rational values half-up and conserves every whole-won posting', () => {
    const p = { ...policy, years: 8, openingCash: 100_000, monthlyContribution: 3, monthlySpending: 5, annualInflationBasisPoints: 1000 };
    const r = runNominalCash(p);
    const round = (n: bigint, d: bigint) => Number((n + d / BigInt(2)) / d);
    let cash = p.openingCash;
    for (let y = 0; y < p.years; y++) {
      const n = BigInt(11) ** BigInt(y), d = BigInt(10) ** BigInt(y);
      for (let month = 1; month <= 12; month++) {
        const m = r.months[y * 12 + month - 1];
        const target = round(BigInt(5) * n, d);
        const paid = Math.min(target, cash + 3);
        cash += 3 - paid;
        const closeN = month === 12 ? n * BigInt(11) : n;
        const closeD = month === 12 ? d * BigInt(10) : d;
        expect([m.target, m.paid, m.shortfall, m.closingCash, m.closingRealCash]).toEqual([target, paid, target - paid, cash, round(BigInt(cash) * closeD, closeN)]);
        expect(BigInt(m.openingCash) + BigInt(m.contribution) - BigInt(m.paid)).toBe(BigInt(m.closingCash));
      }
    }
  });

  it('rejects derived amounts outside safe integer range', () => {
    expect(() => runNominalCash({ ...policy, years: 121, monthlySpending: 1_000_000_000_000, annualInflationBasisPoints: 2000 })).toThrow();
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
    expect(c.stress.years[3].closingPriceIndex).toEqual({ numerator: '12100000000000000', denominator: '10000000000000000' });
  });

  it('emits immutable journals and supports the documented maximum horizon and zero shock', () => {
    const result = compareNominalCash({ ...policy, years: 121, annualInflationBasisPoints: 2000 }, { startYear: 0, endYear: 120, increaseBasisPoints: 0 });
    expect(result.stress.months).toHaveLength(1452);
    expect(result.stress.years[120].closingCash).toBe(result.baseline.years[120].closingCash);
    expect(Object.isFrozen(result.stress.months[0].events[0])).toBe(true);
    expect(Object.isFrozen(result.stress.months[0])).toBe(true);
  });

  it('freezes every nested report object and array without freezing the input', () => {
    const p = { ...policy };
    const shock = { startYear: 0, endYear: 1, increaseBasisPoints: 100 };
    const result = compareNominalCash(p, shock);
    const check = (value: unknown): void => {
      if (value === null || typeof value !== 'object') return;
      expect(Object.isFrozen(value)).toBe(true);
      Object.values(value).forEach(check);
    };
    check(result);
    expect(Reflect.deleteProperty(result.stress.months, '0')).toBe(false);
    expect(Reflect.set(result.stress.years[0], 'paid', 0)).toBe(false);
    expect(Object.isFrozen(p)).toBe(false);
    expect(Object.isFrozen(shock)).toBe(false);
  });

  it('accepts the final calendar year without permitting an overflow', () => {
    expect(runNominalCash({ ...policy, startYear: 9999, years: 1 }).years[0].year).toBe(9999);
    expect(() => runNominalCash({ ...policy, startYear: 9999, years: 2 })).toThrow();
  });

  it('rejects inconsistent intra-year indices but accepts equivalent rational representations', () => {
    const m = structuredClone(runNominalCash(policy).months[0]);
    m.closingPriceIndex = { numerator: '2', denominator: '2' };
    expect(() => validateCashMonth(m)).not.toThrow();
    m.closingPriceIndex = { numerator: '2', denominator: '1' };
    m.closingRealCash = 500;
    expect(() => validateCashMonth(m)).toThrow();
  });

  it('allows a December index change without pretending to authenticate its schedule', () => {
    const december = structuredClone(runNominalCash(policy).months[11]);
    december.closingPriceIndex = { numerator: '2', denominator: '1' };
    december.closingRealCash = 500;
    expect(() => validateCashMonth(december)).not.toThrow();
  });

  it('rejects journal mismatches and negative events', () => {
    const m = structuredClone(runNominalCash({ ...policy, years: 1, openingCash: 1_000_000_000_000 }).months[0]);
    m.events[1].amount = m.paid + 0.00000000001;
    expect(() => validateCashMonth(m)).toThrow();
    m.events[1].amount = -1;
    expect(() => validateCashMonth(m)).toThrow();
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