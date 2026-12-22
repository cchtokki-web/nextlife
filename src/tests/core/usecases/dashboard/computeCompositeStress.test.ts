import { expect, test } from 'vitest';
import type { SimulationParams } from '@/core/entities/types';
import { SimulationEngine } from '@/core/usecases/SimulationEngine';
import { computeCompositeStress } from '@/core/usecases/dashboard/computeCompositeStress';

const plan: SimulationParams = {
  userProfile: { currentAge: 60, retirementAge: 60, expectancy: 60, targetMonthlySpending: 0 },
  assets: [{ id: 'a', type: 'etf', ticker: 'A', name: 'A', quantity: 1, averagePrice: 1_000_000_000,
    totalReturn: 20, dividendYield: 0, monthlyContribution: 0, reinvestDividend: false, currency: 'KRW', assetMarket: 'KR_ETF' }],
  nationalPension: { expectedMonthlyAmount: 0 }, privatePensions: [], otherIncomes: [],
  inflationRate: 2, inflationMode: 'nominal', baseExchangeRate: 1350,
  exchangeScenario: 'base', displayCurrency: 'KRW',
};

test('deflates each nominal closing balance by its own end-of-year price level', () => {
  const before = structuredClone(plan);
  const result = computeCompositeStress(plan, new SimulationEngine());
  expect(result.baselineYears[0].closingRealAssets).toBeCloseTo(1_200_000_000 / 1.02, 2);
  expect(result.stressYears[0].closingRealAssets).toBeCloseTo(900_000_000 / 1.05, 2);
  expect(plan).toEqual(before);
});

test('uses inclusive stress years and preserves accumulated prices afterward', () => {
  const p = structuredClone(plan);
  p.userProfile = { currentAge: 59, retirementAge: 60, expectancy: 64, targetMonthlySpending: 0 };
  const result = computeCompositeStress(p, new SimulationEngine());
  const nominal = [1.2, 1.2 * 0.9, 1.2 * 0.9 ** 2, 1.2 * 0.9 ** 3, 1.2 ** 2 * 0.9 ** 3, 1.2 ** 3 * 0.9 ** 3];
  const prices = [1.02, 1.02 * 1.05, 1.02 * 1.05 ** 2, 1.02 * 1.05 ** 3, 1.02 ** 2 * 1.05 ** 3, 1.02 ** 3 * 1.05 ** 3];
  result.stressYears.forEach((row, i) => expect(row.closingRealAssets).toBeCloseTo(1e9 * nominal[i] / prices[i], 2));
});

test('deflates annual shortage by opening prices', () => {
  const p = structuredClone(plan);
  p.assets[0].averagePrice = 0;
  p.userProfile = { currentAge: 59, retirementAge: 60, expectancy: 63, targetMonthlySpending: 1_000_000 };
  const result = computeCompositeStress(p, new SimulationEngine());
  expect(result.stressYears.map(row => row.annualRealShortage)).toEqual([
    0, expect.closeTo(12_000_000, 5), expect.closeTo(12_000_000, 5),
    expect.closeTo(12_000_000, 5), expect.closeTo(12 * Math.round(1_000_000 * 1.02 * 1.05 ** 3) / (1.02 * 1.05 ** 3), 5),
  ]);
  expect(result.stress).toEqual({ age: 60, monthlyAmount: expect.closeTo(1_000_000, 5) });
});

test('does not improve a nominal return already below the cap', () => {
  const p = structuredClone(plan);
  p.assets[0].totalReturn = -20;
  const result = computeCompositeStress(p, new SimulationEngine());
  expect(result.stressYears[0].closingRealAssets).toBeCloseTo(800_000_000 / 1.05, 2);
});

test.each([
  (p: SimulationParams) => { p.inflationMode = 'real'; },
  (p: SimulationParams) => { p.assets[0].currency = 'USD'; },
  (p: SimulationParams) => { p.assets[0].assetMarket = 'US_ETF'; },
  (p: SimulationParams) => { p.assets[0].quantity = -1; },
  (p: SimulationParams) => { p.assets[0].dividendYield = 1; },
  (p: SimulationParams) => { p.assets[0].monthlyContribution = 1; },
  (p: SimulationParams) => { p.assets[0].contributionAmount = 1; },
  (p: SimulationParams) => { p.assets.push(structuredClone(p.assets[0])); },
  (p: SimulationParams) => { p.nationalPension.expectedMonthlyAmount = 1; },
  (p: SimulationParams) => { p.privatePensions = [{} as SimulationParams['privatePensions'][number]]; },
  (p: SimulationParams) => { p.isaAccounts = [{} as NonNullable<SimulationParams['isaAccounts']>[number]]; },
  (p: SimulationParams) => { p.otherIncomes.push({ id: 'x', label: 'x', monthlyAmount: 1, currency: 'KRW' }); },
  (p: SimulationParams) => { p.healthcare = { enabled: false } as SimulationParams['healthcare']; },
  (p: SimulationParams) => { p.assetFloor = 0; },
  (p: SimulationParams) => { p.spendingStrategy = 'dividend_only'; },
  (p: SimulationParams) => { p.taxSettings = {} as SimulationParams['taxSettings']; },
  (p: SimulationParams) => { p.inflationRate = Number.NaN; },
])('rejects unsupported inputs without mutation (%#)', (modify) => {
  const p = structuredClone(plan);
  modify(p);
  const before = structuredClone(p);
  expect(() => computeCompositeStress(p, new SimulationEngine())).toThrow('Unsupported composite stress input');
  expect(p).toEqual(before);
});
