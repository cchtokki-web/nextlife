import { expect, test } from 'vitest';
import type { SimulationParams } from '@/core/entities/types';
import { SimulationEngine } from '@/core/usecases/SimulationEngine';

const params: SimulationParams = {
  userProfile: { currentAge: 59, retirementAge: 60, expectancy: 64, targetMonthlySpending: 1_000_000 },
  assets: [{ id: 'a', type: 'etf', ticker: 'A', name: 'A', quantity: 1, averagePrice: 1_000_000_000,
    totalReturn: 20, dividendYield: 0, monthlyContribution: 0, reinvestDividend: false, currency: 'KRW' }],
  nationalPension: { expectedMonthlyAmount: 0 },
  privatePensions: [], otherIncomes: [], inflationRate: 2, inflationMode: 'nominal',
  baseExchangeRate: 1350, exchangeScenario: 'base', displayCurrency: 'KRW',
};
const window = { startAge: 60, endAge: 62, inflationIncrease: 3, totalReturnCap: -10 };
const engine = new SimulationEngine();

test('temporary nominal stress preserves accumulation and compounds higher prices without a rebound in returns', () => {
  const baseline = engine.runSingle(params, undefined, 2026).yearlyResults;
  const stress = engine.runSingle(params, undefined, 2026, window).yearlyResults;

  expect(stress[0]).toEqual(baseline[0]);
  expect(stress[1].targetSpending).toBeCloseTo(12_000_000 * 1.02, 5);
  expect(stress[2].targetSpending).toBeCloseTo(12_000_000 * 1.02 * 1.05, 5);
  expect(stress[4].targetSpending).toBeCloseTo(12_000_000 * 1.02 * 1.05 ** 3, 5);
  expect(stress[5].targetSpending).toBeCloseTo(12_000_000 * 1.02 ** 2 * 1.05 ** 3, 5);
  for (const row of stress.slice(1, 4)) expect(row.investmentReturn).toBeLessThan(0);
  expect(stress[4].investmentReturn).toBeGreaterThan(0);
});

test('rejects direct real-mode stress rather than returning an approximate balance', () => {
  expect(() => engine.runSingle({ ...params, inflationMode: 'real' }, undefined, 2026, window))
    .toThrow('Real-mode economic stress is unsupported');
});

test('rejects stress when inflation mode defaults to real', () => {
  const { inflationMode: _mode, ...plan } = params;
  expect(() => engine.runSingle(plan as SimulationParams, undefined, 2026, window))
    .toThrow('Real-mode economic stress is unsupported');
});

test('healthcare indexes nominal amounts at onset over the actual shock years', () => {
  const plan: SimulationParams = {
    ...params, healthcare: { enabled: true, costGrowthRate: 5, baseMonthlyCost: 100,
      longTermCareEnabled: true, longTermCareStartAge: 63, longTermCareMonthlyCost: 200,
      shockEnabled: true, shockAge: 63, shockAmount: 1000 },
  };
  const nominal = engine.runSingle(plan, undefined, 2026, window).yearlyResults;
  expect(nominal[4].healthcareSpending).toBeCloseTo((1200 + 2400 + 1000) * 1.02 * 1.05 ** 3);
});
