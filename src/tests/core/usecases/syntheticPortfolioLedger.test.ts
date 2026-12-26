import { describe, expect, it } from 'vitest';
import { runSyntheticPortfolio } from '@/core/usecases/ledger/syntheticPortfolioLedger';

const input = {
  version: 'synthetic-portfolio-v1' as const, currency: 'KRW' as const,
  openingInvestment: 1100, openingBasis: 1100, openingCash: 0, monthlySpending: 110,
  monthlyReturnBasisPoints: [1000, -5000, 0],
};

describe('isolated hypothetical portfolio', () => {
  it('applies varying returns before cash-first withdrawals with proportional basis', () => {
    const result = runSyntheticPortfolio(input);
    expect(result.months.map(m => [m.valuedInvestment, m.cashSpent, m.sale, m.basisRemoved, m.shortfall, m.closingInvestment, m.closingBasis])).toEqual([
      [1210, 0, 110, 100, 0, 1100, 1000],
      [550, 0, 110, 200, 0, 440, 800],
      [440, 0, 110, 200, 0, 330, 600],
    ]);
  });

  it('spends cash first and reports depletion and later shortfalls', () => {
    const { months } = runSyntheticPortfolio({ ...input, openingInvestment: 100, openingBasis: 80, openingCash: 70, monthlySpending: 120, monthlyReturnBasisPoints: [0, 0, 0] });
    expect(months.map(m => [m.cashSpent, m.sale, m.basisRemoved, m.shortfall, m.closingInvestment, m.closingBasis])).toEqual([
      [70, 50, 40, 0, 50, 40], [0, 50, 40, 70, 0, 0], [0, 0, 0, 120, 0, 0],
    ]);
  });

  it('rounds ties upward and writes off basis on a total loss', () => {
    const { months } = runSyntheticPortfolio({ ...input, openingInvestment: 5, openingBasis: 3, monthlySpending: 2, monthlyReturnBasisPoints: [-5000, -10000] });
    expect(months.map(m => [m.valuedInvestment, m.basisRemoved, m.basisWrittenOff, m.closingBasis, m.shortfall])).toEqual([[3, 2, 0, 1, 0], [0, 0, 1, 0, 2]]);
  });

  it('matches an independent exact fraction oracle and conservation equations', () => {
    const policy = { ...input, openingInvestment: 137, openingBasis: 191, openingCash: 23, monthlySpending: 17, monthlyReturnBasisPoints: [713, -3333, 1, 1234, -1111, 0, 5000, -8000, 0] };
    const result = runSyntheticPortfolio(policy);
    // Error is compared in exact half-won units, not floating point.
    const nearest = (n: bigint, d: bigint, actual: number) => {
      const error = BigInt(actual) * d - n;
      expect(BigInt(2) * error > -d && BigInt(2) * error <= d).toBe(true);
    };
    for (const m of result.months) {
      nearest(BigInt(m.openingInvestment) * BigInt(10000 + m.returnBasisPoints), BigInt(10000), m.valuedInvestment);
      if (m.valuedInvestment > 0) nearest(BigInt(m.openingBasis) * BigInt(m.sale), BigInt(m.valuedInvestment), m.basisRemoved);
      expect(m.openingCash).toBe(m.cashSpent + m.closingCash);
      expect(m.valuedInvestment).toBe(m.sale + m.closingInvestment);
      expect(m.openingBasis).toBe(m.basisRemoved + m.basisWrittenOff + m.closingBasis);
      expect(m.paid + m.shortfall).toBe(policy.monthlySpending);
      expect(m.cashSpent).toBe(Math.min(m.openingCash, policy.monthlySpending));
    }
  });

  it('snapshots the supplied policy and returns', () => {
    const source = { ...input, monthlyReturnBasisPoints: [0] };
    const result = runSyntheticPortfolio(source);
    source.monthlyReturnBasisPoints[0] = 900;
    source.openingInvestment = 1;
    expect(result.policy.openingInvestment).toBe(1100);
    expect(result.policy.monthlyReturnBasisPoints).toEqual([0]);
  });

  it('snapshots indexed values without invoking an inherited iterator', () => {
    const rates = [0];
    const prototype = Object.create(Array.prototype);
    prototype[Symbol.iterator] = function* () { yield 100001; yield 100001; };
    Object.setPrototypeOf(rates, prototype);
    const result = runSyntheticPortfolio({ ...input, monthlyReturnBasisPoints: rates });
    expect(result.policy.monthlyReturnBasisPoints).toEqual([0]);
    expect(result.months.map(m => m.returnBasisPoints)).toEqual([0]);
  });

  it('never invokes an inherited iterator even when it would be unbounded', () => {
    const rates = [0];
    const prototype = Object.create(Array.prototype);
    Object.defineProperty(prototype, Symbol.iterator, { get() { throw new Error('iterator accessed'); } });
    Object.setPrototypeOf(rates, prototype);
    expect(runSyntheticPortfolio({ ...input, monthlyReturnBasisPoints: rates }).months).toHaveLength(1);
  });

  it('rejects an own custom iterator without invoking it', () => {
    const rates = [0];
    let invoked = false;
    rates[Symbol.iterator] = function* () { invoked = true; while (true) yield 0; };
    expect(() => runSyntheticPortfolio({ ...input, monthlyReturnBasisPoints: rates })).toThrow();
    expect(invoked).toBe(false);
  });

  it('rejects sparse and accessor indices without invoking getters', () => {
    let invoked = false;
    const accessor = [0];
    Object.defineProperty(accessor, '0', { get() { invoked = true; return 0; } });
    for (const rates of [accessor, Array(2), [0, , 0]]) {
      expect(() => runSyntheticPortfolio({ ...input, monthlyReturnBasisPoints: rates })).toThrow();
    }
    expect(invoked).toBe(false);
  });

  it('accepts the maximum number of rates and rejects oversized arrays', () => {
    expect(runSyntheticPortfolio({ ...input, monthlyReturnBasisPoints: Array(1200).fill(0) }).months).toHaveLength(1200);
    expect(() => runSyntheticPortfolio({ ...input, monthlyReturnBasisPoints: Array(1201).fill(0) })).toThrow();
    expect(() => runSyntheticPortfolio({ ...input, monthlyReturnBasisPoints: Array(2 ** 32 - 1) })).toThrow();
  });

  it('rejects unsupported fields, invalid values, malformed arrays and unsafe outputs', () => {
    for (const extra of [{ income: 1 }, { tax: 0 }, { fee: 0 }, { assetId: 'x' }]) {
      expect(() => runSyntheticPortfolio({ ...input, ...extra })).toThrow();
    }
    for (const rates of [[], [-10001], [100001], [NaN], [Infinity], Array(1)]) {
      expect(() => runSyntheticPortfolio({ ...input, monthlyReturnBasisPoints: rates })).toThrow();
    }
    expect(() => runSyntheticPortfolio({ ...input, openingCash: -1 })).toThrow();
    expect(() => runSyntheticPortfolio({ ...input, openingInvestment: 1e12, monthlyReturnBasisPoints: Array(10).fill(100000) })).toThrow();
  });
});
