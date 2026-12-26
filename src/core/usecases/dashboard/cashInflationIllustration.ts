/**
 * Standalone synthetic illustration, NOT a projection of a saved plan.
 * Fixed cash earns no interest; no income, tax, fees, assets, or healthcare.
 * Bills occur monthly; annual prices change at year boundaries. All cash flows
 * and displayed real cash are rounded to the nearest won, half up. No borrowing.
 */
export function cashInflationIllustration(input: {
  startingCashWon: number; monthlySpendingWon: number; annualInflationBasisPoints: number; years: number;
}) {
  const fail = (): never => { throw new Error('Unsupported cash inflation illustration input'); };
  if (!input || typeof input !== 'object' || Object.getPrototypeOf(input) !== Object.prototype ||
      Reflect.ownKeys(input).some(k => typeof k !== 'string' ||
        !['startingCashWon', 'monthlySpendingWon', 'annualInflationBasisPoints', 'years'].includes(k))) fail();
  const { startingCashWon, monthlySpendingWon, annualInflationBasisPoints, years } = input;
  if (![startingCashWon, monthlySpendingWon, annualInflationBasisPoints, years].every(Number.isSafeInteger) ||
      startingCashWon < 0 || monthlySpendingWon < 0 || annualInflationBasisPoints < 0 ||
      annualInflationBasisPoints > 2000 || years < 3 || years > 121) fail();
  const round = (n: bigint, d: bigint) => (n * BigInt(2) + d) / (BigInt(2) * d);
  const safe = (n: bigint): number => n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : fail();
  const project = (extraBps: number) => {
    let cash = BigInt(startingCashWon), priceN = BigInt(1), priceD = BigInt(1);
    const rows = [];
    for (let year = 0; year < years; year++) {
      const bill = round(BigInt(monthlySpendingWon) * priceN, priceD);
      const openingPriceIndex = { numerator: priceN.toString(), denominator: priceD.toString() };
      let unmet = BigInt(0);
      let firstUnmetMonth: number | null = null;
      for (let month = 1; month <= 12; month++) {
        const paid = cash < bill ? cash : bill;
        cash -= paid;
        if (paid < bill && firstUnmetMonth === null) firstUnmetMonth = month;
        unmet += bill - paid;
      }
      priceN *= BigInt(10000 + annualInflationBasisPoints + (year < 3 ? extraBps : 0));
      priceD *= BigInt(10000);
      rows.push({ openingPriceIndex, closingPriceIndex: { numerator: priceN.toString(), denominator: priceD.toString() },
        monthlyBillWon: safe(bill), closingCashWon: safe(cash), unmetWon: safe(unmet),
        firstUnmetMonth, closingRealCashWon: safe(round(cash * priceD, priceN)) });
    }
    return rows;
  };
  return { baseline: project(0), elevatedInflation: project(300) };
}
