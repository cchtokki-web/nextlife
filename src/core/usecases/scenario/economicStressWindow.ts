// Projection-only assumption; never an input or persisted setting of the plan.
export interface EconomicStressWindow {
  startAge: number;
  endAge: number; // inclusive
  inflationIncrease: number; // annual percentage points
  totalReturnCap: number; // nominal annual total-return assumption, percent
}

// Rates during the window affect year-opening nominal amounts starting the next year.
export function countStressYears(window: EconomicStressWindow, fromAge: number, toAge: number): number {
  return Math.max(0, Math.min(toAge, window.endAge + 1) - Math.max(fromAge, window.startAge));
}

export function priceLevelAtAge(
  inflationRate: number, startAge: number, age: number, window?: EconomicStressWindow,
): number {
  const elevatedYears = window ? countStressYears(window, startAge, age) : 0;
  return Math.pow(1 + inflationRate / 100, age - startAge - elevatedYears)
    * (window ? Math.pow(1 + (inflationRate + window.inflationIncrease) / 100, elevatedYears) : 1);
}
