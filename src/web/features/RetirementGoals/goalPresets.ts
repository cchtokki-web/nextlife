import type {
  RetirementGoal,
  RetirementGoalConstraintType,
  RetirementGoalType,
} from '../../../core/entities/retirementGoal';

export interface GoalPreset {
  id: string;
  label: string;
  description: string;
  /** 우선순위 순서. 첫 항목이 1순위. */
  goals: { type: RetirementGoalType; constraintType: RetirementGoalConstraintType }[];
}

export const GOAL_PRESETS: readonly GoalPreset[] = [
  {
    id: 'stable',
    label: '안정형',
    description: '생활비 걱정 없이 자산을 지키는 안정적인 노후',
    goals: [
      { type: 'LIVING_EXPENSE_STABILITY', constraintType: 'SOFT' },
      { type: 'ASSET_SURVIVAL', constraintType: 'HARD' },
    ],
  },
  {
    id: 'comfortable',
    label: '여유형',
    description: '여유 있게 쓰고, 자산도 키워가는 노후',
    goals: [
      { type: 'COMFORTABLE_SPENDING', constraintType: 'SOFT' },
      { type: 'ASSET_GROWTH', constraintType: 'SOFT' },
    ],
  },
  {
    id: 'early',
    label: '일찍 그만둘래요',
    description: '일찍 은퇴하고 생활비를 안정적으로 지키는 노후',
    goals: [
      { type: 'EARLY_RETIREMENT', constraintType: 'HARD' },
      { type: 'LIVING_EXPENSE_STABILITY', constraintType: 'SOFT' },
    ],
  },
  {
    id: 'bequest',
    label: '남기고 싶은 형',
    description: '남길 자산과 기말 자산을 지키는 노후',
    goals: [
      { type: 'INHERITANCE', constraintType: 'HARD' },
      { type: 'ASSET_SURVIVAL', constraintType: 'HARD' },
    ],
  },
];

export function isPresetActive(
  preset: GoalPreset,
  goals: readonly RetirementGoal[],
): boolean {
  if (goals.length !== preset.goals.length) return false;
  const ordered = [...goals].sort((a, b) => a.priority - b.priority);
  return preset.goals.every((presetGoal, index) => {
    const goal = ordered[index];
    return goal?.type === presetGoal.type
      && goal.constraintType === presetGoal.constraintType
      && goal.priority === index + 1;
  });
}
