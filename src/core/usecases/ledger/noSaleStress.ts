/** Internal hypothetical arithmetic only; not an actual-plan adapter, tax calculation, or advice.
 * The caller declares net inflow and external contribution funding; neither is verified.
 * Contributions may overlap the cash inflow and be double counted. No provenance is
 * available to detect overlap: callers must ensure distinct funding. Cash-funded or
 * other cross-funded contributions are unsupported and must not be supplied as external. */
type Path = { readonly inflationBasisPoints: readonly number[]; readonly returnBasisPoints: readonly number[] };
export type NoSalePolicy = {
  readonly version: 'no-sale-v1'; readonly currency: 'KRW';
  readonly inflowClassification: 'caller-declared-net'; readonly contributionFunding: 'external';
  readonly openingInvestment: number; readonly openingBasis: number; readonly openingCash: number;
  readonly monthlyAssetContribution: number; readonly monthlyNetCashInflow: number; readonly monthlyBaseSpending: number;
  readonly baseline: Path; readonly stress: Path;
};
const fail = (): never => { throw new Error('Unsupported or unsafe no-sale input or result'); };
function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype || Reflect.ownKeys(value).length !== keys.length) return fail();
  const copy: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d || !('value' in d)) return fail();
    copy[key] = d.value;
  }
  return copy;
}
function array(value: unknown, min: number): readonly number[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return fail();
  const d = Object.getOwnPropertyDescriptor(value, 'length');
  const len: unknown = d && 'value' in d ? d.value : undefined;
  if (typeof len !== 'number' || !Number.isInteger(len) || len < 1 || len > 1200 || Reflect.ownKeys(value).length !== len + 1) return fail();
  const result: number[] = [];
  for (let i = 0; i < len; i++) {
    const item = Object.getOwnPropertyDescriptor(value, String(i));
    if (!item || !('value' in item) || !Number.isSafeInteger(item.value) || item.value < min || item.value > 100000) return fail();
    result.push(item.value);
  }
  return Object.freeze(result);
}
const safe = (n: bigint): number => n < BigInt(0) || n > BigInt(Number.MAX_SAFE_INTEGER) ? fail() : Number(n);
const round = (n: bigint, d: bigint): number => safe((BigInt(2) * n + d) / (BigInt(2) * d));
function gcd(a: bigint, b: bigint): bigint { while (b !== BigInt(0)) [a, b] = [b, a % b]; return a; }

/** Rates are monthly basis points. Price index begins at 1, updates before spending;
 * base spending is indexed and rounded half-up to whole nominal KRW each month.
 * Return applies to opening investment, rounded half-up, then externally funded
 * asset contributions increase both value and basis. Net cash inflow funds cash-only
 * spending. No sale, borrowing, tax calculation or basis writeoff is modeled. A zero
 * market value does not by itself establish tax disposition or extinguish basis. */
export function compareNoSaleStress(input: NoSalePolicy) {
  return compareNoSaleStressWithLimit(input, 1e12);
}

/** Internal composition for already-validated monthly snapshots; arithmetic remains safe-integer checked. */
export function compareDerivedNoSaleStress(input: NoSalePolicy) {
  return compareNoSaleStressWithLimit(input, Number.MAX_SAFE_INTEGER);
}

function compareNoSaleStressWithLimit(input: NoSalePolicy, limit: number) {
  const p = record(input, ['version','currency','inflowClassification','contributionFunding','openingInvestment','openingBasis','openingCash','monthlyAssetContribution','monthlyNetCashInflow','monthlyBaseSpending','baseline','stress']);
  if (p.version !== 'no-sale-v1' || p.currency !== 'KRW' || p.inflowClassification !== 'caller-declared-net' || p.contributionFunding !== 'external') fail();
  const names = ['openingInvestment','openingBasis','openingCash','monthlyAssetContribution','monthlyNetCashInflow','monthlyBaseSpending'] as const;
  for (const name of names) if (typeof p[name] !== 'number' || !Number.isSafeInteger(p[name]) || (p[name] as number) < 0 || (p[name] as number) > limit) fail();
  const snapPath = (v: unknown) => {
    const path = record(v, ['inflationBasisPoints','returnBasisPoints']);
    const inflationBasisPoints = array(path.inflationBasisPoints, -9999), returnBasisPoints = array(path.returnBasisPoints, -10000);
    if (inflationBasisPoints.length !== returnBasisPoints.length) fail();
    return Object.freeze({ inflationBasisPoints, returnBasisPoints });
  };
  const baseline = snapPath(p.baseline), stress = snapPath(p.stress);
  if (baseline.returnBasisPoints.length !== stress.returnBasisPoints.length) fail();
  const openingInvestment = p.openingInvestment as number, openingBasis = p.openingBasis as number, openingCash = p.openingCash as number;
  const contribution = p.monthlyAssetContribution as number, inflow = p.monthlyNetCashInflow as number, spending = p.monthlyBaseSpending as number;
  const run = (path: typeof baseline) => {
    let investment = openingInvestment, basis = openingBasis, cash = openingCash, numerator = BigInt(1), denominator = BigInt(1);
    const months = path.returnBasisPoints.map((rate, i) => {
      const startInvestment = investment, startBasis = basis, startCash = cash;
      numerator *= BigInt(10000 + path.inflationBasisPoints[i]); denominator *= BigInt(10000);
      const divisor = gcd(numerator, denominator); numerator /= divisor; denominator /= divisor;
      const valuedInvestment = round(BigInt(investment) * BigInt(10000 + rate), BigInt(10000));
      investment = safe(BigInt(valuedInvestment) + BigInt(contribution));
      basis = safe(BigInt(basis) + BigInt(contribution));
      const availableCash = safe(BigInt(cash) + BigInt(inflow));
      const cashSpent = round(BigInt(spending) * numerator, denominator);
      if (cashSpent > availableCash) fail();
      cash = availableCash - cashSpent;
      safe(BigInt(investment) + BigInt(cash));
      return Object.freeze({ month: i + 1, openingInvestment: startInvestment, openingBasis: startBasis, openingCash: startCash,
        inflationBasisPoints: path.inflationBasisPoints[i], returnBasisPoints: rate,
        priceIndex: Object.freeze({ numerator: numerator.toString(), denominator: denominator.toString() }),
        valuedInvestment, assetContribution: contribution, netCashInflow: inflow, cashSpent,
        closingInvestment: investment, closingBasis: basis, closingCash: cash });
    });
    return Object.freeze(months);
  };
  return Object.freeze({ version: 'no-sale-v1' as const, currency: 'KRW' as const, baseline: run(baseline), stress: run(stress) });
}
