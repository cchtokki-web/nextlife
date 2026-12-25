import { describe, expect, test } from 'vitest';
import type { RetirementGoal } from '@/core/entities/retirementGoal';
import { retirementGoalDefinition } from '@/web/features/RetirementGoals/goalCatalog';
import { GOAL_PRESETS, isPresetActive } from '@/web/features/RetirementGoals/goalPresets';

describe('GOAL_PRESETS', () => {
  test('4개 프리셋을 정의한다', () => {
    expect(GOAL_PRESETS).toEqual([
      expect.objectContaining({ id: 'stable', label: '안정형' }),
      expect.objectContaining({ id: 'comfortable', label: '여유형' }),
      expect.objectContaining({ id: 'early', label: '일찍 그만둘래요' }),
      expect.objectContaining({ id: 'bequest', label: '남기고 싶은 형' }),
    ]);
    for (const preset of GOAL_PRESETS) {
      expect(preset.description).toBeTruthy();
      expect(preset.goals).toHaveLength(2);
    }
  });

  test('각 목표의 constraintType은 goalCatalog의 defaultConstraintType과 일치한다', () => {
    for (const preset of GOAL_PRESETS) {
      for (const goal of preset.goals) {
        expect(goal.constraintType, `${preset.id}:${goal.type}`)
          .toBe(retirementGoalDefinition(goal.type).defaultConstraintType);
      }
    }
  });

  test('프리셋 목표 구성이 우선순위 순서대로 정의되어 있다', () => {
    expect(GOAL_PRESETS.find((preset) => preset.id === 'stable')?.goals).toEqual([
      { type: 'LIVING_EXPENSE_STABILITY', constraintType: 'SOFT' },
      { type: 'ASSET_SURVIVAL', constraintType: 'HARD' },
    ]);
    expect(GOAL_PRESETS.find((preset) => preset.id === 'comfortable')?.goals).toEqual([
      { type: 'COMFORTABLE_SPENDING', constraintType: 'SOFT' },
      { type: 'ASSET_GROWTH', constraintType: 'SOFT' },
    ]);
    expect(GOAL_PRESETS.find((preset) => preset.id === 'early')?.goals).toEqual([
      { type: 'EARLY_RETIREMENT', constraintType: 'HARD' },
      { type: 'LIVING_EXPENSE_STABILITY', constraintType: 'SOFT' },
    ]);
    expect(GOAL_PRESETS.find((preset) => preset.id === 'bequest')?.goals).toEqual([
      { type: 'INHERITANCE', constraintType: 'HARD' },
      { type: 'ASSET_SURVIVAL', constraintType: 'HARD' },
    ]);
  });
});

describe('isPresetActive', () => {
  const stable = GOAL_PRESETS.find((preset) => preset.id === 'stable')!;
  const matching: RetirementGoal[] = [
    { type: 'LIVING_EXPENSE_STABILITY', priority: 1, constraintType: 'SOFT' },
    { type: 'ASSET_SURVIVAL', priority: 2, constraintType: 'HARD' },
  ];

  test('type·constraintType·priority 순서가 정확히 같으면 true', () => {
    expect(isPresetActive(stable, matching)).toBe(true);
  });

  test('배열 순서가 달라도 priority 순서가 같으면 true', () => {
    expect(isPresetActive(stable, [...matching].reverse())).toBe(true);
  });

  test('목표가 다르면 false', () => {
    expect(isPresetActive(stable, [
      { type: 'LIVING_EXPENSE_STABILITY', priority: 1, constraintType: 'SOFT' },
      { type: 'COMFORTABLE_SPENDING', priority: 2, constraintType: 'SOFT' },
    ])).toBe(false);
  });

  test('constraintType이 다르면 false', () => {
    expect(isPresetActive(stable, [
      { type: 'LIVING_EXPENSE_STABILITY', priority: 1, constraintType: 'HARD' },
      { type: 'ASSET_SURVIVAL', priority: 2, constraintType: 'HARD' },
    ])).toBe(false);
  });

  test('순서가 다르면 false', () => {
    expect(isPresetActive(stable, [
      { type: 'ASSET_SURVIVAL', priority: 1, constraintType: 'HARD' },
      { type: 'LIVING_EXPENSE_STABILITY', priority: 2, constraintType: 'SOFT' },
    ])).toBe(false);
  });

  test('개수가 다르면 false', () => {
    expect(isPresetActive(stable, [matching[0]])).toBe(false);
    expect(isPresetActive(stable, [...matching, {
      type: 'ASSET_GROWTH', priority: 3, constraintType: 'SOFT',
    }])).toBe(false);
    expect(isPresetActive(stable, [])).toBe(false);
  });

  test('다른 프리셋의 목표 조합은 false', () => {
    expect(isPresetActive(GOAL_PRESETS.find((preset) => preset.id === 'early')!, matching))
      .toBe(false);
  });
});
