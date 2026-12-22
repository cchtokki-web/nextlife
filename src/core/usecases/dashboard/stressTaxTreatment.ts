/** Isolated metadata only. Categories describe events, not their tax treatment. */
export interface StressTaxProvenance {
  source: string;
  asOf: string;
  assessedBy: string;
}

export interface StressTaxTreatmentV1 {
  version: 1;
  assetId: string;
  income: { category: 'distribution' | 'interest' | 'none'; provenance: StressTaxProvenance };
  disposal: { category: 'sale' | 'redemption' | 'none'; provenance: StressTaxProvenance };
  wrapper: { category: 'ordinary-account' | 'isa' | 'pension'; provenance: StressTaxProvenance };
}

/** No legacy defaults. asOf is the caller's YYYY-MM-DD cutoff, not proof of verification. */
export function validateStressTaxTreatment(input: unknown, assetId: string, asOf: string): StressTaxTreatmentV1 {
  const fail = (): never => { throw new Error('Unsupported stress tax classification'); };
  const record = (value: unknown, keys: string[]): Record<string, unknown> => {
    if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return fail();
    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.length !== keys.length || ownKeys.some(key => typeof key !== 'string' || !keys.includes(key))) return fail();
    const snapshot: Record<string, unknown> = {};
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !('value' in descriptor)) return fail();
      snapshot[key] = descriptor.value;
    }
    return snapshot;
  };
  const nonempty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
  const validDate = (value: unknown): value is string => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(`${value}T00:00:00.000Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
  };
  if (!validDate(asOf)) fail();
  const root = record(input, ['version', 'assetId', 'income', 'disposal', 'wrapper']);
  if (root.version !== 1 || !nonempty(assetId) || root.assetId !== assetId) fail();
  const dimension = (value: unknown, categories: string[]) => {
    const item = record(value, ['category', 'provenance']);
    if (typeof item.category !== 'string' || !categories.includes(item.category)) fail();
    const p = record(item.provenance, ['source', 'asOf', 'assessedBy']);
    if (!nonempty(p.source) || !nonempty(p.assessedBy) || !validDate(p.asOf) || p.asOf > asOf) return fail();
    return Object.freeze({ category: item.category, provenance: Object.freeze({ source: p.source, asOf: p.asOf, assessedBy: p.assessedBy }) });
  };
  const income = dimension(root.income, ['distribution', 'interest', 'none']);
  const disposal = dimension(root.disposal, ['sale', 'redemption', 'none']);
  const wrapper = dimension(root.wrapper, ['ordinary-account', 'isa', 'pension']);
  return Object.freeze({ version: 1, assetId, income, disposal, wrapper }) as StressTaxTreatmentV1;
}

/** Metadata validation is not a tax audit and never enables a projection. */
export function requireStressTaxProjectionSupport(input: unknown, assetId: string, asOf: string): never {
  validateStressTaxTreatment(input, assetId, asOf);
  throw new Error('Tax-sensitive stress projection is unsupported');
}
