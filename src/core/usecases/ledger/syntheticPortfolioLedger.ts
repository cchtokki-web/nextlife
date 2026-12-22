/** Isolated nominal whole-won arithmetic, not a model of any real security or tax. */
export type SyntheticPortfolioInput = {
  version: 'synthetic-portfolio-v1'; currency: 'KRW';
  openingInvestment: number; openingBasis: number; openingCash: number; monthlySpending: number;
  monthlyReturnBasisPoints: number[];
};

const fail = (): never => { throw new Error('Unsupported or inconsistent synthetic portfolio ledger'); };
const safe = (n: bigint): number => {
  if (n < BigInt(0) || n > BigInt(Number.MAX_SAFE_INTEGER)) return fail();
  return Number(n);
};
// All operands nonnegative: exact rational rounded to nearest whole won, ties upward.
const round = (n: bigint, d: bigint): number => safe((BigInt(2) * n + d) / (BigInt(2) * d));

/**
 * Apply each supplied return to opening investment, round valuation half-up, then spend cash
 * first and sell only what is needed. Allocate basis proportionally to the sale at the
 * rounded pre-sale valuation, rounded half-up; a full sale removes all remaining basis.
 * A zero valuation writes off remaining basis (including a rounded-to-zero valuation).
 * No income, taxes, fees, inflation, borrowing, or actual investment assumptions are modeled.
 */
export function runSyntheticPortfolio(input: SyntheticPortfolioInput) {
  const keys = ['version', 'currency', 'openingInvestment', 'openingBasis', 'openingCash', 'monthlySpending', 'monthlyReturnBasisPoints'];
  if (!input || typeof input !== 'object' || Object.getPrototypeOf(input) !== Object.prototype ||
      Reflect.ownKeys(input).length !== keys.length || Reflect.ownKeys(input).some(k => typeof k !== 'string' || !keys.includes(k)) ||
      keys.some(k => !('value' in (Object.getOwnPropertyDescriptor(input, k) ?? {}))) ||
      input.version !== 'synthetic-portfolio-v1' || input.currency !== 'KRW' ||
      ![input.openingInvestment, input.openingBasis, input.openingCash, input.monthlySpending].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 1e12) ||
      !Array.isArray(input.monthlyReturnBasisPoints)) fail();
  const rates = input.monthlyReturnBasisPoints;
  const length = Object.getOwnPropertyDescriptor(rates, 'length')?.value;
  if (!Number.isSafeInteger(length) || length < 1 || length > 1200 || Reflect.ownKeys(rates).length !== length + 1) fail();
  const snapshot: number[] = [];
  for (let i = 0; i < length; i++) {
    const d = Object.getOwnPropertyDescriptor(rates, String(i));
    if (!d || !('value' in d) || !Number.isSafeInteger(d.value) || d.value < -10000 || d.value > 100000) return fail();
    snapshot.push(d.value);
  }
  const policy = { ...input, monthlyReturnBasisPoints: snapshot };
  let investment = policy.openingInvestment, basis = policy.openingBasis, cash = policy.openingCash;
  const months = policy.monthlyReturnBasisPoints.map((rate, i) => {
    const openingInvestment = investment, openingBasis = basis, openingCash = cash;
    const valuedInvestment = round(BigInt(investment) * BigInt(10000 + rate), BigInt(10000));
    const cashSpent = Math.min(cash, policy.monthlySpending);
    cash -= cashSpent;
    const sale = Math.min(valuedInvestment, policy.monthlySpending - cashSpent);
    const basisRemoved = valuedInvestment === 0 ? 0 : round(BigInt(basis) * BigInt(sale), BigInt(valuedInvestment));
    const basisWrittenOff = valuedInvestment === 0 ? basis : 0;
    basis -= basisRemoved + basisWrittenOff;
    investment = valuedInvestment - sale;
    return { month: i + 1, returnBasisPoints: rate, openingInvestment, openingBasis, openingCash,
      valuedInvestment, cashSpent, sale, basisRemoved, basisWrittenOff,
      paid: cashSpent + sale, shortfall: policy.monthlySpending - cashSpent - sale,
      closingInvestment: investment, closingBasis: basis, closingCash: cash };
  });
  return { version: 'synthetic-portfolio-v1' as const, currency: 'KRW' as const, policy, months };
}
