/** An isolated arithmetic experiment, not a security, ETF, tax, fee or pension model. */
type Path = { inflationBasisPoints: number[]; returnBasisPoints: number[] };
export type CompositeStressPolicy = {
  version: 'composite-stress-v1'; currency: 'KRW';
  openingInvestment: number; openingBasis: number; openingCash: number;
  monthlyContribution: number; monthlySpending: number;
  baseline: Path; stress: Path;
};
const fail = (): never => { throw new Error('Unsupported or unsafe composite stress input or result'); };
const object = (value: unknown, keys: string[]): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return fail();
  if (Reflect.ownKeys(value).length !== keys.length) return fail();
  const result: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor)) return fail();
    result[key] = descriptor.value;
  }
  return result;
};
const rates = (value: unknown, min: number): number[] => {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return fail();
  const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
  const length: unknown = lengthDescriptor && 'value' in lengthDescriptor ? lengthDescriptor.value : undefined;
  if (typeof length !== 'number' || !Number.isInteger(length) || length < 1 || length > 1200 || Reflect.ownKeys(value).length !== length + 1) return fail();
  const result: number[] = [];
  for (let i = 0; i < length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
    if (!descriptor || !('value' in descriptor) || !Number.isSafeInteger(descriptor.value) || descriptor.value < min || descriptor.value > 100000) return fail();
    result.push(descriptor.value);
  }
  return Object.freeze(result) as number[];
};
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
  const captured = object(input, keys);
  const { version, currency, openingInvestment, openingBasis, openingCash, monthlyContribution, monthlySpending } = captured;
  if (version !== 'composite-stress-v1' || currency !== 'KRW' ||
      ![openingInvestment, openingBasis, openingCash, monthlyContribution, monthlySpending].every(n => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= 1e12)) fail();
  const snapshotPath = (value: unknown) => {
    const path = object(value, ['inflationBasisPoints', 'returnBasisPoints']);
    const inflationBasisPoints = rates(path.inflationBasisPoints, -9999);
    const returnBasisPoints = rates(path.returnBasisPoints, -10000);
    if (inflationBasisPoints.length !== returnBasisPoints.length) fail();
    return Object.freeze({ inflationBasisPoints, returnBasisPoints });
  };
  const baseline = snapshotPath(captured.baseline), stress = snapshotPath(captured.stress);
  if (baseline.returnBasisPoints.length !== stress.returnBasisPoints.length) fail();
  const policy = Object.freeze({ version, currency, openingInvestment: openingInvestment as number, openingBasis: openingBasis as number,
    openingCash: openingCash as number, monthlyContribution: monthlyContribution as number, monthlySpending: monthlySpending as number, baseline, stress });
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
