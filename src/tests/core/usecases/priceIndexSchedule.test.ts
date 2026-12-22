import { describe, expect, it } from 'vitest';
import { createPriceIndexSchedule } from '@/core/usecases/scenario/priceIndexSchedule';

describe('price index schedule', () => {
  it('uses opening prices through month 11 and closes month 12 at the inclusive annual rate', () => {
    const input = { years: 4, annualInflationBasisPoints: 200, shock: { startYear: 1, endYear: 2, increaseBasisPoints: 300 } };
    const saved = structuredClone(input);
    const schedule = createPriceIndexSchedule(input);
    expect(schedule.opening(0)).toEqual({ numerator: '1', denominator: '1' });
    expect(schedule.monthEnd(0, 11)).toEqual(schedule.opening(0));
    expect(schedule.monthEnd(0, 12)).toEqual(schedule.yearEnd(0));
    expect(schedule.opening(1)).toEqual(schedule.yearEnd(0));
    // Independently: 1.02 * 1.05² * 1.02; shock stops but its effect remains.
    expect(schedule.yearEnd(3)).toEqual({ numerator: '11470410000000000', denominator: '10000000000000000' });
    expect(input).toEqual(saved);
  });

  it('rejects invalid schedules, dates and amounts and does not expose mutable internal indices', () => {
    const base = { years: 3, annualInflationBasisPoints: 100 };
    for (const bad of [
      { ...base, years: 0 }, { ...base, years: 122 }, { ...base, years: 1.5 },
      { ...base, annualInflationBasisPoints: NaN }, { ...base, annualInflationBasisPoints: -1 },
      { ...base, annualInflationBasisPoints: 2001 }, { ...base, extra: true },
      { ...base, shock: { startYear: 2, endYear: 1, increaseBasisPoints: 1 } },
      { ...base, shock: { startYear: 0, endYear: 3, increaseBasisPoints: 1 } },
      { ...base, shock: { startYear: 0, endYear: 1, increaseBasisPoints: -1 } },
      { ...base, shock: { startYear: 0, endYear: 1, increaseBasisPoints: 3001 } },
    ]) {
      const before = structuredClone(bad);
      expect(() => createPriceIndexSchedule(bad)).toThrow('Unsupported price index schedule input');
      expect(bad).toEqual(before);
    }
    const s = createPriceIndexSchedule(base);
    const price = s.opening(1);
    price.numerator = '0';
    expect(s.opening(1).numerator).toBe('10100');
    for (const [year, month] of [[-1, 1], [3, 1], [0, 0], [0, 13], [0, 1.5]]) {
      expect(() => s.monthEnd(year, month)).toThrow();
    }
    for (const value of [-1, 0.5, NaN, Infinity]) expect(() => s.toRealWon(value, 0, 1)).toThrow();
  });

  it('rejects accessor fields before they can change after validation', () => {
    let reads = 0;
    const shock = { startYear: 0, endYear: 0, get increaseBasisPoints() { return ++reads <= 3 ? 1 : 999999; } };
    expect(() => createPriceIndexSchedule({ years: 1, annualInflationBasisPoints: 0, shock })).toThrow('Unsupported price index schedule input');
    expect(reads).toBe(0);
  });

  it('uses the validated data properties rather than proxy get traps', () => {
    const shock = new Proxy({ startYear: 0, endYear: 0, increaseBasisPoints: 100 }, {
      get(target, key, receiver) { return key === 'increaseBasisPoints' ? 999999 : Reflect.get(target, key, receiver); },
    });
    const schedule = createPriceIndexSchedule({ years: 1, annualInflationBasisPoints: 0, shock });
    expect(schedule.yearEnd(0)).toEqual({ numerator: '10100', denominator: '10000' });
  });

  it('converts whole won exactly at each valuation boundary, rounding half up', () => {
    const s = createPriceIndexSchedule({ years: 2, annualInflationBasisPoints: 2000 });
    expect(s.toRealWon(3, 0, 11)).toBe(3);
    expect(s.toRealWon(3, 0, 12)).toBe(3); // 3 / 1.2 = 2.5
    expect(s.toRealWon(180, 1, 12)).toBe(125); // 180 / 1.44
    expect(s.toNominalOpeningWon(5, 1)).toBe(6);
    expect(() => s.toRealWon(Number.MAX_SAFE_INTEGER + 1, 0, 12)).toThrow();
    expect(() => s.toNominalOpeningWon(Number.MAX_SAFE_INTEGER, 1)).toThrow();
  });
});
