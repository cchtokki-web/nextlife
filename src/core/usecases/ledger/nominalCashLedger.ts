import { createPriceIndexSchedule } from '../scenario/priceIndexSchedule';

type Shock = { startYear: number; endYear: number; increaseBasisPoints: number };
export type NominalCashPolicy = {
  version: 'nominal-ledger-v2'; currency: 'KRW'; startYear: number; years: number;
  openingCash: number; monthlyContribution: number; monthlySpending: number;
  annualInflationBasisPoints: number;
};
type CashEvent = { category: 'contribution' | 'spending'; from: 'external' | 'cash'; to: 'cash' | 'external'; amount: number };
export type CashMonth = {
  year: number; month: number; openingCash: number; contribution: number; target: number;
  paid: number; shortfall: number; closingCash: number; openingPriceIndex: number;
  closingPriceIndex: number; closingRealCash: number; events: CashEvent[];
};
const fail = (): never => { throw new Error('Unsupported or inconsistent nominal cash ledger'); };
const near = (a: number, b: number) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= Math.max(1e-7, 1e-12 * Math.max(Math.abs(a), Math.abs(b)));
const indexValue = (index: { numerator: string; denominator: string }) =>
  Number(BigInt(index.numerator) * BigInt('1000000000000000') / BigInt(index.denominator)) / 1e15;

/** Validate account conservation and its ordered external postings; no borrowing or transfers. */
export function validateCashMonth(m: CashMonth): void {
  if (!m || !Number.isSafeInteger(m.year) || !Number.isSafeInteger(m.month) || m.month < 1 || m.month > 12 ||
      ![m.openingCash, m.contribution, m.target, m.paid, m.shortfall, m.closingCash, m.closingRealCash].every(n => Number.isFinite(n) && n >= 0) ||
      !Number.isFinite(m.openingPriceIndex) || m.openingPriceIndex <= 0 || !Number.isFinite(m.closingPriceIndex) || m.closingPriceIndex <= 0 ||
      !Array.isArray(m.events) || m.events.length !== 2) fail();
  const [income, spending] = m.events;
  if (!income || !spending || income.category !== 'contribution' || income.from !== 'external' || income.to !== 'cash' ||
      spending.category !== 'spending' || spending.from !== 'cash' || spending.to !== 'external' ||
      !near(income.amount, m.contribution) || !near(spending.amount, m.paid) ||
      !near(m.paid, Math.min(m.target, m.openingCash + m.contribution)) ||
      !near(m.shortfall, m.target - m.paid) || !near(m.closingCash, m.openingCash + income.amount - spending.amount) ||
      !near(m.closingRealCash, m.closingCash / m.closingPriceIndex)) fail();
}

/** In-memory experiment only: flat nominal external cash contribution, price-indexed spending, no cash return.
 * Amounts are KRW, full floating precision, with no intra-year bill index change. */
export function runNominalCash(policy: NominalCashPolicy, shock?: Shock) {
  const keys = ['version', 'currency', 'startYear', 'years', 'openingCash', 'monthlyContribution', 'monthlySpending', 'annualInflationBasisPoints'];
  if (!policy || typeof policy !== 'object' || Object.getPrototypeOf(policy) !== Object.prototype ||
      Reflect.ownKeys(policy).length !== keys.length || Reflect.ownKeys(policy).some(k => typeof k !== 'string' || !keys.includes(k)) ||
      keys.some(k => !('value' in (Object.getOwnPropertyDescriptor(policy, k) ?? {}))) ||
      policy.version !== 'nominal-ledger-v2' || policy.currency !== 'KRW' ||
      !Number.isSafeInteger(policy.startYear) || policy.startYear < 1 || policy.startYear > 9999 - policy.years ||
      ![policy.openingCash, policy.monthlyContribution, policy.monthlySpending].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 1e12)) fail();
  const schedule = createPriceIndexSchedule({ years: policy.years, annualInflationBasisPoints: policy.annualInflationBasisPoints, ...(shock === undefined ? {} : { shock }) });
  const months: CashMonth[] = [];
  const years = [];
  let cash = policy.openingCash;
  for (let y = 0; y < policy.years; y++) {
    const openingCash = cash;
    const openingPriceIndex = indexValue(schedule.opening(y));
    const closingPriceIndex = indexValue(schedule.yearEnd(y));
    let contribution = 0, paid = 0, shortfall = 0;
    for (let month = 1; month <= 12; month++) {
      const opening = cash;
      const target = policy.monthlySpending * openingPriceIndex;
      const actual = Math.min(target, opening + policy.monthlyContribution);
      cash = opening + policy.monthlyContribution - actual;
      const closeIndex = month === 12 ? closingPriceIndex : openingPriceIndex;
      const entry: CashMonth = { year: policy.startYear + y, month, openingCash: opening, contribution: policy.monthlyContribution, target, paid: actual, shortfall: target - actual, closingCash: cash, openingPriceIndex, closingPriceIndex: closeIndex, closingRealCash: cash / closeIndex, events: [
        { category: 'contribution', from: 'external', to: 'cash', amount: policy.monthlyContribution },
        { category: 'spending', from: 'cash', to: 'external', amount: actual },
      ] };
      validateCashMonth(entry);
      entry.events.forEach(Object.freeze);
      Object.freeze(entry.events);
      Object.freeze(entry);
      months.push(entry);
      contribution += entry.contribution; paid += entry.paid; shortfall += entry.shortfall;
    }
    if (!near(cash, openingCash + contribution - paid)) fail();
    years.push({ year: policy.startYear + y, openingCash, contribution, paid, shortfall, closingCash: cash, openingPriceIndex, closingPriceIndex, closingRealCash: cash / closingPriceIndex });
  }
  return { version: 'nominal-ledger-v2' as const, currency: 'KRW' as const, policy: { ...policy }, shock: shock ? { ...shock } : null, months, years };
}

/** Compare the same policy; only the inflation shock differs. */
export function compareNominalCash(policy: NominalCashPolicy, shock: Shock) {
  if (!shock) fail();
  return { baseline: runNominalCash(policy), stress: runNominalCash(policy, shock) };
}
