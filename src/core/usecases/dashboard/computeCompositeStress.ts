import type { SimulationParams } from '@/core/entities/types';
import { SimulationEngine } from '../SimulationEngine';
import { priceLevelAtAge, type EconomicStressWindow } from '../scenario/economicStressWindow';
import { snapshotCompositeStressInput } from './snapshotCompositeStressInput';
import { assessCompositeStressAvailability } from './assessCompositeStressAvailability';

/** Isolated calculation, not a forecast or a production-facing recommendation. */
export function computeCompositeStress(plan: SimulationParams, engine: SimulationEngine) {
  const fail = (): never => { throw new Error('Unsupported composite stress input'); };
  try {
    plan = snapshotCompositeStressInput(plan);
    if (!assessCompositeStressAvailability(plan).inputCompatible) fail();
  } catch {
    fail();
  }
  const keys = (value: object, allowed: string[]) => {
    if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype ||
        Reflect.ownKeys(value).some((key) => typeof key !== 'string' || !allowed.includes(key))) fail();
  };
  if (!plan || typeof plan !== 'object' || !plan.userProfile || !Array.isArray(plan.assets)) fail();
  keys(plan, ['userProfile', 'assets', 'nationalPension', 'privatePensions', 'isaAccounts', 'otherIncomes',
    'inflationRate', 'inflationMode', 'baseExchangeRate', 'exchangeScenario', 'displayCurrency']);
  keys(plan.userProfile, ['currentAge', 'retirementAge', 'expectancy', 'targetMonthlySpending']);
  const { currentAge, retirementAge, expectancy, targetMonthlySpending } = plan.userProfile;
  if (![currentAge, retirementAge, expectancy].every(Number.isSafeInteger) || currentAge < 0 ||
      retirementAge < currentAge || retirementAge + 2 > expectancy || expectancy > 120 ||
      targetMonthlySpending !== 0 ||
      !Number.isFinite(plan.inflationRate) || plan.inflationRate <= -100 ||
      plan.inflationMode !== 'nominal' || plan.displayCurrency !== 'KRW' ||
      !Number.isFinite(plan.baseExchangeRate) || plan.baseExchangeRate <= 0 || plan.exchangeScenario !== 'base' ||
      !plan.nationalPension || plan.nationalPension.expectedMonthlyAmount !== 0 ||
      !Array.isArray(plan.privatePensions) || plan.privatePensions.length !== 0 ||
      !Array.isArray(plan.otherIncomes) || plan.otherIncomes.length !== 0 ||
      (plan.isaAccounts !== undefined && (!Array.isArray(plan.isaAccounts) || plan.isaAccounts.length !== 0)) ||
      plan.assets.length !== 1) fail();
  keys(plan.nationalPension, ['expectedMonthlyAmount']);
  const asset = plan.assets[0];
  if (!asset || typeof asset !== 'object') fail();
  keys(asset, ['id', 'type', 'ticker', 'name', 'quantity', 'averagePrice', 'totalReturn', 'dividendYield',
    'monthlyContribution', 'reinvestDividend', 'currency', 'assetMarket']);
  if (asset.currency !== 'KRW' || asset.assetMarket !== 'KR_ETF' ||
      (asset.type !== 'stock' && asset.type !== 'etf') ||
      !Number.isFinite(asset.quantity) || asset.quantity < 0 ||
      !Number.isSafeInteger(asset.averagePrice) || asset.averagePrice < 0 ||
      !Number.isSafeInteger(asset.quantity * asset.averagePrice) ||
      !Number.isFinite(asset.totalReturn) || asset.totalReturn < -100 ||
      asset.dividendYield !== 0 || asset.monthlyContribution !== 0 ||
      typeof asset.reinvestDividend !== 'boolean') fail();

  const window: EconomicStressWindow = {
    startAge: retirementAge, endAge: retirementAge + 2, inflationIncrease: 3, totalReturnCap: -10,
  };
  const project = (stress?: EconomicStressWindow) => {
    const rows = engine.runSingle(plan, undefined, undefined, stress).yearlyResults;
    if (rows.length !== expectancy - currentAge + 1) fail();
    return rows.map((row, index) => {
      if (row.age !== currentAge + index || row.taxes !== 0 || row.healthInsurancePaid !== 0 ||
          row.healthcareSpending !== 0 || row.dividendIncome !== 0 || row.nationalPensionIncome !== 0 ||
          row.privatePensionIncome !== 0 || row.otherIncome !== 0 || row.generalAssetWithdrawal !== 0 ||
          row.ledger?.internalWithdrawals.taxableAccount !== 0 || row.ledger?.externalIncome.contributions !== 0) fail();
      const openingPrice = priceLevelAtAge(plan.inflationRate, currentAge, row.age, stress);
      const closingPrice = priceLevelAtAge(plan.inflationRate, currentAge, row.age + 1, stress);
      const closingRealAssets = row.totalAssets / closingPrice;
      const annualRealShortage = row.unmetSpending / openingPrice;
      if (![openingPrice, closingPrice, closingRealAssets, annualRealShortage].every(Number.isFinite) ||
          openingPrice <= 0 || closingPrice <= 0 || closingRealAssets < 0 || annualRealShortage < 0) fail();
      return { age: row.age, closingRealAssets, annualRealShortage };
    });
  };
  const baselineYears = project();
  const stressYears = project(window);
  const firstShortage = (rows: typeof baselineYears) => {
    const row = rows.find((year) => year.annualRealShortage > 0);
    return row ? { age: row.age, monthlyAmount: row.annualRealShortage / 12 } : null;
  };
  return { window, baselineYears, stressYears, baseline: firstShortage(baselineYears), stress: firstShortage(stressYears) };
}
