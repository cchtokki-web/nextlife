/** An isolated arithmetic experiment, not a security, ETF, tax, fee or pension model. */
type Path = { inflationBasisPoints: number[]; returnBasisPoints: number[] };
export type CompositeStressPolicy = {
  version: 'composite-stress-v1'; currency: 'KRW';
  openingInvestment: number; openingBasis: number; openingCash: number;
  monthlyContribution: number; monthlySpending: number;
  baseline: Path; stress: Path;
};
const fail = (): never => { throw new Error('Unsupported or unsafe composite stress input or result'); };
const object = (value: unknown, keys: string[]): boolean => {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const own = Reflect.ownKeys(value);
  return own.length === keys.length && keys.every(k => {
    const d = Object.getOwnPropertyDescriptor(value, k);
    return !!d && 'value' in d;
  });
};
const rates = (value: unknown, min: number): value is number[] => Array.isArray(value) &&
  value.length >= 1 && value.length <= 1200 && Reflect.ownKeys(value).length === value.length + 1 &&
  Array.from({ length: value.length }, (_, i) => {
    const d = Object.getOwnPropertyDescriptor(value, String(i));
    return !!d && 'value' in d && Number.isSafeInteger(d.value) && d.value >= min && d.value <= 100000;
  }).every(Boolean);
const safe = (n: bigint): number => n < BigInt(0) || n > BigInt(Number.MAX_SAFE_INTEGER) ? fail() : Number(n);
const round = (n: bigint, d: bigint): number => safe((BigInt(2) * n + d) / (BigInt(2) * d));
const gcd = (a: bigint, b: bigint): bigint => { while (b !== BigInt(0)) [a, b] = [b, a % b]; return a; };

/**
 * Both scenarios use the same starting balances and nominal contribution/spending policy.
 * Each supplied monthly inflation rate updates the exact price index before spending;
 * return applies to opening investment before contribution and cash-first spending.
 * Every monetary posting and real conversion is rounded half-up to whole KRW. Basis is
 * allocated proportionally to the rounded sale valuation; zero valuation writes it off.
 * No borrowing, taxes, fees, pension, investment purchases, or persistence are modeled.
 */
export function compareCompositeStress(input: CompositeStressPolicy) {
  const keys = ['version', 'currency', 'openingInvestment', 'openingBasis', 'openingCash', 'monthlyContribution', 'monthlySpending', 'baseline', 'stress'];
  if (!object(input, keys) || input.version !== 'composite-stress-v1' || input.currency !== 'KRW' ||
      ![input.openingInvestment, input.openingBasis, input.openingCash, input.monthlyContribution, input.monthlySpending].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 1e12)) fail();
  for (const path of [input.baseline, input.stress]) {
    if (!object(path, ['inflationBasisPoints', 'returnBasisPoints']) || !rates(path.inflationBasisPoints, -9999) ||
        !rates(path.returnBasisPoints, -10000) || path.inflationBasisPoints.length !== path.returnBasisPoints.length) fail();
  }
  if (input.baseline.returnBasisPoints.length !== input.stress.returnBasisPoints.length) fail();
  const snapshotPath = (p: Path) => Object.freeze({ inflationBasisPoints: Object.freeze([...p.inflationBasisPoints]), returnBasisPoints: Object.freeze([...p.returnBasisPoints]) });
  const policy = Object.freeze({ ...input, baseline: snapshotPath(input.baseline), stress: snapshotPath(input.stress) });
  const run = (path: typeof policy.baseline) => {
    let investment = policy.openingInvestment, basis = policy.openingBasis, cash = policy.openingCash;
    let numerator = BigInt(1), denominator = BigInt(1);
    const months = path.returnBasisPoints.map((rate, i) => {
      const openingInvestment = investment, openingBasis = basis, openingCash = cash;
      numerator *= BigInt(10000 + path.inflationBasisPoints[i]); denominator *= BigInt(10000);
      const divisor = gcd(numerator, denominator); numerator /= divisor; denominator /= divisor;
      const valuedInvestment = round(BigInt(investment) * BigInt(10000 + rate), BigInt(10000));
      const available = safe(BigInt(cash) + BigInt(policy.monthlyContribution));
      const target = round(BigInt(policy.monthlySpending) * numerator, denominator);
      const cashSpent = Math.min(available, target);
      cash = available - cashSpent;
      const sale = Math.min(valuedInvestment, target - cashSpent);
      const basisRemoved = valuedInvestment === 0 ? 0 : round(BigInt(basis) * BigInt(sale), BigInt(valuedInvestment));
      const basisWrittenOff = valuedInvestment === 0 ? basis : 0;
      investment = valuedInvestment - sale; basis -= basisRemoved + basisWrittenOff;
      const closingRealInvestment = round(BigInt(investment) * denominator, numerator);
      const closingRealCash = round(BigInt(cash) * denominator, numerator);
      return Object.freeze({ month: i + 1, inflationBasisPoints: path.inflationBasisPoints[i], returnBasisPoints: rate,
        priceIndex: Object.freeze({ numerator: numerator.toString(), denominator: denominator.toString() }),
        openingInvestment, openingBasis, openingCash, valuedInvestment, contribution: policy.monthlyContribution,
        target, cashSpent, sale, basisRemoved, basisWrittenOff, paid: cashSpent + sale, shortfall: target - cashSpent - sale,
        closingInvestment: investment, closingBasis: basis, closingCash: cash, closingRealInvestment, closingRealCash });
    });
    return Object.freeze({ months: Object.freeze(months) });
  };
  return Object.freeze({ version: policy.version, currency: policy.currency, policy, baseline: run(policy.baseline), stress: run(policy.stress) });
}
