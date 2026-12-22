import { render, screen } from '@testing-library/react';
import { expect, test } from 'vitest';
import { HousingBudgetCheck } from '@/web/features/RetirementGoals/HousingBudgetCheck';

test('explains precisely when temporary housing inputs are cleared', () => {
  render(<HousingBudgetCheck currency="KRW" startAge={65} endAge={90} />);
  expect(screen.getByText(/이 단계를 벗어나거나 주거 목표를 제거하거나 통화를 바꾸면 지워집니다/)).toBeInTheDocument();
});
