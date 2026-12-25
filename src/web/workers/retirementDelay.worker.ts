import type { SimulationParams } from '../../core/entities/types';
import { compareRetirementDelay } from '../../core/usecases/dashboard/compareRetirementDelay';

export type RetirementDelayResponse = { kind: 'done'; sustainableMonthly: number } | { kind: 'error' };

self.onmessage = ({ data }: MessageEvent<SimulationParams>) => {
  let response: RetirementDelayResponse = { kind: 'error' };
  try {
    const sustainableMonthly = compareRetirementDelay(data);
    if (sustainableMonthly !== undefined && Number.isFinite(sustainableMonthly)) {
      response = { kind: 'done', sustainableMonthly };
    }
  } catch {
    // Keep worker failures local to the preview; do not expose personal inputs in an error.
  }
  self.postMessage(response);
};