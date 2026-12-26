import { describe, expect, it } from 'vitest';
import { compareHypotheticalMonthlyStress } from '@/core/usecases/ledger/hypotheticalMonthlyStress';

const fixture = () => ({
  version: 'hypothetical-monthly-v1', currency: 'KRW', taxableState: 'no-taxable-events', inflowClassification: 'caller-declared-net',
  openingInvestment: 1000, openingBasis: 1000, openingCash: 30, monthlyBaseSpending: 50,
  funding: { version: 'monthly-funding-lots-v1', currency: 'KRW', months: [
    { month: '2026-01', lots: [{ id: 'a', amount: 160, classification: 'actual', origin: 'external-income' }], allocations: [{ id: 'c', lotId: 'a', amount: 50, purpose: 'cash' }, { id: 'i', lotId: 'a', amount: 100, purpose: 'contribution' }] },
    { month: '2026-02', lots: [{ id: 'b', amount: 150, classification: 'assumed', origin: 'external-income' }], allocations: [{ id: 'c', lotId: 'b', amount: 50, purpose: 'cash' }, { id: 'i', lotId: 'b', amount: 100, purpose: 'contribution' }] },
  ] },
  baseline: [{ month: '2026-01', inflationBasisPoints: 0, returnBasisPoints: 0 }, { month: '2026-02', inflationBasisPoints: 0, returnBasisPoints: 0 }],
  stress: [{ month: '2026-01', inflationBasisPoints: 0, returnBasisPoints: 1000 }, { month: '2026-02', inflationBasisPoints: 0, returnBasisPoints: -5000 }],
});
const run = (x: unknown) => compareHypotheticalMonthlyStress(JSON.stringify(x));
describe('hypothetical monthly comparison', () => {
  it('rejects duplicate decoded keys in nested objects', () => {
    const json = JSON.stringify(fixture()).replace('"amount":160', '"amount":1,"\\u0061mount":160');
    expect(() => compareHypotheticalMonthlyStress(json)).toThrow();
  });
  it.each([
    ['root', '"currency":"KRW"', '"currency":"KRW","currency":"KRW"'],
    ['funding', '"currency":"KRW","months"', '"currency":"KRW","currency":"KRW","months"'],
    ['path array', '"returnBasisPoints":0', '"returnBasisPoints":0,"returnBasisPoints":0'],
  ])('rejects duplicate keys at %s', (_label, original, replacement) => {
    const text = JSON.stringify(fixture());
    expect(text).toContain(original);
    expect(() => compareHypotheticalMonthlyStress(text.replace(original, replacement))).toThrow();
  });
  it('accepts valid whitespace, exponent numbers and key-like escaped strings', () => {
    const x = fixture(); x.funding.months[0].lots[0].id = 'a"amount":160\\';
    x.funding.months[0].allocations.forEach(a => { a.lotId = x.funding.months[0].lots[0].id; });
    const text = JSON.stringify(x, null, 2).replace('"openingInvestment": 1000', '"openingInvestment": 1e3');
    expect(compareHypotheticalMonthlyStress(text).baseline[0].closingInvestment).toBe(1100);
  });
  it('rejects oversized and excessively nested JSON', () => {
    expect(() => compareHypotheticalMonthlyStress(' '.repeat(5_000_001))).toThrow();
    const text = JSON.stringify(fixture()).replace('"funding":{', '"funding":' + '['.repeat(40) + '{').replace('},"baseline"', '}' + ']'.repeat(40) + ',"baseline"');
    expect(() => compareHypotheticalMonthlyStress(text)).toThrow();
  });
  it('allows a safe derived investment above the external opening limit', () => {
    const x = fixture(); x.openingInvestment = 1e12; x.openingBasis = 0;
    x.baseline[0].returnBasisPoints = 10000;
    const result = run(x);
    expect(result.baseline[0].closingInvestment).toBe(2e12 + 100);
    expect(result.baseline[1].closingInvestment).toBe(2e12 + 200);
  });
  it('rejects external openings above the declared limit and unsafe derived growth', () => {
    const x = fixture(); x.openingInvestment = 1e12 + 1;
    expect(() => run(x)).toThrow();
    x.openingInvestment = 1e12;
    x.baseline.forEach(p => { p.returnBasisPoints = 100000; });
    x.funding.months[0].lots[0].amount = Number.MAX_SAFE_INTEGER;
    x.funding.months[0].allocations[1].amount = Number.MAX_SAFE_INTEGER - 50;
    expect(() => run(x)).toThrow();
  });
  it('uses only allocated funding in independent whole-won two-month comparison', () => {
    const result = run(fixture());
    expect(result.assumptionsLabel).toBe('caller-declared assumptions');
    expect(result.baseline.map(m => [m.month, m.closingInvestment, m.closingBasis, m.closingCash])).toEqual([['2026-01',1100,1100,30],['2026-02',1200,1200,30]]);
    expect(result.stress.map(m => [m.closingInvestment, m.closingBasis, m.closingCash])).toEqual([[1200,1100,30],[700,1200,30]]);
  });
  it('requires an explicit caller declaration that allocated income is net', () => {
    const x = fixture();
    expect(() => run(x)).not.toThrow();
    delete (x as Partial<typeof x>).inflowClassification;
    expect(() => run(x)).toThrow();
  });
  it('indexes cumulative inflation and rounds half up independently', () => {
    const x = fixture(); x.monthlyBaseSpending = 5; x.openingInvestment = 1; x.openingBasis = 5;
    x.stress[0].inflationBasisPoints = 1000; x.stress[1].inflationBasisPoints = 2000;
    x.stress[0].returnBasisPoints = 5000; x.stress[1].returnBasisPoints = -10000;
    const r = run(x);
    expect(r.stress.map(m => [m.valuedInvestment, m.cashSpent, m.closingCash])).toEqual([[2,6,74],[0,7,117]]);
  });
  it('rejects allocation aggregate overflow even when each allocation is safe', () => {
    const x = fixture(); const m = x.funding.months[0];
    m.lots = [1,2].map(i => ({ id: String(i), amount: Number.MAX_SAFE_INTEGER, classification: 'assumed', origin: 'external-income' }));
    m.allocations = [1,2].map(i => ({ id: String(i), lotId: String(i), amount: Number.MAX_SAFE_INTEGER, purpose: 'cash' }));
    expect(() => run(x)).toThrow();
  });
  it.each(['lot','allocation','source','overallocation'])('rejects duplicate or overallocated %s', kind => {
    const x = fixture(), m = x.funding.months[0];
    if (kind === 'lot') m.lots.push({ ...m.lots[0] });
    if (kind === 'allocation') m.allocations[1].id = m.allocations[0].id;
    if (kind === 'overallocation') m.allocations[1].amount = 111;
    if (kind === 'source') { Object.assign(m.lots[0], { sourceIdentity: 'same', sourcePeriod: m.month }); m.lots.push({ ...m.lots[0], id: 'other' }); }
    expect(() => run(x)).toThrow();
  });
  it('rejects missing tax state, pensions, unknown fields and mismatched months', () => {
    const x = fixture(); delete (x as Partial<typeof x>).taxableState; expect(() => run(x)).toThrow();
    const y = fixture(); y.funding.months[0].lots[0].origin = 'external-pension-net'; expect(() => run(y)).toThrow();
    const z = fixture(); z.stress[0].month = '2026-02'; expect(() => run(z)).toThrow();
    const extra = { ...fixture(), tax: 0 }; expect(() => run(extra)).toThrow();
  });
  it.each(['baseline','stress'] as const)('fails the whole comparison if %s requires a sale', side => {
    const x = fixture(); x.openingCash = 0; x[side][0].inflationBasisPoints = 10000;
    expect(() => run(x)).toThrow();
  });
  it('requires primitive JSON and returns deeply frozen independent snapshots', () => {
    const x = fixture(), text = JSON.stringify(x), r = compareHypotheticalMonthlyStress(text);
    x.funding.months[0].lots[0].amount = 0;
    expect(r.funding.months[0].lots[0].amount).toBe(160);
    for (const value of [r, r.funding, r.funding.months, r.funding.months[0], r.funding.months[0].lots[0], r.baseline, r.baseline[0], r.baseline[0].priceIndex]) expect(Object.isFrozen(value)).toBe(true);
    expect(() => compareHypotheticalMonthlyStress(x as never)).toThrow();
    expect(() => compareHypotheticalMonthlyStress('{')).toThrow();
  });
  it('rejects a missing calendar month rather than treating it as consecutive', () => {
    const x = fixture(); x.funding.months[1].month = '2026-03'; x.baseline[1].month = '2026-03'; x.stress[1].month = '2026-03';
    expect(() => run(x)).toThrow();
  });
});
