import { fireEvent, render, screen } from '@testing-library/react';
import { expect, test } from 'vitest';
import QuickDiagnosisPage from '@/app/quick-diagnosis/page';

test('after submitting, a newly invalid retirement age shows error after it was corrected', () => {
  render(<QuickDiagnosisPage />);
  const current = screen.getByRole('textbox', { name: '현재 나이' });
  const retirement = screen.getByRole('textbox', { name: '희망 은퇴 나이' });
  fireEvent.change(current, { target: { value: '50' } });
  fireEvent.change(retirement, { target: { value: '40' } });
  fireEvent.click(screen.getByRole('button', { name: '결과 보기' }));
  expect(retirement).toHaveAttribute('aria-invalid', 'true');
  fireEvent.change(retirement, { target: { value: '50' } });
  expect(retirement).not.toHaveAttribute('aria-invalid');
  fireEvent.change(retirement, { target: { value: '40' } });
  expect(retirement).toHaveAttribute('aria-invalid', 'true');
  expect(retirement).toHaveAccessibleDescription(/현재 나이와 같거나 커야/);
});

test('before the first submit, an invalid retirement age stays quiet', () => {
  render(<QuickDiagnosisPage />);
  const current = screen.getByRole('textbox', { name: '현재 나이' });
  const retirement = screen.getByRole('textbox', { name: '희망 은퇴 나이' });
  fireEvent.change(current, { target: { value: '50' } });
  fireEvent.change(retirement, { target: { value: '40' } });
  expect(retirement).not.toHaveAttribute('aria-invalid');
  expect(retirement).not.toHaveAccessibleDescription(/현재 나이와 같거나 커야/);
});
