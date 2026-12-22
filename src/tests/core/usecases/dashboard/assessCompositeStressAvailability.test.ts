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

test('inherited array indices cannot fill an asset hole', () => {
  const plan = structuredClone(supported);
  plan.assets = new Array(1);
  Object.defineProperty(Array.prototype, '0', { value: supported.assets[0], configurable: true, writable: true });
  try { expect(assessCompositeStressAvailability(plan).inputCompatible).toBe(false); }
  finally { delete (Array.prototype as unknown as Record<string, unknown>)[0]; }
});

test.each(['plan', 'asset', 'index'] as const)('rejects %s accessor without invoking it', (part) => {
  const plan = structuredClone(supported);
  const target = part === 'plan' ? plan : part === 'asset' ? plan.assets[0] : plan.assets;
  const key = part === 'plan' ? 'inflationRate' : part === 'asset' ? 'quantity' : '0';
  let calls = 0;
  Object.defineProperty(target, key, { configurable: true, enumerable: true, get() { calls++; throw Error('getter'); } });
  expect(assessCompositeStressAvailability(plan).inputCompatible).toBe(false);
  expect(calls).toBe(0);
});

test('ignores an inherited optional getter on Object.prototype', () => {
  const plan = structuredClone(supported);
  let calls = 0;
  Object.defineProperty(Object.prototype, 'isaAccounts', { configurable: true, get() { calls++; return []; } });
  try {
    expect(assessCompositeStressAvailability(plan).inputCompatible).toBe(true);
    expect(calls).toBe(0);
  } finally { delete (Object.prototype as Record<string, unknown>).isaAccounts; }
});

test('null-prototype input records remain unsupported', () => {
  const plan = structuredClone(supported);
  Object.setPrototypeOf(plan, null);
  expect(assessCompositeStressAvailability(plan).inputCompatible).toBe(false);
});

test('proxy trap errors fail closed', () => {
  const plan = new Proxy(structuredClone(supported), { ownKeys() { throw Error('trap'); } });
  expect(assessCompositeStressAvailability(plan).inputCompatible).toBe(false);
});

test('invalid reinvest flag and asset tax metadata have actionable paths', () => {
  const plan = structuredClone(supported);
  (plan.assets[0] as unknown as Record<string, unknown>).reinvestDividend = 'yes';
  (plan.assets[0] as unknown as Record<string, unknown>).taxCategory = 'unknown';
  const reasons = assessCompositeStressAvailability(plan).reasons;
  expect(reasons).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: 'assets[0].reinvestDividend', message: expect.stringMatching(/boolean/i) }),
    expect.objectContaining({ path: 'assets[0].taxCategory', code: 'TAX_UNVERIFIED' }),
  ]));
});
