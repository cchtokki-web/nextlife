import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { initialParams } from '@/infrastructure/storage/localStore';

vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: { id: 'user-a', email: 'a@b.c' } }, status: 'authenticated' }),
  signOut: vi.fn(),
}));

const handleRetryLoadWithConfirmation = vi.fn();
const conflictDraft = {
  userId: 'user-a',
  params: { ...initialParams, userProfile: { ...initialParams.userProfile, currentAge: 44 } },
  sessionEpoch: 1,
};

vi.mock('@/web/features/Scenario/useScenarios', () => ({
  useScenarios: () => ({
    scenarios: [],
    activeScenarioId: null,
    compareScenarioIds: [],
    setScenarioAnalyzed: vi.fn(),
    activeParams: initialParams,
    handleUpdateActiveParams: vi.fn(),
    isLoaded: true,
    needsKeyRestore: false,
    handleRestoreKey: vi.fn(),
    isSaving: false,
    saveStatus: 'idle',
    lastSaved: null,
    loadError: null,
    readOnly: false,
    handleRetryLoad: vi.fn(),
    conflictDraft,
    handleRetryLoadWithConfirmation,
    keyNotice: null,
    handleAcknowledgeKey: vi.fn(),
    handleRetrySendKey: vi.fn(),
    restoreError: null,
    restoreUnverifiable: false,
    handleResetAndReissueKey: vi.fn(),
    disarmUnsavedGuard: vi.fn(),
  }),
}));

window.matchMedia = window.matchMedia ?? ((query: string) => ({
  matches: false, media: query, onchange: null,
  addListener: () => {}, removeListener: () => {},
  addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
} as unknown as MediaQueryList));

import Home from '@/app/simulator/page';
import { ThemeProvider } from '@/web/components/providers/ThemeProvider';

beforeEach(() => {
  localStorage.clear();
  handleRetryLoadWithConfirmation.mockClear();
  Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:mock-draft'), revokeObjectURL: vi.fn() });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('simulator page: 409 conflictDraft recovery UI', () => {
  test('초안이 있으면 본문 상단에 안내와 다운로드·폐기 버튼이 보인다', async () => {
    render(<ThemeProvider><Home /></ThemeProvider>);
    expect(await screen.findByRole('region', { name: /보관된 초안/ })).toBeInTheDocument();
    expect(screen.getByText(/서버에 저장되지 않았/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /초안.*다운로드/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /초안 폐기/ })).toBeInTheDocument();
  });

  test('폐기 확인 취소 시 훅 콜백을 호출하지 않고, 승인 시 handleRetryLoadWithConfirmation(true)를 호출한다', async () => {
    const user = userEvent.setup();
    vi.stubGlobal('confirm', vi.fn(() => false));
    render(<ThemeProvider><Home /></ThemeProvider>);
    await user.click(await screen.findByRole('button', { name: /초안 폐기/ }));
    expect(handleRetryLoadWithConfirmation).not.toHaveBeenCalled();

    vi.mocked(window.confirm).mockReturnValue(true);
    await user.click(screen.getByRole('button', { name: /초안 폐기/ }));
    expect(handleRetryLoadWithConfirmation).toHaveBeenCalledTimes(1);
    expect(handleRetryLoadWithConfirmation).toHaveBeenCalledWith(true, conflictDraft);
  });
});
