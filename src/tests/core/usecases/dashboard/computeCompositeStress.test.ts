import { expect, test } from 'vitest';
import type { SimulationParams } from '@/core/entities/types';
import { SimulationEngine } from '@/core/usecases/SimulationEngine';
import * as stressModule from '@/core/usecases/dashboard/computeCompositeStress';

const plan: SimulationParams = {
  userProfile: { currentAge: 60, retirementAge: 60, expectancy: 64, targetMonthlySpending: 1_000_000 },
  assets: [{ id: 'a', type: 'etf', ticker: 'A', name: 'A', quantity: 1, averagePrice: 30_500_000,
    totalReturn: 0, dividendYield: 0, monthlyContribution: 0, reinvestDividend: false, currency: 'KRW' }],
  nationalPension: { expectedMonthlyAmount: 0 }, privatePensions: [], otherIncomes: [],
  inflationRate: 2, inflationMode: 'nominal', baseExchangeRate: 1350,
  exchangeScenario: 'base', displayCurrency: 'KRW',
};
const engine = new SimulationEngine();

test('reports the first ledger shortage in each path in the same present-day purchasing power', () => {
  const snapshot = structuredClone(plan);
  const comparison = stressModule.computeCompositeStress(plan, engine);
  if (!comparison) throw new Error('expected a comparison');
  expect(comparison.window).toEqual({ startAge: 60, endAge: 62, inflationIncrease: 3, totalReturnCap: -10 });
  const baselineRow = engine.runSingle(plan).yearlyResults.find((row) => row.unmetSpending > 0)!;
  const stressRow = engine.runSingle(plan, undefined, undefined, comparison.window).yearlyResults
    .find((row) => row.unmetSpending > 0)!;
  expect(comparison.baseline?.age).toBe(62);
  expect(comparison.stress?.age).toBe(62);
  expect(comparison.baseline?.monthlyAmount).toBeCloseTo(baselineRow.unmetSpending / 12 / 1.02 ** 2);
  expect(comparison.stress?.monthlyAmount).toBeCloseTo(stressRow.unmetSpending / 12 / 1.05 ** 2);
  expect(comparison.stress!.monthlyAmount).toBeGreaterThan(comparison.baseline!.monthlyAmount);
  expect(plan).toEqual(snapshot);
  expect(stressModule.computeCompositeStress(plan, engine)).toEqual(comparison);
});
