import { validateMonthlyFundingLots } from './monthlyFundingLots';
import { visit } from 'jsonc-parser';
import { compareDerivedNoSaleStress } from './noSaleStress';

/** Internal-only hypothetical comparison. All inputs, including lot classification and
 * source labels, are caller-declared assumptions, not verified facts or a plan mapping.
 * Distinct labels may describe the same real source; this cannot be detected here.
 * Unallocated lot amounts are ignored. No taxes, pensions, sales or borrowing are modeled. */
const fail = (): never => { throw new Error('Unsupported or unsafe hypothetical comparison'); };
const max = BigInt(Number.MAX_SAFE_INTEGER);
const safe = (n: bigint): number => n < 0 || n > max ? fail() : Number(n);
const record = (v: unknown, keys: string[]): Record<string, unknown> => {
  if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).length !== keys.length || keys.some(k => !Object.hasOwn(v, k))) return fail();
  return v as Record<string, unknown>;
};
const integer = (v: unknown, min: number, maxValue: number): number =>
  typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > maxValue ? fail() : v;
const gcd = (a: bigint, b: bigint): bigint => { while (b) [a, b] = [b, a % b]; return a; };

/** JSON string only: parse once, validate and freeze a separate funding snapshot.
 * Monthly nominal KRW; inflation updates before spending. Returns update opening
 * investment before contributions; half-up rounding to whole won. Any path requiring
 * a sale fails the entire comparison. Initial balances and base spending are capped
 * at 1e12; funding allocations and derived values are capped at MAX_SAFE_INTEGER. */
export function compareHypotheticalMonthlyStress(json: string) {
  if (typeof json !== 'string' || json.length > 5_000_000) return fail();
  let parsed: unknown;
  try {
    const scopes: (Set<string> | null)[] = [];
    const enter = (scope: Set<string> | null) => { if (scopes.length >= 32) fail(); scopes.push(scope); };
    visit(json, {
      onObjectBegin: () => enter(new Set()), onArrayBegin: () => enter(null),
      onObjectEnd: () => { scopes.pop(); }, onArrayEnd: () => { scopes.pop(); },
      onObjectProperty: name => { const keys = scopes[scopes.length - 1]; if (!keys) return fail(); if (keys.has(name)) fail(); keys.add(name); },
      onError: () => fail(),
    }, { disallowComments: true, allowTrailingComma: false });
    parsed = JSON.parse(json);
  } catch { return fail(); }
  const root = record(parsed, ['version','currency','taxableState','inflowClassification','openingInvestment','openingBasis','openingCash','monthlyBaseSpending','funding','baseline','stress']);
  if (root.version !== 'hypothetical-monthly-v1' || root.currency !== 'KRW' || root.taxableState !== 'no-taxable-events' || root.inflowClassification !== 'caller-declared-net') return fail();
  const openingInvestment = integer(root.openingInvestment, 0, 1e12), openingBasis = integer(root.openingBasis, 0, 1e12), openingCash = integer(root.openingCash, 0, 1e12), spending = integer(root.monthlyBaseSpending, 0, 1e12);
  const funding = validateMonthlyFundingLots(root.funding);
  // Even a declared net pension is tax-sensitive and not supported by this model.
  if (funding.months.some(m => m.lots.some(l => l.origin !== 'external-income'))) return fail();
  const flows = funding.months.map(m => {
    let cash = BigInt(0), contribution = BigInt(0);
    for (const a of m.allocations) {
      if (a.purpose === 'cash') cash += BigInt(a.amount); else contribution += BigInt(a.amount);
    }
    return Object.freeze({ month: m.month, cash: safe(cash), contribution: safe(contribution) });
  });
  const path = (raw: unknown) => {
    if (!Array.isArray(raw) || raw.length !== flows.length) return fail();
    return raw.map((item, i) => {
      const p = record(item, ['month','inflationBasisPoints','returnBasisPoints']);
      const serial = (month: string) => Number(month.slice(0, 4)) * 12 + Number(month.slice(5));
      if (p.month !== flows[i].month || (i > 0 && serial(flows[i].month) !== serial(flows[i - 1].month) + 1)) return fail();
      return Object.freeze({ inflation: integer(p.inflationBasisPoints, -9999, 100000), rate: integer(p.returnBasisPoints, -10000, 100000) });
    });
  };
  const baselinePath = path(root.baseline), stressPath = path(root.stress);
  const run = (rates: typeof baselinePath) => {
    let investment = openingInvestment, basis = openingBasis, cash = openingCash, numerator = BigInt(1), denominator = BigInt(1);
    const months = rates.map((rate, i) => {
      numerator *= BigInt(10000 + rate.inflation); denominator *= BigInt(10000);
      const divisor = gcd(numerator, denominator); numerator /= divisor; denominator /= divisor;
      const indexedSpending = safe((BigInt(2) * BigInt(spending) * numerator + denominator) / (BigInt(2) * denominator));
      const p = { inflationBasisPoints: [0], returnBasisPoints: [rate.rate] };
      const step = compareDerivedNoSaleStress({ version: 'no-sale-v1', currency: 'KRW', inflowClassification: 'caller-declared-net', contributionFunding: 'external', openingInvestment: investment, openingBasis: basis, openingCash: cash, monthlyAssetContribution: flows[i].contribution, monthlyNetCashInflow: flows[i].cash, monthlyBaseSpending: indexedSpending, baseline: p, stress: p }).baseline[0];
      investment = step.closingInvestment; basis = step.closingBasis; cash = step.closingCash;
      return Object.freeze({ ...step, month: flows[i].month, inflationBasisPoints: rate.inflation, priceIndex: Object.freeze({ numerator: numerator.toString(), denominator: denominator.toString() }) });
    });
    return Object.freeze(months);
  };
  return Object.freeze({ version: 'hypothetical-monthly-v1' as const, currency: 'KRW' as const, assumptionsLabel: 'caller-declared assumptions' as const, funding, baseline: run(baselinePath), stress: run(stressPath) });
}
