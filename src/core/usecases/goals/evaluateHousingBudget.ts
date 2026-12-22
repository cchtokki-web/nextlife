// Whole currency units at today's purchasing power; no projection or plan mutation.
export function isHousingAmount(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

export function projectHousingBudget({ startAge, endAge, monthlyCost, eventAmount, eventAge }: {
  startAge: number; endAge: number; monthlyCost?: number; eventAmount?: number; eventAge?: number;
}) {
  if (!Number.isInteger(startAge) || !Number.isInteger(endAge) || startAge < 1 || endAge > 130 || startAge > endAge)
    return { status: 'invalid-horizon' } as const;
  if (monthlyCost === undefined || eventAmount === undefined) return { status: 'missing-amount' } as const;
  if (!isHousingAmount(monthlyCost) || !isHousingAmount(eventAmount) ||
      !Number.isSafeInteger(monthlyCost * 12) || !Number.isSafeInteger(monthlyCost * 12 + eventAmount))
    return { status: 'invalid-amount' } as const;
  if (eventAmount > 0 && eventAge === undefined) return { status: 'missing-age' } as const;
  if (eventAge !== undefined && (!Number.isInteger(eventAge) || eventAge < startAge || eventAge > endAge))
    return { status: 'invalid-age' } as const;
  const rows = Array.from({ length: endAge - startAge + 1 }, (_, i) => {
    const age = startAge + i;
    const eventCost = age === eventAge ? eventAmount : 0;
    return { fromAge: age, throughAge: age, eventCost, total: monthlyCost * 12 + eventCost };
  });
  return { status: 'projected', rows } as const;
}

export function compareMonthlyHousingCost(cost?: number, cap?: number) {
  if (cost === undefined || cap === undefined) return { status: 'missing' } as const;
  if (!isHousingAmount(cost) || !isHousingAmount(cap)) return { status: 'invalid' } as const;
  return { status: 'compared', difference: cost - cap } as const;
}