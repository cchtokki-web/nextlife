import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { initialParams } from '@/infrastructure/storage/localStore';

const state = vi.hoisted(() => ({
  loadError: null as string | null,
  readOnly: false,
  isLoaded: true,
  conflictDraft: null as unknown,
  handleRetryLoadWithConfirmation: vi.fn(),
  handleRetryLoad: vi.fn(),
}));

vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: { id: 'user-a', email: 'a@b.c' } }, status: 'authenticated' }),
  signOut: vi.fn(),
}));

vi.mock('@/web/features/Scenario/useScenarios', () => ({
  useScenarios: () => ({
    scenarios: [],
    activeScenarioId: null,
    compareScenarioIds: [],
    setScenarioAnalyzed: vi.fn(),
    activeParams: initialParams,
    handleUpdateActiveParams: vi.fn(),
    isLoaded: state.isLoaded,
    needsKeyRestore: false,
    handleRestoreKey: vi.fn(),
    isSaving: false,
    saveStatus: 'idle',
    lastSaved: null,
    loadError: state.loadError,
    readOnly: state.readOnly,
    handleRetryLoad: state.handleRetryLoad,
    conflictDraft: state.conflictDraft,
    handleRetryLoadWithConfirmation: state.handleRetryLoadWithConfirmation,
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

const draft = {
  userId: 'user-a',
  params: { ...initialParams, userProfile: { ...initialParams.userProfile, currentAge: 44 } },
  sessionEpoch: 1,
};

beforeEach(() => {
  localStorage.clear();
  state.loadError = null;
  state.readOnly = false;
  state.isLoaded = true;
  state.conflictDraft = draft;
  state.handleRetryLoadWithConfirmation.mockClear();
  state.handleRetryLoad.mockClear();
  Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:mock-draft'), revokeObjectURL: vi.fn() });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('simulator page: conflictDraft in early-return screens', () => {
  test('loadError 화면에서도 초안 복구 UI가 보이고 다운로드·폐기가 동작한다', async () => {
    state.loadError = '불러오기 실패';
    const user = userEvent.setup();
    render(<ThemeProvider><Home /></ThemeProvider>);
    expect(await screen.findByRole('region', { name: /보관된 초안/ })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /초안.*다운로드/ }));
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    vi.stubGlobal('confirm', vi.fn(() => true));
    await user.click(screen.getByRole('button', { name: /초안 폐기/ }));
    expect(state.handleRetryLoadWithConfirmation).toHaveBeenCalledTimes(1);
    expect(state.handleRetryLoadWithConfirmation).toHaveBeenCalledWith(true, draft);
  });

  test('!isLoaded 화면에서도 초안 복구 UI가 보인다', async () => {
    state.isLoaded = false;
    render(<ThemeProvider><Home /></ThemeProvider>);
    expect(await screen.findByRole('region', { name: /보관된 초안/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /초안.*다운로드/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /초안 폐기/ })).toBeInTheDocument();
  });

  test('readOnly 화면에서도 초안 복구 UI가 보이고 다운로드·폐기가 동작한다', async () => {
    state.readOnly = true;
    const user = userEvent.setup();
    render(<ThemeProvider><Home /></ThemeProvider>);
    expect(await screen.findByRole('region', { name: /보관된 초안/ })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /초안.*다운로드/ }));
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    vi.stubGlobal('confirm', vi.fn(() => true));
    await user.click(screen.getByRole('button', { name: /초안 폐기/ }));
    expect(state.handleRetryLoadWithConfirmation).toHaveBeenCalledTimes(1);
    expect(state.handleRetryLoadWithConfirmation).toHaveBeenCalledWith(true, draft);
  });

  test('초안이 없으면 조기 화면에 복구 UI를 넣지 않는다', async () => {
    state.conflictDraft = null;
    state.readOnly = true;
    render(<ThemeProvider><Home /></ThemeProvider>);
    expect(await screen.findByText(/저장된 계획을 표시할 수 없습니다/)).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: /보관된 초안/ })).not.toBeInTheDocument();
  });
});
