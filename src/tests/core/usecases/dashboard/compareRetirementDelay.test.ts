import { expect, test } from 'vitest';
import { compareRetirementDelay } from '@/core/usecases/dashboard/compareRetirementDelay';
import { simulateLegacyConfig } from '@/core/application/simulateLegacyConfig';
import { LegacySimulationEngine } from '@/core/simulation/LegacySimulationEngine';
import { initialParams } from '@/infrastructure/storage/localStore';
import type { SimulationParams } from '@/core/entities/types';

test('uses the analysis engine on the effective inputs with only the retirement age changed', () => {
  const params: SimulationParams = {
    ...initialParams,
    userProfile: { currentAge: 55, retirementAge: 60, expectancy: 90, targetMonthlySpending: 2_500_000 },
    inflationMode: 'nominal',
    inflationRate: 3,
    // Keep the actual withdrawal start from the displayed plan rather than re-resolving it.
    withdrawalPlan: { ...initialParams.withdrawalPlan, generalAssetWithdrawalStartAge: 63 },
    retirementGoals: [{ type: 'EARLY_RETIREMENT', targetValue: 60, priority: 1, constraintType: 'SOFT' }],
  };
  const before = structuredClone(params);
  const alternative = { ...params, userProfile: { ...params.userProfile, retirementAge: 61 } };
  const engine = new LegacySimulationEngine();
  const baseline = simulateLegacyConfig(engine, params).calculatedTargetSpending;
  const expected = simulateLegacyConfig(engine, alternative).calculatedTargetSpending;

  expect(expected).not.toEqual(baseline);
  expect(compareRetirementDelay(params)).toEqual(expected);
  expect(params).toEqual(before);
});

test.each([[89, 90], [120, 130]])('does not project retirement past the limit: %i with a horizon of %i', (retirementAge, expectancy) => {
  expect(compareRetirementDelay({
    ...initialParams,
    userProfile: { currentAge: 55, retirementAge, expectancy, targetMonthlySpending: 2_500_000 },
  })).toBeUndefined();
});
