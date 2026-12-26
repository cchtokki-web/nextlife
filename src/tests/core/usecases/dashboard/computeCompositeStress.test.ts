import { expect, test } from 'vitest';
import type { SimulationParams } from '@/core/entities/types';
import { SimulationEngine } from '@/core/usecases/SimulationEngine';
import { computeCompositeStress } from '@/core/usecases/dashboard/computeCompositeStress';

const plan: SimulationParams = {
  userProfile: { currentAge: 60, retirementAge: 60, expectancy: 62, targetMonthlySpending: 0 },
  assets: [{ id: 'a', type: 'etf', ticker: 'A', name: 'A', quantity: 1, averagePrice: 1_000_000_000,
    totalReturn: 20, dividendYield: 0, monthlyContribution: 0, reinvestDividend: false, currency: 'KRW', assetMarket: 'KR_ETF' }],
  nationalPension: { expectedMonthlyAmount: 0 }, privatePensions: [], otherIncomes: [],
  inflationRate: 2, inflationMode: 'nominal', baseExchangeRate: 1350,
  exchangeScenario: 'base', displayCurrency: 'KRW',
};

test('prototype is unavailable even if a caller supplies a permissive engine', () => {
  const engine = new SimulationEngine();
  engine.runSingle = () => { throw new Error('engine reached'); };
  expect(() => computeCompositeStress(plan, engine)).toThrow('Composite stress calculation is unavailable');
});

test('prototype rejects without inspecting an unsafe input or invoking the engine', () => {
  const p = new Proxy(plan, { get() { throw Error('input accessed'); } });
  const engine = new SimulationEngine();
  engine.runSingle = () => { throw Error('engine reached'); };
  expect(() => computeCompositeStress(p, engine)).toThrow('Composite stress calculation is unavailable');
});
