import { describe, expect, it } from 'vitest';
import { compareCompositeStress } from '@/core/usecases/ledger/compositeStress';

const policy = {
  version: 'composite-stress-v1' as const, currency: 'KRW' as const,
  openingInvestment: 1000, openingBasis: 800, openingCash: 50,
  monthlyContribution: 40, monthlySpending: 100,
  baseline: { inflationBasisPoints: [0, 0, 0], returnBasisPoints: [0, 0, 0] },
  stress: { inflationBasisPoints: [1000, 2000, 0], returnBasisPoints: [1000, -5000, 1000] },
};

describe('experimental composite comparison', () => {
  it('matches an independent three-month whole-won fixture', () => {
    const { stress } = compareCompositeStress(policy);
    expect(stress.months.map(m => [m.target, m.valuedInvestment, m.sale, m.basisRemoved, m.closingInvestment, m.closingBasis, m.closingCash, m.closingRealInvestment])).toEqual([
      [110, 1100, 20, 15, 1080, 785, 0, 982],
      [132, 540, 92, 134, 448, 651, 0, 339],
      [132, 493, 92, 121, 401, 530, 0, 304],
    ]);
  });

  it('compares the same policy on distinct explicit paths', () => {
    const result = compareCompositeStress(policy);
    expect(result.baseline.months.map(m => [m.target, m.valuedInvestment, m.closingInvestment])).toEqual([[100, 1000, 990], [100, 990, 930], [100, 930, 870]]);
    expect(result.stress.months[1].priceIndex).toEqual({ numerator: '33', denominator: '25' });
  });

  it('reports depletion, shortfall and total-loss basis writeoff without borrowing', () => {
    const path = { inflationBasisPoints: [0, 0, 0], returnBasisPoints: [0, -10000, 0] };
    const result = compareCompositeStress({ ...policy, openingInvestment: 50, openingBasis: 80, openingCash: 0, monthlyContribution: 10, monthlySpending: 30, baseline: path, stress: path });
    expect(result.stress.months.map(m => [m.cashSpent, m.sale, m.basisRemoved, m.basisWrittenOff, m.shortfall, m.closingInvestment, m.closingBasis])).toEqual([
      [10, 20, 32, 0, 0, 30, 48], [10, 0, 0, 48, 20, 0, 0], [10, 0, 0, 0, 20, 0, 0],
    ]);
  });

  it('snapshots and freezes policy and results', () => {
    const source = structuredClone(policy);
    const result = compareCompositeStress(source);
    source.stress.inflationBasisPoints[0] = 0;
    source.openingCash = 0;
    expect(result.policy.stress.inflationBasisPoints[0]).toBe(1000);
    expect(result.policy.openingCash).toBe(50);
    expect(Object.isFrozen(result.stress.months[0])).toBe(true);
    expect(Object.isFrozen(result.policy.stress.inflationBasisPoints)).toBe(true);
    expect(Object.isFrozen(result.stress.months[0].priceIndex)).toBe(true);
  });

  it('rejects unsupported, malformed, inconsistent and unsafe inputs or outputs', () => {
    for (const extra of [{ tax: 0 }, { fees: 0 }, { pension: 0 }, { assetId: 'ETF' }]) expect(() => compareCompositeStress({ ...policy, ...extra })).toThrow();
    for (const invalid of [[], [-10000], [NaN], [100001], Array(1)]) {
      expect(() => compareCompositeStress({ ...policy, stress: { ...policy.stress, inflationBasisPoints: invalid } })).toThrow();
    }
    expect(() => compareCompositeStress({ ...policy, monthlyContribution: -1 })).toThrow();
    expect(() => compareCompositeStress({ ...policy, stress: { inflationBasisPoints: [0], returnBasisPoints: [0] } })).toThrow();
    const growth = { inflationBasisPoints: Array(10).fill(0), returnBasisPoints: Array(10).fill(100000) };
    expect(() => compareCompositeStress({ ...policy, openingInvestment: 1e12, baseline: growth, stress: growth })).toThrow();
    const inflation = { inflationBasisPoints: Array(10).fill(100000), returnBasisPoints: Array(10).fill(0) };
    expect(() => compareCompositeStress({ ...policy, monthlySpending: 1e12, baseline: inflation, stress: inflation })).toThrow();
  });
});
