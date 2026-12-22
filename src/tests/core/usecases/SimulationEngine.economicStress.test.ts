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

test('a stressed real balance equals the nominal balance deflated by the actual price level', () => {
  const plan: SimulationParams = {
    ...params,
    userProfile: { ...params.userProfile, currentAge: 60, retirementAge: 60, expectancy: 60, targetMonthlySpending: 0 },
  };
  const nominal = engine.runSingle(plan, undefined, 2026, window).yearlyResults[0];
  const real = engine.runSingle({ ...plan, inflationMode: 'real' }, undefined, 2026, window).yearlyResults[0];
  // No flows or dividends: one year at -10% nominal, deflated by 5% inflation.
  expect(nominal.totalAssets).toBeCloseTo(900_000_000, 2);
  expect(real.totalAssets).toBeCloseTo(900_000_000 / 1.05, 2);
});

test('temporary inflation reduces real cash growth during the shock but not after it', () => {
  const plan: SimulationParams = {
    ...params, assets: [], otherIncomes: [{ id: 'i', label: 'I', monthlyAmount: 1_000_000, currency: 'KRW' }],
    userProfile: { ...params.userProfile, targetMonthlySpending: 0 },
    inflationMode: 'real', cashYieldRate: 2,
  };
  const stress = engine.runSingle(plan, undefined, 2026, window).yearlyResults;
  expect(stress[0].investmentReturn).toBe(0);
  expect(stress[1].investmentReturn).toBeLessThan(0);
  expect(stress[3].investmentReturn).toBeLessThan(0);
  expect(stress[4].investmentReturn).toBe(0);
});

test('healthcare indexes nominal amounts at onset and compounds real growth over the actual shock years', () => {
  const plan: SimulationParams = {
    ...params, healthcare: { enabled: true, costGrowthRate: 5, baseMonthlyCost: 100,
      longTermCareEnabled: true, longTermCareStartAge: 63, longTermCareMonthlyCost: 200,
      shockEnabled: true, shockAge: 63, shockAmount: 1000 },
  };
  const nominal = engine.runSingle(plan, undefined, 2026, window).yearlyResults;
  const real = engine.runSingle({ ...plan, inflationMode: 'real' }, undefined, 2026, window).yearlyResults;
  expect(nominal[4].healthcareSpending).toBeCloseTo((1200 + 2400 + 1000) * 1.02 * 1.05 ** 3);
  expect(real[4].healthcareSpending).toBeCloseTo(1200 + 2400 + 1000);
  expect(real[5].healthcareSpending).toBeCloseTo((1200 + 2400) * 1.03);
});
