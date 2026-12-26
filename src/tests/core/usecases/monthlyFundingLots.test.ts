import { describe, expect, it } from 'vitest';
import { validateMonthlyFundingLots } from '@/core/usecases/ledger/monthlyFundingLots';

const sample = () => ({ version: 'monthly-funding-lots-v1', currency: 'KRW', months: [{ month: '2026-01', lots: [{ id: 'lot-1', amount: 100, classification: 'actual', origin: 'external-income' }], allocations: [{ id: 'a', lotId: 'lot-1', amount: 60, purpose: 'cash' }, { id: 'b', lotId: 'lot-1', amount: 40, purpose: 'contribution' }] }] });

describe('monthly funding lot contract', () => {
  it('accepts one lot split 60/40 and freezes an independent snapshot', () => {
    const input = sample();
    const snapshot = validateMonthlyFundingLots(input);
    input.months[0].lots[0].amount = 1;
    expect(snapshot.months[0].lots[0].amount).toBe(100);
    expect(Object.isFrozen(snapshot.months[0].lots[0])).toBe(true);
    expect(Object.isFrozen(snapshot.months)).toBe(true);
  });
  it('rejects allocating the same 100 twice', () => {
    const x = sample(); x.months[0].allocations.forEach(a => { a.amount = 100; });
    expect(() => validateMonthlyFundingLots(x)).toThrow();
  });
  it('accepts allocations to two distinct lots', () => {
    const x = sample(); x.months[0].lots.push({ id: 'lot-2', amount: 100, classification: 'assumed', origin: 'external-pension-net' });
    x.months[0].allocations[0].amount = 100; x.months[0].allocations[1] = { id: 'b', lotId: 'lot-2', amount: 100, purpose: 'contribution' };
    expect(() => validateMonthlyFundingLots(x)).not.toThrow();
  });
  it.each(['lot', 'allocation', 'reference', 'month'])('rejects duplicate or invalid %s identity', kind => {
    const x = sample();
    if (kind === 'lot') x.months[0].lots.push({ ...x.months[0].lots[0] });
    if (kind === 'allocation') x.months[0].allocations[1].id = 'a';
    if (kind === 'reference') x.months[0].allocations[0].lotId = 'missing';
    if (kind === 'month') x.months.push({ ...x.months[0] });
    expect(() => validateMonthlyFundingLots(x)).toThrow();
  });
  it('does not resolve lot references across months', () => {
    const x = sample(); x.months.push({ month: '2026-02', lots: [], allocations: [{ id: 'z', lotId: 'lot-1', amount: 1, purpose: 'cash' }] });
    expect(() => validateMonthlyFundingLots(x)).toThrow();
  });
  it.each(['internal-modeled-pension-transfer', 'other', ''])('rejects unsupported origin %s', origin => {
    const x = sample(); x.months[0].lots[0].origin = origin;
    expect(() => validateMonthlyFundingLots(x)).toThrow();
  });
  it.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity])('rejects unsafe amount %s', value => {
    const x = sample(); x.months[0].allocations[0].amount = value;
    expect(() => validateMonthlyFundingLots(x)).toThrow();
  });
  it('detects repeated declared source identity in the same month, including actual/assumed overlap', () => {
    const x = sample();
    Object.assign(x.months[0].lots[0], { sourceIdentity: 'source', sourcePeriod: '2026-01' });
    x.months[0].lots.push(Object.assign({ id: 'other', amount: 100, classification: 'assumed', origin: 'external-income' }, { sourceIdentity: 'source', sourcePeriod: '2026-01' }));
    expect(() => validateMonthlyFundingLots(x)).toThrow();
  });
  it('rejects unknown fields instead of silently dropping metadata or funding', () => {
    const x = sample(); Object.assign(x.months[0].lots[0], { funding: 'unknown' });
    expect(() => validateMonthlyFundingLots(x)).toThrow();
  });
  it('rejects accessors, sparse arrays, and custom iterators', () => {
    const a = sample(); Object.defineProperty(a.months[0].lots[0], 'amount', { get: () => 100 });
    const b = sample(); delete b.months[0].allocations[0];
    const c = sample(); Object.defineProperty(c.months[0].lots, Symbol.iterator, { value: function* () {} });
    for (const x of [a, b, c]) expect(() => validateMonthlyFundingLots(x)).toThrow();
  });
});
