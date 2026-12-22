import type { SimulationParams } from '../entities/types';

/** Diagnostic inventory only. No result from v1 authorizes a ledger or a projection. */
export type InventoryBlockerCode =
  | 'unsupported_version' | 'invalid_input' | 'missing_field' | 'invalid_field'
  | 'unsupported_currency' | 'contribution_funding_unknown' | 'income_period_unknown'
  | 'income_classification_unknown' | 'tax_classification_unknown' | 'cost_basis_missing'
  | 'transaction_semantics_unavailable' | 'monthly_data_unavailable' | 'pension_timing_unknown';
export type InventoryBlocker = Readonly<{ code: InventoryBlockerCode; path: string }>;
export type InventoryAssumption = Readonly<{
  path: string;
  kind: string;
  value: number | 'KRW';
  provenance: 'caller_supplied_unverified';
}>;
export type InventoryEligibility = Readonly<{
  version: 'plan-inventory-v1';
  status: 'blocked';
  blockers: readonly InventoryBlocker[];
  assumptions: readonly InventoryAssumption[];
}>;

/**
 * SimulationParams does not contain enough declarations to reconcile a transaction
 * inventory. This version deliberately has no success branch. It examines only own
 * data properties without invoking ordinary accessors or an input iterator. Proxy
 * reflection traps can still run arbitrary code; exceptions fail closed, but this
 * is not a sandbox. Assumptions are caller-supplied and unverified, not facts,
 * ledger entries, or tax classifications. Unknown values are never assumed;
 * monetary assumptions require a supported currency.
 */
export function assessPlanInventory(params: SimulationParams, version: string): InventoryEligibility {
  const blockers: InventoryBlocker[] = [];
  const assumptions: InventoryAssumption[] = [];
  const add = (code: InventoryBlockerCode, path: string) => { blockers.push(Object.freeze({ code, path })); };
  const result = (): InventoryEligibility => Object.freeze({ version: 'plan-inventory-v1', status: 'blocked', blockers: Object.freeze(blockers), assumptions: Object.freeze(assumptions) });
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
    const amount = (object: unknown, key: string, path: string, optional = false, emit = true): number | undefined => {
      const value = read(object, key, path, optional);
      if (value === undefined) return undefined;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) { add('invalid_field', path); return undefined; }
      const kinds: Record<string, string> = {
        'assets.quantity': 'asset_quantity', 'assets.averagePrice': 'asset_current_unit_price',
        'assets.monthlyContribution': 'asset_monthly_contribution', 'assets.contributionAmount': 'asset_period_contribution',
        'assets.acquisitionCostBasis': 'asset_declared_aggregate_cost_basis',
        'privatePensions.balance': 'private_pension_balance', 'privatePensions.monthlyContribution': 'private_pension_monthly_contribution',
        'isaAccounts.balance': 'isa_balance', 'isaAccounts.monthlyContribution': 'isa_monthly_contribution',
        'otherIncomes.monthlyAmount': 'other_monthly_income', 'nationalPension.expectedMonthlyAmount': 'national_pension_expected_monthly_amount',
      };
      const kind = kinds[path.replace(/\[\d+\]/, '')];
      if (kind && emit) assumptions.push(Object.freeze({ path, kind, value, provenance: 'caller_supplied_unverified' }));
      return value;
    };
    const currency = (object: unknown, path: string) => {
      const value = read(object, 'currency', `${path}.currency`);
      const kinds: Record<string, string> = { assets: 'asset_currency', privatePensions: 'private_pension_currency', isaAccounts: 'isa_currency', otherIncomes: 'other_income_currency' };
      const kind = kinds[path.replace(/\[\d+\]/, '')];
      if (kind && value === 'KRW') assumptions.push(Object.freeze({ path: `${path}.currency`, kind, value, provenance: 'caller_supplied_unverified' }));
      if (value !== undefined && value !== 'KRW') add(value === 'USD' ? 'unsupported_currency' : 'invalid_field', `${path}.currency`);
      return value === 'KRW';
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
    const contribution = (item: unknown, path: string, supported: boolean) => {
      const value = amount(item, 'monthlyContribution', `${path}.monthlyContribution`, false, supported);
      if (value !== undefined && value > 0) add('contribution_funding_unknown', `${path}.monthlyContribution`);
    };
    list('assets', (item, path) => {
      const supported = currency(item, path);
      amount(item, 'quantity', `${path}.quantity`);
      amount(item, 'averagePrice', `${path}.averagePrice`, false, supported);
      contribution(item, path, supported);
      const alternate = amount(item, 'contributionAmount', `${path}.contributionAmount`, true, supported);
      const period = read(item, 'contributionPeriod', `${path}.contributionPeriod`, true);
      if (period !== undefined && period !== 'daily' && period !== 'weekly' && period !== 'monthly') add('invalid_field', `${path}.contributionPeriod`);
      if (alternate !== undefined && alternate > 0) {
        add('contribution_funding_unknown', `${path}.contributionAmount`);
        if (period === undefined) add('missing_field', `${path}.contributionPeriod`);
      }
      const basis = amount(item, 'acquisitionCostBasis', `${path}.acquisitionCostBasis`, true, supported);
      if (basis === undefined) add('cost_basis_missing', `${path}.acquisitionCostBasis`);
      // Market/ticker/currency do not establish fund-level tax treatment.
      add('tax_classification_unknown', path);
    });
    list('privatePensions', (item, path) => {
      const supported = currency(item, path);
      amount(item, 'balance', `${path}.balance`, false, supported);
      contribution(item, path, supported);
      // A private pension draw is an internal asset transfer, not external income.
      add('transaction_semantics_unavailable', path);
    });
    list('isaAccounts', (item, path) => {
      const supported = currency(item, path);
      amount(item, 'balance', `${path}.balance`, false, supported);
      contribution(item, path, supported);
      add('transaction_semantics_unavailable', path);
    }, true);
    list('otherIncomes', (item, path) => {
      const supported = currency(item, path);
      const value = amount(item, 'monthlyAmount', `${path}.monthlyAmount`, false, supported);
      if (value !== undefined && value > 0) {
        add('income_classification_unknown', path);
        add('income_period_unknown', `${path}.monthlyAmount`);
      }
    });
    const pension = read(params, 'nationalPension', 'nationalPension');
    if (pension !== undefined) {
      // Currency is implicit KRW in the type, but a malformed runtime object may
      // explicitly contradict it. Inspect only an own data property, as elsewhere.
      let supported = true;
      if (pension !== null && typeof pension === 'object') {
        const descriptor = Object.getOwnPropertyDescriptor(pension, 'currency');
        if (descriptor && !('value' in descriptor)) {
          add('invalid_field', 'nationalPension.currency');
          supported = false;
        } else if (descriptor && descriptor.value !== undefined && descriptor.value !== 'KRW') {
          add(descriptor.value === 'USD' ? 'unsupported_currency' : 'invalid_field', 'nationalPension.currency');
          supported = false;
        }
      }
      const value = amount(pension, 'expectedMonthlyAmount', 'nationalPension.expectedMonthlyAmount', false, supported);
      if (value !== undefined && value > 0) add('income_period_unknown', 'nationalPension.expectedMonthlyAmount');
      add('pension_timing_unknown', 'nationalPension');
    }
    // There is no explicit calendar/tax alignment, source-of-funds model, or
    // reviewed tax and settlement contract in SimulationParams. Even an empty
    // plan cannot establish a complete inventory from this input type alone.
    add('transaction_semantics_unavailable', 'plan');
    add('monthly_data_unavailable', 'plan');
  } catch {
    // Revoked/malicious proxies and failing reflection never become success.
    assumptions.length = 0;
    add('invalid_input', 'plan');
  }
  return result();
}
