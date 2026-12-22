import { describe, expect, test } from 'vitest';
import * as housing from '@/core/usecases/goals/evaluateHousingBudget';

describe('monthly housing cap', () => {
  test('compares the two amounts in the same units without treating zero as missing', () => {
    expect(housing.compareMonthlyHousingCost(undefined, 0)).toEqual({ status: 'missing' });
    expect(housing.compareMonthlyHousingCost(0, 0)).toEqual({ status: 'compared', difference: 0 });
    expect(housing.compareMonthlyHousingCost(80, 100)).toEqual({ status: 'compared', difference: -20 });
    expect(housing.compareMonthlyHousingCost(120, 100)).toEqual({ status: 'compared', difference: 20 });
    expect(housing.compareMonthlyHousingCost(-1, 100)).toEqual({ status: 'invalid' });
  });
});

describe('annual housing-only budget', () => {
  const input = { startAge: 65, endAge: 67, monthlyCost: 100, eventAmount: 500 };

  test.each([65, 66, 67])('adds the one-time amount only at age %i, including endpoints', (eventAge) => {
    const result = housing.projectHousingBudget({ ...input, eventAge });
    expect(result.status).toBe('projected');
    if (result.status !== 'projected') throw new Error('Expected annual housing amounts');
    const amounts = [65, 66, 67].map((age) => result.rows
      .filter((row) => row.fromAge <= age && age <= row.throughAge)
      .map(({ eventCost, total }) => ({ eventCost, total })));
    expect(amounts).toEqual([65, 66, 67].map((age) => [age === eventAge
      ? { eventCost: 500, total: 1700 }
      : { eventCost: 0, total: 1200 }]));
  });

  test.each([64, 68, 65.5])('does not place an event at invalid age %i', (eventAge) => {
    expect(housing.projectHousingBudget({ ...input, eventAge })).toEqual({ status: 'invalid-age' });
  });

  test.each([64, 68, 65.5, NaN])('rejects a supplied invalid age %s even with a zero event', (eventAge) => {
    expect(housing.projectHousingBudget({ ...input, eventAmount: 0, eventAge })).toEqual({ status: 'invalid-age' });
  });

  test('does not assume missing amounts or a missing event age are zero', () => {
    expect(housing.projectHousingBudget(input)).toEqual({ status: 'missing-age' });
    expect(housing.projectHousingBudget({ ...input, eventAmount: undefined })).toEqual({ status: 'missing-amount' });
    expect(housing.projectHousingBudget({ ...input, eventAmount: 0, monthlyCost: undefined })).toEqual({ status: 'missing-amount' });
  });

  test('an explicit zero event needs no age and keeps the single-age budget intact', () => {
    expect(housing.projectHousingBudget({ ...input, startAge: 67, eventAmount: 0, monthlyCost: 0 })).toEqual({
      status: 'projected', rows: [{ fromAge: 67, throughAge: 67, eventCost: 0, total: 0 }],
    });
  });

  test('rejects unsafe totals and reversed horizons', () => {
    expect(housing.projectHousingBudget({ ...input, eventAge: 65, monthlyCost: Number.MAX_SAFE_INTEGER }))
      .toEqual({ status: 'invalid-amount' });
    expect(housing.projectHousingBudget({ ...input, endAge: 64 })).toEqual({ status: 'invalid-horizon' });
  });
});