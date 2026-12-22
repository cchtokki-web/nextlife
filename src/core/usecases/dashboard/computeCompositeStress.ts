import type { SimulationParams } from '@/core/entities/types';
import type { SimulationEngine } from '../SimulationEngine';

/** Real-plan composite stress is unavailable until its accounting is verified. */
export function computeCompositeStress(_plan: SimulationParams, _engine: SimulationEngine): never {
  throw new Error('Composite stress calculation is unavailable');
}
