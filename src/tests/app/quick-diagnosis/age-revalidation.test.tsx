import { fireEvent, render, screen } from '@testing-library/react';
import { expect, test } from 'vitest';
import QuickDiagnosisPage from '@/app/quick-diagnosis/page';

function fill(label: string, value: string) {
  fireEvent.change(screen.getByRole('textbox', { name: label }), { target: { value } });
}

function fillValidExceptAges(currentAge: string, retirementAge: string) {
  fill('현재 나이', currentAge);
  fill('희망 은퇴 나이', retirementAge);
  fill('금융자산', '0');
  fill('월 저축', '0');
  fill('희망 월 생활비', '0');
}

function submit() {
  fireEvent.click(screen.getByRole('button', { name: '결과 보기' }));
}

test('현재 나이를 은퇴 나이보다 낮게 바꾸면 관계 오류가 해소된다', () => {
  render(<QuickDiagnosisPage />);
  fillValidExceptAges('50', '40');
  submit();
  const retirement = screen.getByRole('textbox', { name: '희망 은퇴 나이' });
  expect(retirement).toHaveAttribute('aria-invalid', 'true');
  fireEvent.change(screen.getByRole('textbox', { name: '현재 나이' }), { target: { value: '39' } });
  expect(retirement).not.toHaveAttribute('aria-invalid');
  expect(retirement).not.toHaveAccessibleDescription(/현재 나이와 같거나 커야/);
});

test('은퇴 나이 자체가 범위를 벗어난 오류는 현재 나이 변경으로 사라지지 않는다', () => {
  render(<QuickDiagnosisPage />);
  fillValidExceptAges('50', '86');
  submit();
  const retirement = screen.getByRole('textbox', { name: '희망 은퇴 나이' });
  expect(retirement).toHaveAttribute('aria-invalid', 'true');
  expect(retirement).toHaveAccessibleDescription(/희망 은퇴 나이는 1~85세 사이의 정수로/);
  fireEvent.change(screen.getByRole('textbox', { name: '현재 나이' }), { target: { value: '39' } });
  expect(retirement).toHaveAttribute('aria-invalid', 'true');
  expect(retirement).toHaveAccessibleDescription(/희망 은퇴 나이는 1~85세 사이의 정수로/);
  expect(retirement).not.toHaveAccessibleDescription(/현재 나이와 같거나 커야/);
});

test('은퇴 나이를 현재 나이 이상으로 바꾸면 관계 오류가 해소되고, 다시 낮추면 다시 나타난다', () => {
  render(<QuickDiagnosisPage />);
  fillValidExceptAges('50', '40');
  submit();
  const retirement = screen.getByRole('textbox', { name: '희망 은퇴 나이' });
  expect(retirement).toHaveAttribute('aria-invalid', 'true');
  fireEvent.change(retirement, { target: { value: '45' } });
  expect(retirement).toHaveAttribute('aria-invalid', 'true');
  expect(retirement).toHaveAccessibleDescription(/현재 나이와 같거나 커야/);
  fireEvent.change(retirement, { target: { value: '50' } });
  expect(retirement).not.toHaveAttribute('aria-invalid');
});

test('제출 시 첫 오류 필드에 포커스를 두고, 나이 오류를 고친 뒤 다시 제출하면 계산한다', () => {
  render(<QuickDiagnosisPage />);
  fillValidExceptAges('50', '40');
  submit();
  const retirement = screen.getByRole('textbox', { name: '희망 은퇴 나이' });
  expect(document.activeElement).toBe(retirement);
  fireEvent.change(screen.getByRole('textbox', { name: '현재 나이' }), { target: { value: '39' } });
  submit();
  expect(screen.getByRole('region', { name: '빠른 진단 결과' })).toBeInTheDocument();
});
