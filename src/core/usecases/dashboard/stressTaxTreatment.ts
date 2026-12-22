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

/** No legacy market/currency defaults; callers explicitly supply metadata for each asset. */
export function validateStressTaxTreatment(input: unknown, assetId: string): StressTaxTreatmentV1 {
  const fail = (): never => { throw new Error('Unsupported stress tax classification'); };
  const record = (value: unknown, keys: string[]): Record<string, unknown> => {
    if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype ||
        Reflect.ownKeys(value).length !== keys.length ||
        Reflect.ownKeys(value).some((key) => typeof key !== 'string' || !keys.includes(key)) ||
        keys.some((key) => !Object.prototype.hasOwnProperty.call(value, key) ||
          !('value' in (Object.getOwnPropertyDescriptor(value, key) ?? {})))) return fail();
    return value as Record<string, unknown>;
  };
  const nonempty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
  const root = record(input, ['version', 'assetId', 'income', 'disposal', 'wrapper']);
  if (root.version !== 1 || !nonempty(assetId) || root.assetId !== assetId) fail();
  const dimension = (value: unknown, categories: string[]) => {
    const item = record(value, ['category', 'provenance']);
    if (typeof item.category !== 'string' || !categories.includes(item.category)) fail();
    const p = record(item.provenance, ['source', 'asOf', 'assessedBy']);
    if (!nonempty(p.source) || !nonempty(p.assessedBy) || typeof p.asOf !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}$/.test(p.asOf)) return fail();
    const date = new Date(`${p.asOf}T00:00:00.000Z`);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== p.asOf) fail();
  };
  dimension(root.income, ['distribution', 'interest', 'none']);
  dimension(root.disposal, ['sale', 'redemption', 'none']);
  dimension(root.wrapper, ['ordinary-account', 'isa', 'pension']);
  return input as StressTaxTreatmentV1;
}

/** Metadata validation is not a tax audit and never enables a projection. */
export function requireStressTaxProjectionSupport(input: unknown, assetId: string): never {
  validateStressTaxTreatment(input, assetId);
  throw new Error('Tax-sensitive stress projection is unsupported');
}
