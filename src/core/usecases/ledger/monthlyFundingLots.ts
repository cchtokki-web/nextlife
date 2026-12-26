/** Isolated validation contract; it does not calculate or verify the origin of money. */
export type FundingLot = Readonly<{
  id: string; amount: number; classification: 'actual' | 'assumed';
  origin: 'external-income' | 'external-pension-net';
  sourceIdentity?: string; sourcePeriod?: string;
}>;
export type FundingAllocation = Readonly<{ id: string; lotId: string; amount: number; purpose: 'cash' | 'contribution' }>;
export type MonthlyFundingSnapshot = Readonly<{
  version: 'monthly-funding-lots-v1'; currency: 'KRW';
  months: readonly Readonly<{ month: string; lots: readonly FundingLot[]; allocations: readonly FundingAllocation[] }>[];
}>;

const fail = (): never => { throw new Error('Unsupported or unsafe monthly funding lots'); };
function record(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return fail();
  const keys = Reflect.ownKeys(value);
  if (keys.some(k => typeof k !== 'string' || ![...required, ...optional].includes(k)) || required.some(k => !keys.includes(k))) return fail();
  const result: Record<string, unknown> = Object.create(null);
  for (const key of keys as string[]) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor)) return fail();
    result[key] = descriptor.value;
  }
  return result;
}
function list(value: unknown, min: number, max: number): unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return fail();
  const length = Object.getOwnPropertyDescriptor(value, 'length')?.value;
  if (!Number.isInteger(length) || length < min || length > max || Reflect.ownKeys(value).length !== length + 1) return fail();
  const result: unknown[] = [];
  for (let i = 0; i < length; i++) {
    const d = Object.getOwnPropertyDescriptor(value, String(i));
    if (!d || !('value' in d)) return fail();
    result.push(d.value);
  }
  return result;
}
function id(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.length > 200) return fail();
  return value;
}
function amount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return fail();
  return value;
}

/** Returns an independent frozen snapshot or throws; no financial output is produced. */
export function validateMonthlyFundingLots(input: unknown): MonthlyFundingSnapshot {
  const root = record(input, ['version', 'currency', 'months']);
  if (root.version !== 'monthly-funding-lots-v1' || root.currency !== 'KRW') return fail();
  const seenMonths = new Set<string>();
  const months = list(root.months, 1, 1200).map(raw => {
    const m = record(raw, ['month', 'lots', 'allocations']);
    const month = id(m.month);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || seenMonths.has(month)) return fail();
    seenMonths.add(month);
    const byId = new Map<string, number>();
    const sources = new Set<string>();
    const lots = list(m.lots, 0, 10000).map(rawLot => {
      const lot = record(rawLot, ['id', 'amount', 'classification', 'origin'], ['sourceIdentity', 'sourcePeriod']);
      const lotId = id(lot.id), lotAmount = amount(lot.amount);
      if (byId.has(lotId) || (lot.classification !== 'actual' && lot.classification !== 'assumed') || (lot.origin !== 'external-income' && lot.origin !== 'external-pension-net')) return fail();
      byId.set(lotId, lotAmount);
      const hasIdentity = Object.hasOwn(lot, 'sourceIdentity'), hasPeriod = Object.hasOwn(lot, 'sourcePeriod');
      if (hasIdentity !== hasPeriod) return fail();
      if (hasIdentity) {
        const identity = id(lot.sourceIdentity), period = id(lot.sourcePeriod);
        if (period !== month || sources.has(identity)) return fail();
        sources.add(identity);
        return Object.freeze({ id: lotId, amount: lotAmount, classification: lot.classification, origin: lot.origin, sourceIdentity: identity, sourcePeriod: period });
      }
      return Object.freeze({ id: lotId, amount: lotAmount, classification: lot.classification, origin: lot.origin });
    });
    const allocated = new Map<string, number>();
    const allocationIds = new Set<string>();
    const allocations = list(m.allocations, 0, 10000).map(rawAllocation => {
      const a = record(rawAllocation, ['id', 'lotId', 'amount', 'purpose']);
      const allocationId = id(a.id), lotId = id(a.lotId), allocatedAmount = amount(a.amount);
      const capacity = byId.get(lotId);
      if (allocationIds.has(allocationId) || capacity === undefined || (a.purpose !== 'cash' && a.purpose !== 'contribution')) return fail();
      allocationIds.add(allocationId);
      const previous = allocated.get(lotId) ?? 0;
      if (allocatedAmount > capacity - previous) return fail();
      allocated.set(lotId, previous + allocatedAmount);
      return Object.freeze({ id: allocationId, lotId, amount: allocatedAmount, purpose: a.purpose });
    });
    return Object.freeze({ month, lots: Object.freeze(lots), allocations: Object.freeze(allocations) });
  });
  return Object.freeze({ version: 'monthly-funding-lots-v1', currency: 'KRW', months: Object.freeze(months) });
}
