import { describe, expect, it } from 'vitest';
import { initialParams } from '@/infrastructure/storage/defaultParams';
import { assessPlanInventory } from '@/core/usecases/planInventoryEligibility';

describe('real plan transaction inventory eligibility v1', () => {
  it('inventories documented amounts as unverified source assumptions without authorizing calculations', () => {
    const plan = structuredClone(initialParams);
    plan.assets[0].quantity = 12;
    plan.assets[0].averagePrice = 34;
    delete (plan.assets[0] as Partial<typeof plan.assets[0]>).acquisitionCostBasis;
    const result = assessPlanInventory(plan, 'plan-inventory-v1');
    expect(result.status).toBe('blocked');
    expect(result.assumptions).toEqual(expect.arrayContaining([
      { path: 'assets[0].quantity', kind: 'asset_quantity', value: 12, provenance: 'caller_supplied_unverified' },
      { path: 'assets[0].averagePrice', kind: 'asset_current_unit_price', value: 34, provenance: 'caller_supplied_unverified' },
      { path: 'assets[0].currency', kind: 'asset_currency', value: plan.assets[0].currency, provenance: 'caller_supplied_unverified' },
    ]));
    expect(result.assumptions.some(a => a.path === 'assets[0].acquisitionCostBasis')).toBe(false);
    expect(result.blockers).toEqual(expect.arrayContaining([
      { code: 'monthly_data_unavailable', path: 'plan' },
      { code: 'pension_timing_unknown', path: 'nationalPension' },
    ]));
    expect(Object.isFrozen(result.assumptions)).toBe(true);
    expect(result.assumptions.every(Object.isFrozen)).toBe(true);
  });
  it('blocks the actual default plan rather than inventing missing facts', () => {
    const before = structuredClone(initialParams);
    const result = assessPlanInventory(initialParams, 'plan-inventory-v1');
    expect(result.status).toBe('blocked');
    if (result.status !== 'blocked') throw new Error('expected blockers');
    expect(result.blockers).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'contribution_funding_unknown', path: 'assets[0].monthlyContribution' }),
      expect.objectContaining({ code: 'tax_classification_unknown', path: 'assets[0]' }),
      expect.objectContaining({ code: 'cost_basis_missing', path: 'assets[0].acquisitionCostBasis' }),
      expect.objectContaining({ code: 'income_period_unknown', path: 'nationalPension.expectedMonthlyAmount' }),
    ]));
    expect(initialParams).toEqual(before);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.blockers)).toBe(true);
    expect(result.blockers.every(Object.isFrozen)).toBe(true);
  });

  it('does not classify a private pension draw or ambiguous other income as external income', () => {
    const plan = structuredClone(initialParams);
    plan.otherIncomes = [{ id: 'p', label: 'private pension', monthlyAmount: 100, currency: 'KRW' }];
    const result = assessPlanInventory(plan, 'plan-inventory-v1');
    expect(result.blockers).toEqual(expect.arrayContaining([
      { code: 'income_classification_unknown', path: 'otherIncomes[0]' },
      { code: 'income_period_unknown', path: 'otherIncomes[0].monthlyAmount' },
      { code: 'transaction_semantics_unavailable', path: 'privatePensions[0]' },
    ]));
    expect(result).not.toHaveProperty('facts');
  });

  it('identifies funding ambiguity for period-based contributions even if monthly amount is zero', () => {
    const plan = structuredClone(initialParams);
    plan.assets[0].monthlyContribution = 0;
    plan.assets[0].contributionPeriod = 'weekly';
    plan.assets[0].contributionAmount = 50;
    expect(assessPlanInventory(plan, 'plan-inventory-v1').blockers).toContainEqual({ code: 'contribution_funding_unknown', path: 'assets[0].contributionAmount' });
  });

  it('rejects missing fields and foreign currency without imputing zeros', () => {
    const plan = structuredClone(initialParams);
    delete (plan.assets[0] as Partial<typeof plan.assets[0]>).quantity;
    plan.privatePensions[0].currency = 'USD';
    expect(assessPlanInventory(plan, 'plan-inventory-v1').blockers).toEqual(expect.arrayContaining([
      { code: 'missing_field', path: 'assets[0].quantity' },
      { code: 'unsupported_currency', path: 'privatePensions[0].currency' },
    ]));
  });

  it('omits unsupported-currency monetary assumptions while preserving diagnostic blockers', () => {
    const plan = structuredClone(initialParams);
    plan.assets[0].currency = 'USD';
    plan.assets[0].quantity = 12;
    plan.assets[0].averagePrice = 34;
    plan.assets[0].monthlyContribution = 50;
    plan.privatePensions[0].currency = 'USD';
    const result = assessPlanInventory(plan, 'plan-inventory-v1');
    expect(result.blockers).toEqual(expect.arrayContaining([
      { code: 'unsupported_currency', path: 'assets[0].currency' },
      { code: 'unsupported_currency', path: 'privatePensions[0].currency' },
      { code: 'contribution_funding_unknown', path: 'assets[0].monthlyContribution' },
    ]));
    expect(result.assumptions).toContainEqual({ path: 'assets[0].quantity', kind: 'asset_quantity', value: 12, provenance: 'caller_supplied_unverified' });
    expect(result.assumptions.filter(a => ['assets[0].currency', 'assets[0].averagePrice', 'assets[0].monthlyContribution', 'privatePensions[0].currency', 'privatePensions[0].balance', 'privatePensions[0].monthlyContribution'].includes(a.path))).toEqual([]);
  });

  it('omits monetary assumptions for missing or invalid currencies', () => {
    const plan = structuredClone(initialParams);
    delete (plan.assets[0] as Partial<typeof plan.assets[0]>).currency;
    plan.otherIncomes = [{ id: 'x', label: 'income', monthlyAmount: 100, currency: 'KRW' }];
    (plan.otherIncomes[0] as { currency: string }).currency = 'EUR';
    const result = assessPlanInventory(plan, 'plan-inventory-v1');
    expect(result.blockers).toEqual(expect.arrayContaining([
      { code: 'missing_field', path: 'assets[0].currency' },
      { code: 'invalid_field', path: 'otherIncomes[0].currency' },
      { code: 'income_classification_unknown', path: 'otherIncomes[0]' },
    ]));
    expect(result.assumptions.some(a => ['assets[0].averagePrice', 'otherIncomes[0].monthlyAmount'].includes(a.path))).toBe(false);
  });

  it('rejects a conflicting national pension currency without assuming its amount', () => {
    const plan = structuredClone(initialParams);
    Object.assign(plan.nationalPension, { currency: 'USD' });
    const result = assessPlanInventory(plan, 'plan-inventory-v1');
    expect(result.blockers).toContainEqual({ code: 'unsupported_currency', path: 'nationalPension.currency' });
    expect(result.assumptions.some(a => a.path === 'nationalPension.expectedMonthlyAmount')).toBe(false);
    expect(result.blockers).toContainEqual({ code: 'income_period_unknown', path: 'nationalPension.expectedMonthlyAmount' });
  });

  it('preserves implicit KRW for missing or undefined currency and accepts explicit KRW', () => {
    const baseline = structuredClone(initialParams);
    const expected = assessPlanInventory(baseline, 'plan-inventory-v1');
    for (const currency of [undefined, 'KRW']) {
      const plan = structuredClone(initialParams);
      Object.assign(plan.nationalPension, { currency });
      expect(assessPlanInventory(plan, 'plan-inventory-v1')).toEqual(expected);
    }
    expect(expected.assumptions.some(a => a.path === 'nationalPension.expectedMonthlyAmount')).toBe(true);
  });

  it.each([null, 'EUR', 42])('rejects invalid national pension currency %s', currency => {
    const plan = structuredClone(initialParams);
    Object.assign(plan.nationalPension, { currency });
    const result = assessPlanInventory(plan, 'plan-inventory-v1');
    expect(result.blockers).toContainEqual({ code: 'invalid_field', path: 'nationalPension.currency' });
    expect(result.assumptions.some(a => a.path === 'nationalPension.expectedMonthlyAmount')).toBe(false);
  });

  it('rejects a pension currency accessor without executing it', () => {
    const plan = structuredClone(initialParams);
    let calls = 0;
    Object.defineProperty(plan.nationalPension, 'currency', { get() { calls++; return 'KRW'; } });
    const result = assessPlanInventory(plan, 'plan-inventory-v1');
    expect(calls).toBe(0);
    expect(result.blockers).toContainEqual({ code: 'invalid_field', path: 'nationalPension.currency' });
    expect(result.assumptions.some(a => a.path === 'nationalPension.expectedMonthlyAmount')).toBe(false);
  });

  it('discards all assumptions if the pension currency proxy trap throws', () => {
    const plan = structuredClone(initialParams);
    let calls = 0;
    plan.nationalPension = new Proxy(plan.nationalPension, {
      getOwnPropertyDescriptor(target, key) {
        if (key === 'currency') { calls++; throw Error('trap'); }
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    const result = assessPlanInventory(plan, 'plan-inventory-v1');
    expect(calls).toBe(1);
    expect(result.assumptions).toEqual([]);
    expect(result.blockers).toContainEqual({ code: 'invalid_input', path: 'plan' });
  });

  it('discards partial assumptions when a proxy reflection trap throws', () => {
    const plan = structuredClone(initialParams);
    let calls = 0;
    plan.privatePensions[0] = new Proxy(plan.privatePensions[0], {
      getOwnPropertyDescriptor() { calls++; throw new Error('trap'); },
    });
    const result = assessPlanInventory(plan, 'plan-inventory-v1');
    expect(calls).toBeGreaterThan(0);
    expect(result.assumptions).toEqual([]);
    expect(result.blockers).toContainEqual({ code: 'invalid_input', path: 'plan' });
    expect(Object.isFrozen(result.assumptions)).toBe(true);
    expect(result.blockers.every(Object.isFrozen)).toBe(true);
  });

  it('does not execute field or array element getters and rejects sparse arrays', () => {
    const plan = structuredClone(initialParams);
    let calls = 0;
    Object.defineProperty(plan.assets[0], 'quantity', { get() { calls++; throw Error('getter'); } });
    Object.defineProperty(plan.assets, '1', { get() { calls++; throw Error('getter'); } });
    plan.privatePensions.length = 3;
    const result = assessPlanInventory(plan, 'plan-inventory-v1');
    expect(calls).toBe(0);
    expect(result.blockers).toEqual(expect.arrayContaining([
      { code: 'invalid_field', path: 'assets[0].quantity' },
      { code: 'invalid_field', path: 'assets[1]' },
      { code: 'missing_field', path: 'privatePensions[2]' },
    ]));
  });

  it('ignores custom iterators, fails closed for proxies and rejects unknown versions', () => {
    const plan = structuredClone(initialParams);
    plan.assets[Symbol.iterator] = () => { throw Error('iterator'); };
    expect(assessPlanInventory(plan, 'plan-inventory-v1').status).toBe('blocked');
    const proxy = Proxy.revocable(plan, {}); proxy.revoke();
    expect(assessPlanInventory(proxy.proxy, 'plan-inventory-v1').blockers).toContainEqual({ code: 'invalid_input', path: 'plan' });
    expect(assessPlanInventory(plan, 'v2').blockers).toEqual([{ code: 'unsupported_version', path: 'version' }]);
  });
});
