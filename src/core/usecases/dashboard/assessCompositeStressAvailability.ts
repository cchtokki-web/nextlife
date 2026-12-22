import type { SimulationParams } from '@/core/entities/types';
import { snapshotCompositeStressInput } from './snapshotCompositeStressInput';

export interface CompositeStressAvailabilityReason {
  code: string;
  path: string;
  message: string;
}

/**
 * Static input screening only. Even a compatible input must pass the calculation's
 * runtime ledger checks, and no real-plan result has been verified for release.
 * This function neither normalizes the input nor runs a simulation.
 */
export function assessCompositeStressAvailability(plan: SimulationParams) {
  const reasons: CompositeStressAvailabilityReason[] = [{
    code: 'REAL_MODE_UNVERIFIED', path: '',
    message: 'Real-plan composite stress is not verified; do not present a calculation.',
  }];
  const add = (code: string, path: string, message: string) => reasons.push({ code, path, message });
  try {
    plan = snapshotCompositeStressInput(plan);
  } catch {
    add('UNSAFE_INPUT', '', 'Input contains unsafe properties or cannot be inspected safely.');
    return { available: false as const, inputCompatible: false, reasons };
  }
  const plain = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
  const checkKeys = (value: unknown, allowed: readonly string[], path: string) => {
    if (!plain(value)) {
      add('INVALID_OBJECT', path, 'Expected a plain object with no inherited fields.');
      return false;
    }
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string' || !allowed.includes(key)) {
        const fieldPath = `${path}${path ? '.' : ''}${String(key)}`;
        if (fieldPath === 'healthcare') add('HEALTHCARE_UNSUPPORTED', fieldPath, 'Healthcare assumptions have not been verified for composite stress.');
        else if (/tax/i.test(String(key))) add('TAX_UNVERIFIED', fieldPath, 'Tax metadata and settings have not been verified for composite stress.');
        else add('UNSUPPORTED_FIELD', fieldPath, 'This field is not supported by the isolated calculation.');
      }
    }
    return true;
  };
  if (!checkKeys(plan, ['userProfile', 'assets', 'nationalPension', 'privatePensions', 'isaAccounts', 'otherIncomes', 'inflationRate', 'inflationMode', 'baseExchangeRate', 'exchangeScenario', 'displayCurrency'], '')) {
    return { available: false as const, inputCompatible: false, reasons };
  }
  for (const [path, value] of [['assets', plan.assets], ['privatePensions', plan.privatePensions], ['isaAccounts', plan.isaAccounts], ['otherIncomes', plan.otherIncomes]] as const) {
    if (!Array.isArray(value)) continue;
    if (Object.getPrototypeOf(value) !== Array.prototype || Reflect.ownKeys(value).some(key =>
      key !== 'length' && (typeof key !== 'string' || !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length))) {
      add('UNSUPPORTED_FIELD', path, 'Unexpected array properties or prototype are not supported.');
    }
  }
  const profile = plan.userProfile;
  if (checkKeys(profile, ['currentAge', 'retirementAge', 'expectancy', 'targetMonthlySpending'], 'userProfile')) {
    const { currentAge, retirementAge, expectancy, targetMonthlySpending } = profile;
    if (![currentAge, retirementAge, expectancy].every(Number.isSafeInteger) || currentAge < 0 || retirementAge < currentAge || retirementAge + 2 > expectancy || expectancy > 120) {
      add('HORIZON_UNSUPPORTED', 'userProfile', 'Use valid whole ages with the three-year stress window within the horizon.');
    }
    if (targetMonthlySpending !== 0) add('TAX_UNVERIFIED', 'userProfile.targetMonthlySpending', 'Spending can trigger sales whose tax treatment has not been verified.');
  }
  if (!Number.isFinite(plan.inflationRate) || plan.inflationRate <= -100 || plan.inflationMode !== 'nominal') {
    add('INFLATION_UNSUPPORTED', 'inflationMode', 'Only a finite nominal inflation rate above -100% is screened.');
  }
  if (!Number.isFinite(plan.baseExchangeRate) || plan.baseExchangeRate <= 0 || plan.exchangeScenario !== 'base' || plan.displayCurrency !== 'KRW') {
    add('CURRENCY_UNSUPPORTED', 'displayCurrency', 'Only KRW output with a positive base exchange rate and base scenario is screened.');
  }
  if (checkKeys(plan.nationalPension, ['expectedMonthlyAmount'], 'nationalPension') && plan.nationalPension.expectedMonthlyAmount !== 0) {
    add('NATIONAL_PENSION_UNSUPPORTED', 'nationalPension', 'National pension income is not supported.');
  }
  if (!Array.isArray(plan.privatePensions) || plan.privatePensions.length !== 0) add('PRIVATE_PENSION_UNSUPPORTED', 'privatePensions', 'Private pension accounts are not supported.');
  if (plan.isaAccounts !== undefined && (!Array.isArray(plan.isaAccounts) || plan.isaAccounts.length !== 0)) add('ISA_UNSUPPORTED', 'isaAccounts', 'ISA accounts are not supported.');
  if (!Array.isArray(plan.otherIncomes) || plan.otherIncomes.length !== 0) add('INCOME_UNSUPPORTED', 'otherIncomes', 'Other income is not supported.');
  if (!Array.isArray(plan.assets) || plan.assets.length !== 1 || !Object.hasOwn(plan.assets, 0)) {
    add('ASSETS_UNSUPPORTED', 'assets', 'Exactly one supported asset is required.');
  }
  if (Array.isArray(plan.assets)) for (let index = 0; index < plan.assets.length; index++) {
    if (!Object.hasOwn(plan.assets, index)) continue;
    const asset = plan.assets[index];
    const path = `assets[${index}]`;
    if (!checkKeys(asset, ['id', 'type', 'ticker', 'name', 'quantity', 'averagePrice', 'totalReturn', 'dividendYield', 'monthlyContribution', 'reinvestDividend', 'currency', 'assetMarket'], path)) continue;
    if (asset.currency !== 'KRW' || asset.assetMarket !== 'KR_ETF' || (asset.type !== 'stock' && asset.type !== 'etf') ||
      !Number.isFinite(asset.quantity) || asset.quantity < 0 || !Number.isSafeInteger(asset.averagePrice) || asset.averagePrice < 0 ||
      !Number.isSafeInteger(asset.quantity * asset.averagePrice) || !Number.isFinite(asset.totalReturn) || asset.totalReturn < -100 ||
      asset.dividendYield !== 0 || asset.monthlyContribution !== 0) {
      add('ASSETS_UNSUPPORTED', path, 'Only a KRW KR_ETF stock or ETF with valid whole-won valuation and no dividends or contributions is screened.');
    }
    if (typeof asset.reinvestDividend !== 'boolean') add('ASSETS_UNSUPPORTED', `${path}.reinvestDividend`, 'Reinvestment must be a boolean.');
  }
  return { available: false as const, inputCompatible: reasons.length === 1, reasons };
}
