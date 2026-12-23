import { fireEvent, render, screen } from '@testing-library/react';
import { expect, test } from 'vitest';
import QuickDiagnosisPage from '@/app/quick-diagnosis/page';

test('missing current age remains invalid while retirement age changes after submit', () => {
  render(<QuickDiagnosisPage />);
  fireEvent.click(screen.getByRole('button', { name: '결과 보기' }));
  const current = screen.getByRole('textbox', { name: '현재 나이' });
  const retirement = screen.getByRole('textbox', { name: '희망 은퇴 나이' });
  fireEvent.change(retirement, { target: { value: '60' } });
  expect(current).toHaveAttribute('aria-invalid', 'true');
  expect(current).toHaveAccessibleDescription(/입력해 주세요/);
});

test('example remains usable after validation errors', () => {
  render(<QuickDiagnosisPage />);
  fireEvent.click(screen.getByRole('button', { name: '결과 보기' }));
  fireEvent.click(screen.getByRole('button', { name: /예시/ }));
  expect(screen.getByRole('region', { name: '빠른 진단 결과' })).toBeInTheDocument();
});
