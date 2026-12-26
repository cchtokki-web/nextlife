import { createPriceIndexSchedule } from '../scenario/priceIndexSchedule';

type Shock = { startYear: number; endYear: number; increaseBasisPoints: number };
type Index = Readonly<{ numerator: string; denominator: string }>;
export type NominalCashPolicy = {
  version: 'nominal-ledger-v2'; currency: 'KRW'; startYear: number; years: number;
  openingCash: number; monthlyContribution: number; monthlySpending: number;
  annualInflationBasisPoints: number;
};
type CashEvent = { category: 'contribution' | 'spending'; from: 'external' | 'cash'; to: 'cash' | 'external'; amount: number };
export type CashMonth = {
  year: number; month: number; openingCash: number; contribution: number; target: number;
  paid: number; shortfall: number; closingCash: number; openingPriceIndex: Index;
  closingPriceIndex: Index; closingRealCash: number; events: CashEvent[];
};
const fail = (): never => { throw new Error('Unsupported or inconsistent nominal cash ledger'); };
const safe = (n: bigint): number => {
  if (n < BigInt(0) || n > BigInt(Number.MAX_SAFE_INTEGER)) return fail();
  return Number(n);
};
const parts = (index: Index): [bigint, bigint] => {
  if (!index || typeof index.numerator !== 'string' || typeof index.denominator !== 'string' ||
      !/^[1-9]\d*$/.test(index.numerator) || !/^[1-9]\d*$/.test(index.denominator)) return fail();
  return [BigInt(index.numerator), BigInt(index.denominator)];
};
const realWon = (amount: number, index: Index): number => {
  const [n, d] = parts(index);
  const value = BigInt(amount) * d;
  return safe((BigInt(2) * value + n) / (BigInt(2) * n));
};

/** Validate whole-won conservation and ordered external postings; no borrowing or transfers.
 * A single month cannot authenticate its indices against a schedule or adjacent months. */
export function validateCashMonth(m: CashMonth): void {
  if (!m || !Number.isSafeInteger(m.year) || m.year < 1 || m.year > 9999 || !Number.isSafeInteger(m.month) || m.month < 1 || m.month > 12 ||
      ![m.openingCash, m.contribution, m.target, m.paid, m.shortfall, m.closingCash, m.closingRealCash].every(n => Number.isSafeInteger(n) && n >= 0) ||
      !Array.isArray(m.events) || m.events.length !== 2) fail();
  const [openingN, openingD] = parts(m.openingPriceIndex);
  const [closingN, closingD] = parts(m.closingPriceIndex);
  if (m.month < 12 && openingN * closingD !== closingN * openingD) fail();
  const [income, spending] = m.events;
  if (!income || !spending || income.category !== 'contribution' || income.from !== 'external' || income.to !== 'cash' ||
      spending.category !== 'spending' || spending.from !== 'cash' || spending.to !== 'external' ||
      !Number.isSafeInteger(income.amount) || income.amount < 0 || !Number.isSafeInteger(spending.amount) || spending.amount < 0 ||
      income.amount !== m.contribution || spending.amount !== m.paid) fail();
  const available = BigInt(m.openingCash) + BigInt(m.contribution);
  safe(available);
  if (BigInt(m.paid) !== (BigInt(m.target) < available ? BigInt(m.target) : available) ||
      BigInt(m.shortfall) !== BigInt(m.target) - BigInt(m.paid) ||
      BigInt(m.closingCash) !== available - BigInt(m.paid) ||
      m.closingRealCash !== realWon(m.closingCash, m.closingPriceIndex)) fail();
}

/** In-memory experiment: KRW postings and reported real amounts are whole won, rounded half-up
 * from exact rational indices. Spending uses the opening index throughout each year;
 * December real balances use the year-end index. Unsafe derived amounts are rejected. */
export function runNominalCash(policy: NominalCashPolicy, shock?: Shock) {
  const keys = ['version', 'currency', 'startYear', 'years', 'openingCash', 'monthlyContribution', 'monthlySpending', 'annualInflationBasisPoints'];
  if (!policy || typeof policy !== 'object' || Object.getPrototypeOf(policy) !== Object.prototype ||
      Reflect.ownKeys(policy).length !== keys.length || Reflect.ownKeys(policy).some(k => typeof k !== 'string' || !keys.includes(k)) ||
      keys.some(k => !('value' in (Object.getOwnPropertyDescriptor(policy, k) ?? {}))) ||
      policy.version !== 'nominal-ledger-v2' || policy.currency !== 'KRW' ||
      !Number.isSafeInteger(policy.startYear) || policy.startYear < 1 || policy.startYear > 10000 - policy.years ||
      ![policy.openingCash, policy.monthlyContribution, policy.monthlySpending].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 1e12)) fail();
  const schedule = createPriceIndexSchedule({ years: policy.years, annualInflationBasisPoints: policy.annualInflationBasisPoints, ...(shock === undefined ? {} : { shock }) });
  const months: CashMonth[] = [];
  const years = [];
  let cash = policy.openingCash;
  for (let y = 0; y < policy.years; y++) {
    const openingCash = cash;
    const openingPriceIndex = Object.freeze(schedule.opening(y));
    const closingPriceIndex = Object.freeze(schedule.yearEnd(y));
    let contribution = 0, paid = 0, shortfall = 0;
    const target = schedule.toNominalOpeningWon(policy.monthlySpending, y);
    for (let month = 1; month <= 12; month++) {
      const opening = cash;
      const available = safe(BigInt(opening) + BigInt(policy.monthlyContribution));
      const actual = Math.min(target, available);
      cash = available - actual;
      const closeIndex = month === 12 ? closingPriceIndex : openingPriceIndex;
      const entry: CashMonth = { year: policy.startYear + y, month, openingCash: opening, contribution: policy.monthlyContribution, target, paid: actual, shortfall: target - actual, closingCash: cash, openingPriceIndex, closingPriceIndex: closeIndex, closingRealCash: realWon(cash, closeIndex), events: [
        { category: 'contribution', from: 'external', to: 'cash', amount: policy.monthlyContribution },
        { category: 'spending', from: 'cash', to: 'external', amount: actual },
      ] };
      validateCashMonth(entry);
      entry.events.forEach(Object.freeze);
      Object.freeze(entry.events);
      Object.freeze(entry);
      months.push(entry);
      contribution = safe(BigInt(contribution) + BigInt(entry.contribution));
      paid = safe(BigInt(paid) + BigInt(entry.paid));
      shortfall = safe(BigInt(shortfall) + BigInt(entry.shortfall));
    }
    if (BigInt(cash) !== BigInt(openingCash) + BigInt(contribution) - BigInt(paid)) fail();
    years.push(Object.freeze({ year: policy.startYear + y, openingCash, contribution, paid, shortfall, closingCash: cash, openingPriceIndex, closingPriceIndex, closingRealCash: realWon(cash, closingPriceIndex) }));
  }
  return Object.freeze({ version: 'nominal-ledger-v2' as const, currency: 'KRW' as const, policy: Object.freeze({ ...policy }), shock: shock ? Object.freeze({ ...shock }) : null, months: Object.freeze(months), years: Object.freeze(years) });
}

/** Compare the same policy; only the inflation shock differs. */
export function compareNominalCash(policy: NominalCashPolicy, shock: Shock) {
  if (!shock) fail();
  return Object.freeze({ baseline: runNominalCash(policy), stress: runNominalCash(policy, shock) });
}