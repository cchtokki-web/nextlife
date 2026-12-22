import { fireEvent, render, screen } from '@testing-library/react';
import QuickDiagnosisPage from '@/app/quick-diagnosis/page';
import { expect, test, vi } from 'vitest';
import { SIMULATOR_PARAMS_KEY, SIMPLE_SIMULATOR_INPUT_KEY } from '@/infrastructure/storage/storageKeys';

function renderDiagnosis() {
  return render(<QuickDiagnosisPage />);
}

function fill(label: string, value: string) {
  fireEvent.change(screen.getByRole('textbox', { name: label }), { target: { value } });
}

function submit() {
  fireEvent.click(screen.getByRole('button', { name: '결과 보기' }));
}

test('다섯 입력으로 은퇴 시작 자산과 첫 목표 생활비 부족 시점을 계산한다', () => {
  renderDiagnosis();
  fill('현재 나이', '59');
  fill('희망 은퇴 나이', '60');
  fill('금융자산', '1200');
  fill('월 저축', '100');
  fill('희망 월 생활비', '100');
  submit();
  const result = screen.getByRole('region', { name: '빠른 진단 결과' });
  expect(result).toHaveTextContent('은퇴 시작 금융자산 24,000,000원');
  expect(result).toHaveTextContent('희망 월 생활비 1,000,000원');
  expect(result).toHaveTextContent('처음 생활비가 부족해지는 나이 62세');
  expect(result).toHaveTextContent('수익률·배당률·물가상승률은 각각 연 0%');
  expect(result).toHaveTextContent('국민연금·사적연금');
});

test.each([
  ['현재 나이', '59.5', '현재 나이는 1~85세 사이의 정수로 입력해 주세요.'],
  ['현재 나이', '', '현재 나이를 입력해 주세요.'],
  ['희망 은퇴 나이', '58', '희망 은퇴 나이는 현재 나이와 같거나 커야 합니다.'],
  ['희망 은퇴 나이', '86', '희망 은퇴 나이는 1~85세 사이의 정수로 입력해 주세요.'],
  ['금융자산', '', '금액을 입력해 주세요. 금액이 없으면 0을 입력하세요.'],
  ['월 저축', '-12', '0 이상 1조원 이하의 금액을 만원 단위 정수로 입력해 주세요.'],
  ['희망 월 생활비', '1e6', '0 이상 1조원 이하의 금액을 만원 단위 정수로 입력해 주세요.'],
  ['금융자산', '100000001', '0 이상 1조원 이하의 금액을 만원 단위 정수로 입력해 주세요.'],
])('%s에 %j를 입력하면 해당 필드를 안내하고 계산하지 않는다', (label, input, message) => {
  renderDiagnosis();
  fill('현재 나이', '59');
  fill('희망 은퇴 나이', '60');
  fill('금융자산', '0');
  fill('월 저축', '0');
  fill('희망 월 생활비', '0');
  fill(label, input);
  submit();
  expect(screen.getByRole('textbox', { name: label })).toHaveAccessibleDescription(new RegExp(message));
  expect(screen.queryByRole('region', { name: '빠른 진단 결과' })).not.toBeInTheDocument();
});

test('현재와 은퇴 나이가 같고 세 금액을 명시적으로 0으로 입력하면 계산한다', () => {
  renderDiagnosis();
  fill('현재 나이', '85');
  fill('희망 은퇴 나이', '85');
  fill('금융자산', '0');
  fill('월 저축', '0');
  fill('희망 월 생활비', '0');
  submit();
  const result = screen.getByRole('region', { name: '빠른 진단 결과' });
  expect(result).toHaveTextContent('희망 월 생활비 0원');
  expect(result).toHaveTextContent('85세까지 부족 없음');
});

test('개인정보 없이 예시를 선택하면 입력 및 예시 결과가 한 번에 표시된다', () => {
  renderDiagnosis();
  fireEvent.click(screen.getByRole('button', { name: '예시로 결과 보기' }));
  expect(screen.getByRole('textbox', { name: '금융자산' })).toHaveValue('20000');
  const result = screen.getByRole('region', { name: '빠른 진단 결과' });
  expect(result).toHaveTextContent('예시 금액은 권장값이 아닙니다.');
  expect(result).toHaveTextContent('은퇴 시작 금융자산 506,000,000원');
  expect(result).toHaveTextContent('처음 생활비가 부족해지는 나이 76세');
});

test('예시 입력을 수정하지 않고 재실행하면 예시라는 안내를 유지한다', () => {
  renderDiagnosis();
  fireEvent.click(screen.getByRole('button', { name: '예시로 결과 보기' }));
  submit();
  expect(screen.getByRole('region', { name: '빠른 진단 결과' })).toHaveTextContent('예시 금액은 권장값이 아닙니다.');
});

test('예시 입력을 수정해 다시 계산해도 저장된 계획을 읽거나 쓰지 않는다', () => {
  localStorage.setItem(SIMULATOR_PARAMS_KEY, 'existing-plan');
  localStorage.setItem(SIMPLE_SIMULATOR_INPUT_KEY, 'existing-landing-input');
  const storageGet = vi.spyOn(Storage.prototype, 'getItem');
  const storageSet = vi.spyOn(Storage.prototype, 'setItem');
  const fetchRequest = vi.spyOn(globalThis, 'fetch');
  try {
    const { unmount } = renderDiagnosis();
    fireEvent.click(screen.getByRole('button', { name: '예시로 결과 보기' }));
    fill('희망 월 생활비', '0');
    expect(screen.queryByRole('region', { name: '빠른 진단 결과' })).not.toBeInTheDocument();
    submit();
    const result = screen.getByRole('region', { name: '빠른 진단 결과' });
    expect(result).toHaveTextContent('희망 월 생활비 0원');
    expect(result).not.toHaveTextContent('예시 금액은 권장값이 아닙니다.');
    expect(screen.getByRole('link', { name: '상세 계획 열기' })).toHaveAttribute('href', '/simulator');
    unmount();
    renderDiagnosis();
    expect(screen.getByRole('textbox', { name: '현재 나이' })).toHaveValue('');
    expect(fetchRequest).not.toHaveBeenCalled();
    expect(storageGet).not.toHaveBeenCalled();
    expect(storageSet).not.toHaveBeenCalled();
  } finally {
    storageGet.mockRestore();
    storageSet.mockRestore();
    fetchRequest.mockRestore();
    const savedPlan = localStorage.getItem(SIMULATOR_PARAMS_KEY);
    const savedLanding = localStorage.getItem(SIMPLE_SIMULATOR_INPUT_KEY);
    localStorage.removeItem(SIMULATOR_PARAMS_KEY);
    localStorage.removeItem(SIMPLE_SIMULATOR_INPUT_KEY);
    expect(savedPlan).toBe('existing-plan');
    expect(savedLanding).toBe('existing-landing-input');
  }
});
