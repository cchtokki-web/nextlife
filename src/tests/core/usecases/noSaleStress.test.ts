import { describe, expect, it } from 'vitest';
import { compareNoSaleStress } from '@/core/usecases/ledger/noSaleStress';

const fixture = {
  version: 'no-sale-v1', currency: 'KRW', inflowClassification: 'caller-declared-net', contributionFunding: 'external',
  openingInvestment: 1000, openingBasis: 1000, openingCash: 30,
  monthlyAssetContribution: 100, monthlyNetCashInflow: 50, monthlyBaseSpending: 50,
  baseline: { inflationBasisPoints: [0, 0], returnBasisPoints: [0, 0] },
  stress: { inflationBasisPoints: [0, 0], returnBasisPoints: [1000, -5000] },
} as const;

describe('internal no-sale stress ledger', () => {
  it('reconciles the independent whole-won two-month oracle', () => {
    const result = compareNoSaleStress(fixture);
    expect(result.stress.map(m => [m.valuedInvestment, m.closingInvestment, m.closingBasis, m.closingCash])).toEqual([[1100,1200,1100,30],[600,700,1200,30]]);
    expect(result.baseline.map(m => [m.closingInvestment,m.closingBasis,m.closingCash])).toEqual([[1100,1100,30],[1200,1200,30]]);
  });

  it('indexes spending before use and rounds monetary postings half-up', () => {
    const path = { inflationBasisPoints: [1000, 2000], returnBasisPoints: [5000, -10000] };
    const r = compareNoSaleStress({ ...fixture, openingInvestment: 1, openingBasis: 5, monthlyAssetContribution: 0, monthlyBaseSpending: 5, baseline: path, stress: path });
    expect(r.stress.map(m => [m.valuedInvestment, m.cashSpent, m.closingBasis, m.priceIndex])).toEqual([
      [2, 6, 5, { numerator: '11', denominator: '10' }],
      [0, 7, 5, { numerator: '33', denominator: '25' }],
    ]);
  });

  it('reconciles every posting without cash/investment cross-subsidy', () => {
    for (const m of compareNoSaleStress(fixture).stress) {
      expect(m.closingInvestment).toBe(m.valuedInvestment + m.assetContribution);
      expect(m.closingBasis).toBe(m.openingBasis + m.assetContribution);
      expect(m.closingCash).toBe(m.openingCash + m.netCashInflow - m.cashSpent);
    }
  });

  it('fails closed if either path would require a sale', () => {
    expect(() => compareNoSaleStress({ ...fixture, openingCash: 0, monthlyNetCashInflow: 0 })).toThrow('Unsupported or unsafe');
    const bad = { inflationBasisPoints: [100000, 100000], returnBasisPoints: [0, 0] };
    expect(() => compareNoSaleStress({ ...fixture, stress: bad })).toThrow('Unsupported or unsafe');
  });

  it('does not infer duplicate funding from equal amounts', () => {
    const result = compareNoSaleStress({ ...fixture, monthlyAssetContribution: 50, monthlyNetCashInflow: 50 });
    expect(result.baseline[0]).toMatchObject({ assetContribution: 50, netCashInflow: 50 });
  });

  it('rejects legacy verified claims, cross-funding, unknown transactions and invalid paths', () => {
    for (const input of [
      { ...fixture, inflowClassification: 'verified-net' },
      { ...fixture, inflowClassification: 'gross' },
      { ...fixture, contributionFunding: 'cash' },
      { ...fixture, contributionFunding: 'net-cash-inflow' },
      { ...fixture, incomeTax: 0 },
      { ...fixture, inflowClassification: undefined },
      { ...fixture, stress: { ...fixture.stress, returnBasisPoints: [-10001, 0] } },
      { ...fixture, stress: { ...fixture.stress, returnBasisPoints: [0] } },
    ]) expect(() => compareNoSaleStress(input as never)).toThrow('Unsupported or unsafe');
  });

  it('rejects accessors, sparse and decorated arrays without invoking them', () => {
    const getter = () => { throw new Error('invoked'); };
    const source = { ...fixture };
    Object.defineProperty(source, 'openingCash', { get: getter });
    expect(() => compareNoSaleStress(source)).toThrow('Unsupported or unsafe');
    const sparse = Array(2);
    expect(() => compareNoSaleStress({ ...fixture, stress: { ...fixture.stress, returnBasisPoints: sparse } })).toThrow('Unsupported or unsafe');
    const decorated = [0, 0]; Object.defineProperty(decorated, Symbol.iterator, { value: getter });
    expect(() => compareNoSaleStress({ ...fixture, stress: { ...fixture.stress, returnBasisPoints: decorated } })).toThrow('Unsupported or unsafe');
  });

  it('rejects derived overflow and freezes result snapshots', () => {
    const path = { inflationBasisPoints: Array(20).fill(0), returnBasisPoints: Array(20).fill(100000) };
    expect(() => compareNoSaleStress({ ...fixture, openingInvestment: 1e12, baseline: path, stress: path })).toThrow('Unsupported or unsafe');
    const result = compareNoSaleStress(fixture);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.stress)).toBe(true);
    expect(Object.isFrozen(result.stress[0].priceIndex)).toBe(true);
  });
});
