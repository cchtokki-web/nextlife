import { expect, test } from 'vitest';
import type { SimulationParams } from '@/core/entities/types';
import { initialParams } from '@/infrastructure/storage/defaultParams';
import { assessCompositeStressAvailability } from '@/core/usecases/dashboard/assessCompositeStressAvailability';

const supported: SimulationParams = {
  userProfile: { currentAge: 60, retirementAge: 60, expectancy: 62, targetMonthlySpending: 0 },
  assets: [{ id: 'a', type: 'etf', ticker: 'A', name: 'A', quantity: 1, averagePrice: 100,
    totalReturn: 5, dividendYield: 0, monthlyContribution: 0, reinvestDividend: false, currency: 'KRW', assetMarket: 'KR_ETF' }],
  nationalPension: { expectedMonthlyAmount: 0 }, privatePensions: [], otherIncomes: [],
  inflationRate: 2, inflationMode: 'nominal', baseExchangeRate: 1350, exchangeScenario: 'base', displayCurrency: 'KRW',
};

test('the exact synthetic subset remains unavailable as a real plan', () => {
  const before = structuredClone(supported);
  const result = assessCompositeStressAvailability(supported);
  expect(result.available).toBe(false);
  expect(result.inputCompatible).toBe(true);
  expect(result.reasons.map(r => r.code)).toContain('REAL_MODE_UNVERIFIED');
  expect(supported).toEqual(before);
});

test('default plan identifies pension, spending tax uncertainty and other unsupported inputs', () => {
  const before = structuredClone(initialParams);
  const result = assessCompositeStressAvailability(initialParams);
  expect(result.available).toBe(false);
  expect(result.inputCompatible).toBe(false);
  expect(result.reasons.map(r => r.code)).toEqual(expect.arrayContaining([
    'REAL_MODE_UNVERIFIED', 'TAX_UNVERIFIED', 'NATIONAL_PENSION_UNSUPPORTED', 'PRIVATE_PENSION_UNSUPPORTED', 'ASSETS_UNSUPPORTED', 'INFLATION_UNSUPPORTED',
  ]));
  expect(initialParams).toEqual(before);
});

test('reports healthcare and tax settings explicitly without dropping them', () => {
  const plan = structuredClone(supported);
  plan.healthcare = { enabled: false } as SimulationParams['healthcare'];
  plan.taxSettings = {} as SimulationParams['taxSettings'];
  const before = structuredClone(plan);
  const result = assessCompositeStressAvailability(plan);
  expect(result.inputCompatible).toBe(false);
  expect(result.reasons.map(r => r.code)).toEqual(expect.arrayContaining(['HEALTHCARE_UNSUPPORTED', 'TAX_UNVERIFIED']));
  expect(plan).toEqual(before);
});

test('unknown fields and inherited properties fail closed', () => {
  const plan = structuredClone(supported);
  Object.assign(plan.assets[0], { unknown: 1 });
  Object.setPrototypeOf(plan.userProfile, { other: true });
  const result = assessCompositeStressAvailability(plan);
  expect(result.inputCompatible).toBe(false);
  expect(result.reasons).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: 'UNSUPPORTED_FIELD', path: 'assets[0].unknown' }),
    expect.objectContaining({ code: 'INVALID_OBJECT', path: 'userProfile' }),
  ]));
});

test('unknown array properties fail closed', () => {
  const plan = structuredClone(supported);
  Object.assign(plan.privatePensions, { futureOption: true });
  expect(assessCompositeStressAvailability(plan).inputCompatible).toBe(false);
});

test('a sparse single-asset array does not pass screening', () => {
  const plan = structuredClone(supported);
  plan.assets = new Array(1);
  expect(assessCompositeStressAvailability(plan).inputCompatible).toBe(false);
});
