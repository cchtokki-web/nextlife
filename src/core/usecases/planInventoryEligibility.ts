import type { SimulationParams } from '../entities/types';

/** Diagnostic inventory only. No result from v1 authorizes a ledger or a projection. */
export type InventoryBlockerCode =
  | 'unsupported_version' | 'invalid_input' | 'missing_field' | 'invalid_field'
  | 'unsupported_currency' | 'contribution_funding_unknown' | 'income_period_unknown'
  | 'income_classification_unknown' | 'tax_classification_unknown' | 'cost_basis_missing'
  | 'transaction_semantics_unavailable';
export type InventoryBlocker = Readonly<{ code: InventoryBlockerCode; path: string }>;
export type InventoryEligibility = Readonly<{
  version: 'plan-inventory-v1';
  status: 'blocked';
  blockers: readonly InventoryBlocker[];
}>;

/**
 * SimulationParams does not contain enough declarations to reconcile a transaction
 * inventory. This version deliberately has no success branch. It examines only own
 * data properties, never invokes accessors or an input iterator, and emits no amounts.
 * Blocker paths refer to source fields, not verified classifications or transactions.
 */
export function assessPlanInventory(params: SimulationParams, version: string): InventoryEligibility {
  const blockers: InventoryBlocker[] = [];
  const add = (code: InventoryBlockerCode, path: string) => { blockers.push(Object.freeze({ code, path })); };
  const result = (): InventoryEligibility => Object.freeze({ version: 'plan-inventory-v1', status: 'blocked', blockers: Object.freeze(blockers) });
  if (version !== 'plan-inventory-v1') {
    add('unsupported_version', 'version');
    return result();
  }
  try {
    const read = (object: unknown, key: string, path: string, optional = false): unknown => {
      if (object === null || typeof object !== 'object') { add('invalid_input', path); return undefined; }
      const descriptor = Object.getOwnPropertyDescriptor(object, key);
      if (!descriptor) { if (!optional) add('missing_field', path); return undefined; }
      if (!('value' in descriptor)) { add('invalid_field', path); return undefined; }
      if (descriptor.value === undefined && !optional) add('missing_field', path);
      return descriptor.value;
    };
    const amount = (object: unknown, key: string, path: string, optional = false): number | undefined => {
      const value = read(object, key, path, optional);
      if (value === undefined) return undefined;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) { add('invalid_field', path); return undefined; }
      return value;
    };
    const currency = (object: unknown, path: string) => {
      const value = read(object, 'currency', `${path}.currency`);
      if (value !== undefined && value !== 'KRW') add(value === 'USD' ? 'unsupported_currency' : 'invalid_field', `${path}.currency`);
    };
    const list = (key: string, visit: (item: unknown, path: string) => void, optional = false) => {
      const value = read(params, key, key, optional);
      if (value === undefined) return;
      if (!Array.isArray(value)) { add('invalid_field', key); return; }
      const length = Object.getOwnPropertyDescriptor(value, 'length')?.value;
      if (!Number.isSafeInteger(length) || length > 1000) { add('invalid_field', key); return; }
      for (let i = 0; i < length; i++) {
        const path = `${key}[${i}]`;
        const item = read(value, String(i), path);
        if (item !== undefined) visit(item, path);
      }
    };
    const contribution = (item: unknown, path: string) => {
      const value = amount(item, 'monthlyContribution', `${path}.monthlyContribution`);
      if (value !== undefined && value > 0) add('contribution_funding_unknown', `${path}.monthlyContribution`);
    };
    list('assets', (item, path) => {
      currency(item, path);
      amount(item, 'quantity', `${path}.quantity`);
      amount(item, 'averagePrice', `${path}.averagePrice`);
      contribution(item, path);
      const alternate = amount(item, 'contributionAmount', `${path}.contributionAmount`, true);
      const period = read(item, 'contributionPeriod', `${path}.contributionPeriod`, true);
      if (period !== undefined && period !== 'daily' && period !== 'weekly' && period !== 'monthly') add('invalid_field', `${path}.contributionPeriod`);
      if (alternate !== undefined && alternate > 0) {
        add('contribution_funding_unknown', `${path}.contributionAmount`);
        if (period === undefined) add('missing_field', `${path}.contributionPeriod`);
      }
      const basis = amount(item, 'acquisitionCostBasis', `${path}.acquisitionCostBasis`, true);
      if (basis === undefined) add('cost_basis_missing', `${path}.acquisitionCostBasis`);
      // Market/ticker/currency do not establish fund-level tax treatment.
      add('tax_classification_unknown', path);
    });
    list('privatePensions', (item, path) => {
      currency(item, path);
      amount(item, 'balance', `${path}.balance`);
      contribution(item, path);
      // A private pension draw is an internal asset transfer, not external income.
      add('transaction_semantics_unavailable', path);
    });
    list('isaAccounts', (item, path) => {
      currency(item, path);
      amount(item, 'balance', `${path}.balance`);
      contribution(item, path);
      add('transaction_semantics_unavailable', path);
    }, true);
    list('otherIncomes', (item, path) => {
      currency(item, path);
      const value = amount(item, 'monthlyAmount', `${path}.monthlyAmount`);
      if (value !== undefined && value > 0) {
        add('income_classification_unknown', path);
        add('income_period_unknown', `${path}.monthlyAmount`);
      }
    });
    const pension = read(params, 'nationalPension', 'nationalPension');
    if (pension !== undefined) {
      const value = amount(pension, 'expectedMonthlyAmount', 'nationalPension.expectedMonthlyAmount');
      if (value !== undefined && value > 0) add('income_period_unknown', 'nationalPension.expectedMonthlyAmount');
    }
    // There is no explicit calendar/tax alignment, source-of-funds model, or
    // reviewed tax and settlement contract in SimulationParams. Even an empty
    // plan cannot establish a complete inventory from this input type alone.
    add('transaction_semantics_unavailable', 'plan');
  } catch {
    // Revoked/malicious proxies and failing reflection never become success.
    add('invalid_input', 'plan');
  }
  return result();
}
