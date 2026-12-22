import { expect, test } from 'vitest';
import type { SimulationParams } from '@/core/entities/types';
import { SimulationEngine } from '@/core/usecases/SimulationEngine';
import { runFrozenPlan } from '@/core/usecases/spending/freezeSpendingPlan';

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

test('nominal stress cannot bypass the boundary with a positive return shock', () => {
  expect(() => engine.runSingle(params, [50], 2026, window)).toThrow('Economic stress is unsupported');
});

test.each(['nominal', 'real'] as const)('rejects stress in %s inflation mode', (inflationMode) => {
  expect(() => engine.runSingle({ ...params, inflationMode }, undefined, 2026, window))
    .toThrow('Economic stress is unsupported');
});

test('rejects stress when inflation mode defaults to real', () => {
  const { inflationMode: _mode, ...plan } = params;
  expect(() => engine.runSingle(plan as SimulationParams, undefined, 2026, window))
    .toThrow('Economic stress is unsupported');
});

test('rejects stress even when the plan is missing', () => {
  expect(() => engine.runSingle(null as unknown as SimulationParams, undefined, 2026, window))
    .toThrow('Economic stress is unsupported');
});

test('frozen plans cannot bypass the stress boundary', () => {
  expect(() => runFrozenPlan(engine, { params, monthlyTargetSpending: 1_000_000 }, [50],
    { simulationStartYear: 2026, economicStress: window })).toThrow('Economic stress is unsupported');
});

test('explicitly absent stress leaves the default simulation unchanged', () => {
  expect(engine.runSingle(params, undefined, 2026, undefined)).toEqual(engine.runSingle(params, undefined, 2026));
});
