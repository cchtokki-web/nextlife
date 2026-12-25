import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { initialParams } from '@/infrastructure/storage/localStore';

const state = vi.hoisted(() => ({
  loadError: null as string | null, readOnly: false, isLoaded: true,
  emptyServerUnsavedDraft: null as unknown, readOnlyUnsavedDraft: null as unknown,
  readOnlyUnsavedDraftSnapshots: [] as unknown[], conflictDraft: null as unknown,
}));
vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: { id: 'user-a', email: 'a@b.c' } }, status: 'authenticated' }),
  signOut: vi.fn(),
}));
vi.mock('@/web/features/Scenario/useScenarios', () => ({
  useScenarios: () => ({
    scenarios: [], activeScenarioId: null, compareScenarioIds: [], setScenarioAnalyzed: vi.fn(),
    activeParams: initialParams, handleUpdateActiveParams: vi.fn(), isLoaded: state.isLoaded,
    needsKeyRestore: false, handleRestoreKey: vi.fn(), isSaving: false, saveStatus: 'idle', lastSaved: null,
    loadError: state.loadError, readOnly: state.readOnly, handleRetryLoad: vi.fn(),
    conflictDraft: state.conflictDraft, handleRetryLoadWithConfirmation: vi.fn(),
    reloadPreservedUnsavedEdits: false, reloadPreservedScenarioIds: [],
    conflictReloadBlockedByUnsavedEdits: false, conflictReloadBlockedByInFlightSave: false, keyNotice: null,
    handleAcknowledgeKey: vi.fn(), handleRetrySendKey: vi.fn(), restoreError: null,
    restoreUnverifiable: false, handleResetAndReissueKey: vi.fn(), disarmUnsavedGuard: vi.fn(),
    emptyServerUnsavedDraft: state.emptyServerUnsavedDraft,
    readOnlyUnsavedDraft: state.readOnlyUnsavedDraft,
    readOnlyUnsavedDraftSnapshots: state.readOnlyUnsavedDraftSnapshots,
  }),
}));
window.matchMedia = window.matchMedia ?? ((query: string) => ({
  matches: false, media: query, onchange: null, addListener: () => {}, removeListener: () => {},
  addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
} as unknown as MediaQueryList));
import Home from '@/app/simulator/page';
import { ThemeProvider } from '@/web/components/providers/ThemeProvider';

function draft(userId: string, epoch: number, id: string) {
  return { scenarios: [{ id, name: '비밀이름', isDefault: true, data: initialParams, analyzedAt: null, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' }], userId, sessionEpoch: epoch };
}
beforeEach(() => {
  localStorage.clear();
  state.loadError = null; state.readOnly = false; state.isLoaded = true;
  state.emptyServerUnsavedDraft = null; state.readOnlyUnsavedDraft = null; state.readOnlyUnsavedDraftSnapshots = [];
  state.conflictDraft = null;
  Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:mock-draft'), revokeObjectURL: vi.fn() });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('page + mocked hook: unsaved draft JSON export reachability', () => {
  test('emptyServer 경로에서 내보내기가 도달하고 클릭 시에만 다운로드한다', async () => {
    state.emptyServerUnsavedDraft = draft('user-a', 1, 'empty-1');
    render(<ThemeProvider><Home /></ThemeProvider>);
    expect(await screen.findByRole('button', { name: /초안 JSON.*다운로드/ })).toBeInTheDocument();
    expect(screen.queryByText('비밀이름')).not.toBeInTheDocument();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    await userEvent.setup().click(screen.getByRole('button', { name: /초안 JSON.*다운로드/ }));
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    const blob = (URL.createObjectURL as ReturnType<typeof vi.fn>).mock.calls[0][0] as Blob;
    expect(JSON.parse(await blob.text())).toEqual([state.emptyServerUnsavedDraft]);
  });

  test('readOnly 경로에서 모든 스냅샷이 누락 없이 내보내진다', async () => {
    state.readOnly = true;
    const first = draft('user-a', 1, 'ro-1'); const second = draft('user-a', 1, 'ro-2');
    state.readOnlyUnsavedDraft = first; state.readOnlyUnsavedDraftSnapshots = [first, second];
    render(<ThemeProvider><Home /></ThemeProvider>);
    await userEvent.setup().click(await screen.findByRole('button', { name: /초안 JSON.*다운로드/ }));
    const blob = (URL.createObjectURL as ReturnType<typeof vi.fn>).mock.calls[0][0] as Blob;
    expect(JSON.parse(await blob.text())).toEqual([first, second]);
  });

  test('loadError 경로에서도 readOnly 초안 내보내기가 도달한다', async () => {
    state.loadError = '불러오기 실패';
    const only = draft('user-a', 1, 'le-1');
    state.readOnlyUnsavedDraft = only;
    render(<ThemeProvider><Home /></ThemeProvider>);
    expect(await screen.findByRole('button', { name: /초안 JSON.*다운로드/ })).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: /초안 JSON.*다운로드/ }));
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  });

  test('loadError 경로에서도 emptyServer 초안이 도달한다', async () => {
    state.loadError = '불러오기 실패';
    const only = draft('user-a', 1, 'le-empty');
    state.emptyServerUnsavedDraft = only;
    render(<ThemeProvider><Home /></ThemeProvider>);
    expect(await screen.findByRole('button', { name: /초안 JSON.*다운로드/ })).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: /초안 JSON.*다운로드/ }));
    const blob = (URL.createObjectURL as ReturnType<typeof vi.fn>).mock.calls[0][0] as Blob;
    expect(JSON.parse(await blob.text())).toEqual([only]);
  });

  test('readOnly 경로에서도 emptyServer 초안이 도달한다', async () => {
    state.readOnly = true;
    const only = draft('user-a', 1, 'ro-empty');
    state.emptyServerUnsavedDraft = only;
    render(<ThemeProvider><Home /></ThemeProvider>);
    expect(await screen.findByRole('button', { name: /초안 JSON.*다운로드/ })).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: /초안 JSON.*다운로드/ }));
    const blob = (URL.createObjectURL as ReturnType<typeof vi.fn>).mock.calls[0][0] as Blob;
    expect(JSON.parse(await blob.text())).toEqual([only]);
  });

  test('readOnly 경로에서 snapshot과 empty 모두 존재하면 각각 접근해 내보낸다', async () => {
    state.readOnly = true;
    const first = draft('user-a', 1, 'ro-1'); const second = draft('user-a', 1, 'ro-2');
    const emptyOnly = draft('user-a', 1, 'ro-empty');
    state.readOnlyUnsavedDraft = first; state.readOnlyUnsavedDraftSnapshots = [first, second];
    state.emptyServerUnsavedDraft = emptyOnly;
    render(<ThemeProvider><Home /></ThemeProvider>);
    const buttons = await screen.findAllByRole('button', { name: /초안 JSON.*다운로드/ });
    expect(buttons).toHaveLength(2);
    const regions = screen.getAllByRole('region', { name: /저장되지 않은 초안/ });
    expect(new Set(regions.map((r) => r.getAttribute('aria-labelledby'))).size).toBe(2);
    const user = userEvent.setup();
    await user.click(buttons[0]);
    await user.click(buttons[1]);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(2);
    const payloads = await Promise.all((URL.createObjectURL as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => (c[0] as Blob).text().then((t) => JSON.parse(t))));
    expect(payloads).toContainEqual([first, second]);
    expect(payloads).toContainEqual([emptyOnly]);
  });

  test('loadError+readOnly 경로에서도 snapshot과 empty 모두 존재하면 각각 접근한다', async () => {
    state.loadError = '불러오기 실패'; state.readOnly = true;
    const only = draft('user-a', 1, 'le-ro');
    const emptyOnly = draft('user-a', 1, 'le-empty');
    state.readOnlyUnsavedDraft = only; state.readOnlyUnsavedDraftSnapshots = [only];
    state.emptyServerUnsavedDraft = emptyOnly;
    render(<ThemeProvider><Home /></ThemeProvider>);
    const buttons = await screen.findAllByRole('button', { name: /초안 JSON.*다운로드/ });
    expect(buttons).toHaveLength(2);
  });

  test('정상 renderPage에서도 모든 readOnly 스냅샷을 한 번에 내보내고 민감정보를 노출하지 않는다', async () => {
    const first = draft('user-a', 1, 'normal-1'); const second = draft('user-a', 1, 'normal-2');
    state.readOnlyUnsavedDraft = first; state.readOnlyUnsavedDraftSnapshots = [first, second];
    render(<ThemeProvider><Home /></ThemeProvider>);
    const button = await screen.findByRole('button', { name: /초안 JSON.*다운로드/ });
    expect(screen.queryByText('비밀이름')).not.toBeInTheDocument();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    await userEvent.setup().click(button);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    const blob = (URL.createObjectURL as ReturnType<typeof vi.fn>).mock.calls[0][0] as Blob;
    expect(JSON.parse(await blob.text())).toEqual([first, second]);
  });

  test('conflictDraft 조기 반환에서도 스냅샷 내보내기가 conflict 복구 UI와 공존한다', async () => {
    state.conflictDraft = { params: initialParams, userId: 'user-a', sessionEpoch: 1 };
    const first = draft('user-a', 1, 'conf-1'); const second = draft('user-a', 1, 'conf-2');
    state.readOnlyUnsavedDraft = first; state.readOnlyUnsavedDraftSnapshots = [first, second];
    render(<ThemeProvider><Home /></ThemeProvider>);
    const exportRegion = await screen.findByRole('region', { name: /저장되지 않은 초안/ });
    expect(screen.getByRole('region', { name: /보관된 초안/ })).toBeInTheDocument();
    expect(screen.queryByText('비밀이름')).not.toBeInTheDocument();
    await userEvent.setup().click(within(exportRegion).getByRole('button', { name: /초안 JSON.*다운로드/ }));
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    const blob = (URL.createObjectURL as ReturnType<typeof vi.fn>).mock.calls[0][0] as Blob;
    expect(JSON.parse(await blob.text())).toEqual([first, second]);
  });

  test('emptyServerUnsavedDraft 조기 반환에서도 스냅샷과 empty 초안이 각각 내보내진다', async () => {
    const first = draft('user-a', 1, 'empty-path-1'); const second = draft('user-a', 1, 'empty-path-2');
    const emptyOnly = draft('user-a', 1, 'empty-path-empty');
    state.readOnlyUnsavedDraft = first; state.readOnlyUnsavedDraftSnapshots = [first, second];
    state.emptyServerUnsavedDraft = emptyOnly;
    render(<ThemeProvider><Home /></ThemeProvider>);
    const buttons = await screen.findAllByRole('button', { name: /초안 JSON.*다운로드/ });
    expect(buttons).toHaveLength(2);
    expect(screen.queryByText('비밀이름')).not.toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(buttons[0]);
    await user.click(buttons[1]);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(2);
    const payloads = await Promise.all((URL.createObjectURL as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => (c[0] as Blob).text().then((t) => JSON.parse(t))));
    expect(payloads).toContainEqual([first, second]);
    expect(payloads).toContainEqual([emptyOnly]);
  });
});
