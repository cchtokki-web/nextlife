type ScheduleInput = {
  years: number;
  annualInflationBasisPoints: number;
  shock?: { startYear: number; endYear: number; increaseBasisPoints: number };
};
type Index = { numerator: string; denominator: string };

/** Zero-based years, months 1–12. Prices change only at each year end;
 * the inclusive shock affects that year's closing index and all later levels.
 * Index strings are exact, intentionally unreduced rational numbers. */
export function createPriceIndexSchedule(input: ScheduleInput) {
  const fail = (): never => { throw new Error('Unsupported price index schedule input'); };
  const checkKeys = (value: object, allowed: string[]) => {
    if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype ||
        Reflect.ownKeys(value).some(k => typeof k !== 'string' || !allowed.includes(k))) fail();
  };
  checkKeys(input, ['years', 'annualInflationBasisPoints', 'shock']);
  const { years, annualInflationBasisPoints, shock } = input;
  if (!Number.isSafeInteger(years) || years < 1 || years > 121 ||
      !Number.isSafeInteger(annualInflationBasisPoints) || annualInflationBasisPoints < 0 || annualInflationBasisPoints > 2000) fail();
  if (shock !== undefined) {
    checkKeys(shock, ['startYear', 'endYear', 'increaseBasisPoints']);
    if (![shock.startYear, shock.endYear, shock.increaseBasisPoints].every(Number.isSafeInteger) ||
        shock.startYear < 0 || shock.endYear < shock.startYear || shock.endYear >= years ||
        shock.increaseBasisPoints < 0 || shock.increaseBasisPoints > 3000 ||
        annualInflationBasisPoints + shock.increaseBasisPoints > 5000) fail();
  }
  const indices: Index[] = [{ numerator: '1', denominator: '1' }];
  let n = BigInt(1), d = BigInt(1);
  for (let year = 0; year < years; year++) {
    const extra = shock && year >= shock.startYear && year <= shock.endYear ? shock.increaseBasisPoints : 0;
    n *= BigInt(10000 + annualInflationBasisPoints + extra);
    d *= BigInt(10000);
    indices.push({ numerator: n.toString(), denominator: d.toString() });
  }
  const validYear = (year: number) => {
    if (!Number.isSafeInteger(year) || year < 0 || year >= years) fail();
  };
  const opening = (year: number): Index => { validYear(year); return { ...indices[year] }; };
  const yearEnd = (year: number): Index => { validYear(year); return { ...indices[year + 1] }; };
  const monthEnd = (year: number, month: number): Index => {
    validYear(year);
    if (!Number.isSafeInteger(month) || month < 1 || month > 12) fail();
    return month === 12 ? yearEnd(year) : opening(year);
  };
  const convert = (amount: number, index: Index, real: boolean): number => {
    if (!Number.isSafeInteger(amount) || amount < 0) fail();
    const numerator = BigInt(real ? index.denominator : index.numerator);
    const denominator = BigInt(real ? index.numerator : index.denominator);
    const rounded = (BigInt(amount) * numerator * BigInt(2) + denominator) / (BigInt(2) * denominator);
    if (rounded > BigInt(Number.MAX_SAFE_INTEGER)) fail();
    return Number(rounded);
  };
  const toRealWon = (amount: number, year: number, month: number) => convert(amount, monthEnd(year, month), true);
  const toNominalOpeningWon = (amount: number, year: number) => convert(amount, opening(year), false);
  return { opening, monthEnd, yearEnd, toRealWon, toNominalOpeningWon };
}
