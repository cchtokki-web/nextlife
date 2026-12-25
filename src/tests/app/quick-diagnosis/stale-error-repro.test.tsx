import { fireEvent, render, screen } from '@testing-library/react';
import { expect, test } from 'vitest';
import QuickDiagnosisPage from '@/app/quick-diagnosis/page';

test('retirement age stays invalid when changing current age without fixing their relationship', () => {
  render(<QuickDiagnosisPage />);
  const current = screen.getByRole('textbox', { name: '현재 나이' });
  const retirement = screen.getByRole('textbox', { name: '희망 은퇴 나이' });
  fireEvent.change(current, { target: { value: '50' } });
  fireEvent.change(retirement, { target: { value: '40' } });
  fireEvent.click(screen.getByRole('button', { name: '결과 보기' }));
  expect(retirement).toHaveAttribute('aria-invalid', 'true');
  fireEvent.change(current, { target: { value: '51' } });
  expect(retirement).toHaveAttribute('aria-invalid', 'true');
  expect(retirement).toHaveAccessibleDescription(/현재 나이와 같거나 커야/);
});
