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

test.each([59, 60, 61])('rejects a stress window extending beyond expectancy (%i)', (expectancy) => {
  const p = structuredClone(plan);
  p.userProfile.expectancy = expectancy;
  expect(() => computeCompositeStress(p, new SimulationEngine())).toThrow('Unsupported composite stress input');
});

test('deflates each nominal closing balance by its own end-of-year price level', () => {
  const before = structuredClone(plan);
  const result = computeCompositeStress(plan, new SimulationEngine());
  expect(result.baselineYears[0].closingRealAssets).toBeCloseTo(1_200_000_000 / 1.02, 2);
  expect(result.stressYears[0].closingRealAssets).toBeCloseTo(900_000_000 / 1.05, 2);
  expect(plan).toEqual(before);
});

test('rejects an accessor before calling the engine', () => {
  const p = structuredClone(plan);
  let calls = 0;
  Object.defineProperty(p.assets, '0', { get() { calls++; return plan.assets[0]; } });
  const engine = new SimulationEngine();
  engine.runSingle = () => { throw Error('engine called'); };
  expect(() => computeCompositeStress(p, engine)).toThrow('Unsupported composite stress input');
  expect(calls).toBe(0);
});

test('calculation gate ignores inherited optional getters before reaching the engine', () => {
  const p = structuredClone(plan);
  let calls = 0;
  const engine = new SimulationEngine();
  engine.runSingle = () => { throw Error('engine reached'); };
  Object.defineProperty(Object.prototype, 'isaAccounts', { configurable: true, get() { calls++; throw Error('getter'); } });
  try {
    expect(() => computeCompositeStress(p, engine)).toThrow('engine reached');
    expect(calls).toBe(0);
  } finally { delete (Object.prototype as Record<string, unknown>).isaAccounts; }
});

test('rejects an own optional getter before calling the engine', () => {
  const p = structuredClone(plan);
  let calls = 0;
  Object.defineProperty(p, 'isaAccounts', { get() { calls++; return []; } });
  const engine = new SimulationEngine();
  engine.runSingle = () => { throw Error('engine called'); };
  expect(() => computeCompositeStress(p, engine)).toThrow('Unsupported composite stress input');
  expect(calls).toBe(0);
});

test('rejects proxy trap failures before calling the engine', () => {
  const p = new Proxy(structuredClone(plan), { getOwnPropertyDescriptor() { throw Error('trap'); } });
  const engine = new SimulationEngine();
  engine.runSingle = () => { throw Error('engine called'); };
  expect(() => computeCompositeStress(p, engine)).toThrow('Unsupported composite stress input');
});

test('rejects a custom array iterator without invoking it', () => {
  const p = structuredClone(plan);
  let calls = 0;
  Object.defineProperty(p.assets, Symbol.iterator, { value: function* () { calls++; yield plan.assets[0]; } });
  const engine = new SimulationEngine();
  engine.runSingle = () => { throw Error('engine called'); };
  expect(() => computeCompositeStress(p, engine)).toThrow('Unsupported composite stress input');
  expect(calls).toBe(0);
});

test('passes a detached validated snapshot to the engine', () => {
  const p = structuredClone(plan);
  const engine = new SimulationEngine();
  const original = engine.runSingle.bind(engine);
  engine.runSingle = (...args) => {
    expect(args[0]).not.toBe(p);
    expect(args[0].assets[0]).not.toBe(p.assets[0]);
    return original(...args);
  };
  computeCompositeStress(p, engine);
});

test('rejects a sparse inherited asset before calling the engine', () => {
  const p = structuredClone(plan);
  p.assets = new Array(1);
  Object.defineProperty(Array.prototype, '0', { value: plan.assets[0], configurable: true, writable: true });
  try {
    const engine = new SimulationEngine();
    engine.runSingle = () => { throw Error('engine called'); };
    expect(() => computeCompositeStress(p, engine)).toThrow('Unsupported composite stress input');
  } finally { delete (Array.prototype as unknown as Record<string, unknown>)[0]; }
});

test('uses inclusive stress years and preserves accumulated prices afterward', () => {
  const p = structuredClone(plan);
  p.userProfile = { currentAge: 59, retirementAge: 60, expectancy: 64, targetMonthlySpending: 0 };
  const result = computeCompositeStress(p, new SimulationEngine());
  const nominal = [1.2, 1.2 * 0.9, 1.2 * 0.9 ** 2, 1.2 * 0.9 ** 3, 1.2 ** 2 * 0.9 ** 3, 1.2 ** 3 * 0.9 ** 3];
  const prices = [1.02, 1.02 * 1.05, 1.02 * 1.05 ** 2, 1.02 * 1.05 ** 3, 1.02 ** 2 * 1.05 ** 3, 1.02 ** 3 * 1.05 ** 3];
  result.stressYears.forEach((row, i) => expect(row.closingRealAssets).toBeCloseTo(1e9 * nominal[i] / prices[i], 2));
});

test.each(['plan', 'userProfile', 'asset', 'nationalPension'] as const)('rejects inherited properties on %s', (part) => {
  const p = structuredClone(plan);
  const target = part === 'plan' ? p : part === 'asset' ? p.assets[0] : p[part];
  Object.setPrototypeOf(target, { spendingStrategy: 'dividend_only' });
  expect(() => computeCompositeStress(p, new SimulationEngine())).toThrow('Unsupported composite stress input');
});

test.each([
  { quantity: 1, averagePrice: 0.00001 },
  { quantity: 0.5, averagePrice: 1 },
  { quantity: 2, averagePrice: Number.MAX_SAFE_INTEGER },
  { quantity: 1, averagePrice: Number.MAX_SAFE_INTEGER + 1 },
])('rejects fractional or unsafe won inputs and valuations %#', ({ quantity, averagePrice }) => {
  const p = structuredClone(plan);
  Object.assign(p.assets[0], { quantity, averagePrice });
  expect(() => computeCompositeStress(p, new SimulationEngine())).toThrow('Unsupported composite stress input');
});

test('rejects an unexpected taxable account withdrawal even with zero spending', () => {
  const engine = new SimulationEngine();
  const original = engine.runSingle.bind(engine);
  engine.runSingle = (...args) => {
    const result = original(...args);
    result.yearlyResults[0].generalAssetWithdrawal = 1;
    return result;
  };
  expect(() => computeCompositeStress(structuredClone(plan), engine)).toThrow('Unsupported composite stress input');
});

test('rejects spending because ETF sale tax classification is not verified', () => {
  const p = structuredClone(plan);
  p.userProfile = { currentAge: 59, retirementAge: 60, expectancy: 63, targetMonthlySpending: 1_000_000 };
  expect(() => computeCompositeStress(p, new SimulationEngine())).toThrow('Unsupported composite stress input');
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
