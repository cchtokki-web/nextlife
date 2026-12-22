import { LegacySimulationEngine } from '../simulation/LegacySimulationEngine';
import { DEFAULT_PLAN_HORIZON_AGE } from './planHorizon';
import { hasSpendingShortfall } from './spending/spendingShortfall';

export const QUICK_DIAGNOSIS_ASSUMPTIONS = {
  horizonAge: DEFAULT_PLAN_HORIZON_AGE,
  totalReturn: 0,
  dividendYield: 0,
  inflationRate: 0,
} as const;

export interface QuickDiagnosisInput {
  currentAge: number;
  retirementAge: number;
  assetsWon: number;
  monthlySavingsWon: number;
  monthlySpendingWon: number;
}

export function calculateQuickDiagnosis(input: QuickDiagnosisInput) {
  const { currentAge, retirementAge, assetsWon, monthlySavingsWon, monthlySpendingWon } = input;
  const { horizonAge, totalReturn, dividendYield, inflationRate } = QUICK_DIAGNOSIS_ASSUMPTIONS;
  // 한 개의 가상 원화 잔액. 실제 상품이나 사용자 계좌를 가져오지 않는다.
  const { yearlyResults, endingAssets } = new LegacySimulationEngine().runSingle({
    userProfile: { currentAge, retirementAge, expectancy: horizonAge, targetMonthlySpending: monthlySpendingWon },
    assets: [{
      id: 'quick-diagnosis-balance', type: 'stock', ticker: 'SIM', name: '가상 금융자산',
      quantity: 1, averagePrice: assetsWon, monthlyContribution: monthlySavingsWon,
      totalReturn, dividendYield, reinvestDividend: false, currency: 'KRW', assetMarket: 'OTHER',
    }],
    nationalPension: { expectedMonthlyAmount: 0 },
    privatePensions: [], isaAccounts: [], otherIncomes: [],
    inflationRate, inflationMode: 'nominal',
    // 환전 없음: 모든 입력과 출력은 원화다.
    baseExchangeRate: 1, exchangeScenario: 'base', displayCurrency: 'KRW',
    spendingStrategy: 'target',
  });

  const retirement = yearlyResults.find((year) => year.age === retirementAge);
  if (!retirement) throw new Error('은퇴 시작 연도를 계산하지 못했습니다.');

  return {
    retirementAssetsWon: retirement.openingAssets,
    monthlySpendingWon,
    firstShortfallAge: yearlyResults.find(hasSpendingShortfall)?.age,
    endingAssetsWon: endingAssets,
  };
}