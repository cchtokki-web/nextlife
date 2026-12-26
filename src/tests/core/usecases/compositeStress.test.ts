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

  it('uses captured descriptors instead of later proxy property reads', () => {
    const source = new Proxy(structuredClone(policy), {
      get(target, key, receiver) {
        if (key === 'monthlySpending') return -1;
        return Reflect.get(target, key, receiver);
      },
    });
    const result = compareCompositeStress(source);
    expect(result.policy.monthlySpending).toBe(100);
    expect(result.baseline.months[0].target).toBe(100);
  });

  it('does not invoke an inherited custom array iterator', () => {
    const values = [0, 0, 0];
    const prototype = Object.create(Array.prototype);
    prototype[Symbol.iterator] = () => { throw new Error('iterator invoked'); };
    Object.setPrototypeOf(values, prototype);
    expect(() => compareCompositeStress({ ...policy, baseline: { ...policy.baseline, inflationBasisPoints: values } })).toThrow('Unsupported or unsafe');
  });

  it('rejects accessors and sparse arrays without invoking getters', () => {
    const values = [0, 0, 0];
    const getter = () => { throw new Error('getter invoked'); };
    Object.defineProperty(values, '0', { get: getter, configurable: true });
    expect(() => compareCompositeStress({ ...policy, baseline: { ...policy.baseline, inflationBasisPoints: values } })).toThrow('Unsupported or unsafe');
    expect(() => compareCompositeStress({ ...policy, baseline: { ...policy.baseline, inflationBasisPoints: Array(3) } })).toThrow('Unsupported or unsafe');
  });

  it('captures an indexed proxy descriptor only once', () => {
    let reads = 0;
    const values = new Proxy([0, 0, 0], {
      getOwnPropertyDescriptor(target, key) {
        const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
        if (key === '0' && descriptor) return { ...descriptor, value: reads++ === 0 ? 0 : 100001 };
        return descriptor;
      },
    });
    const result = compareCompositeStress({ ...policy, baseline: { ...policy.baseline, inflationBasisPoints: values } });
    expect(reads).toBe(1);
    expect(result.policy.baseline.inflationBasisPoints[0]).toBe(0);
  });

  it('rejects a policy accessor without invoking it', () => {
    const source = structuredClone(policy);
    Object.defineProperty(source, 'openingCash', { get() { throw new Error('getter invoked'); }, enumerable: true });
    expect(() => compareCompositeStress(source)).toThrow('Unsupported or unsafe');
  });

  it('rejects differing snapshot path lengths even with a deceptive proxy', () => {
    const values = new Proxy([0], { get(target, key, receiver) { return key === 'length' ? 3 : Reflect.get(target, key, receiver); } });
    expect(() => compareCompositeStress({ ...policy, stress: { inflationBasisPoints: values, returnBasisPoints: values } })).toThrow('Unsupported or unsafe');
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
