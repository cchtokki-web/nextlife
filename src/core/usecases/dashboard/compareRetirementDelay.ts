import { simulateLegacyConfig } from '../../application/simulateLegacyConfig';
import { MAX_RETIREMENT_GOAL_AGE } from '../../entities/retirementGoal';
import type { SimulationParams } from '../../entities/types';
import { LegacySimulationEngine } from '../../simulation/LegacySimulationEngine';

export function retirementDelayLimit({ currentAge, retirementAge, expectancy }: SimulationParams['userProfile']) {
  if (retirementAge < currentAge) return 'past';
  if (retirementAge + 1 >= expectancy) return 'horizon';
  if (retirementAge + 1 > MAX_RETIREMENT_GOAL_AGE) return 'maxAge';
  return null;
}

/** Starts from the exact effective inputs used by analysis, not saved/editable inputs. */
export function compareRetirementDelay(params: SimulationParams): number | undefined {
  if (retirementDelayLimit(params.userProfile)) return undefined;
  // Do not recompile or resolve sentinels: that could reset the age from a goal or change
  // another assumption. This is a projection, not a goal edit or an evaluation of that goal.
  const alternative = {
    ...params,
    userProfile: { ...params.userProfile, retirementAge: params.userProfile.retirementAge + 1 },
  };
  return simulateLegacyConfig(new LegacySimulationEngine(), alternative).calculatedTargetSpending;
}