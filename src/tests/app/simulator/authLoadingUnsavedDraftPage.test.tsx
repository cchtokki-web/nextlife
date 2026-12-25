import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { initialParams } from '@/infrastructure/storage/localStore';

const state = vi.hoisted(() => ({
  loadError: null as string | null, readOnly: false, isLoaded: true,
  status: 'authenticated' as string,
  emptyServerUnsavedDraft: null as unknown, readOnlyUnsavedDraft: null as unknown,
  readOnlyUnsavedDraftSnapshots: [] as unknown[], conflictDraft: null as unknown,
  authLoadingUnsavedDrafts: [] as unknown[],
}));
vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: { id: 'user-a', email: 'a@b.c' } }, status: state.status }),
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
    authLoadingUnsavedDrafts: state.authLoadingUnsavedDrafts,
  }),
}));
window.matchMedia = window.matchMedia ?? ((query: string) => ({
  matches: false, media: query, onchange: null, addListener: () => {}, removeListener: () => {},
  addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
} as unknown as MediaQueryList));
import Home from '@/app/simulator/page';
import { ThemeProvider } from '@/web/components/providers/ThemeProvider';

function draft(userId: string, epoch: number, id: string) {
  return { scenarios: [{ id, name: '비밀마커', isDefault: true, data: initialParams, analyzedAt: null, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' }], userId, sessionEpoch: epoch };
}
const payloads = async () => Promise.all(
  (URL.createObjectURL as ReturnType<typeof vi.fn>).mock.calls
    .map((c) => (c[0] as Blob).text().then((t) => JSON.parse(t))));

beforeEach(() => {
  localStorage.clear();
  state.loadError = null; state.readOnly = false; state.isLoaded = true; state.status = 'authenticated';
  state.emptyServerUnsavedDraft = null; state.readOnlyUnsavedDraft = null; state.readOnlyUnsavedDraftSnapshots = [];
  state.conflictDraft = null; state.authLoadingUnsavedDrafts = [];
  Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:mock-draft'), revokeObjectURL: vi.fn() });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('page: auth-loading isolated drafts, one export per original sessionEpoch', () => {
  test('정상 경로: 서로 다른 원 에폭을 섞지 않고 에폭별 1개씩, 클릭 전 다운로드·마커 노출 없음, 경고 문구 포함', async () => {
    const e1a = draft('user-a', 1, 'al-1a'); const e1b = draft('user-a', 1, 'al-1b');
    const e3 = draft('user-a', 3, 'al-3');
    state.authLoadingUnsavedDrafts = [e1a, e1b, e3];
    render(<ThemeProvider><Home /></ThemeProvider>);
    const regions = await screen.findAllByRole('region', { name: /저장되지 않은 초안/ });
    expect(regions).toHaveLength(2);
    expect(screen.queryByText('비밀마커')).not.toBeInTheDocument();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(screen.getAllByText(/이 탭의 메모리에만 보존/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/자동으로\s*복원되지 않으며/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/암호화되지 않은 평문 JSON/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/다운로드 성공을 보장하지 않/).length).toBeGreaterThan(0);
    const user = userEvent.setup();
    for (const region of regions) await user.click(region.querySelector('button')!);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(2);
    expect(await payloads()).toContainEqual([e1a, e1b]);
    expect(await payloads()).toContainEqual([e3]);
  });

  test.each([
    ['loadError', { loadError: '불러오기 실패' }],
    ['readOnly', { readOnly: true }],
    ['conflict', { conflictDraft: { params: initialParams, userId: 'user-a', sessionEpoch: 1 } }],
    ['empty', { emptyServerUnsavedDraft: draft('user-a', 1, 'empty-only') }],
  ] as const)('%s 경로에서도 에폭별 내보내기가 도달한다', async (_name, patch) => {
    Object.assign(state, patch);
    state.authLoadingUnsavedDrafts = [draft('user-a', 2, 'al-path-2'), draft('user-a', 4, 'al-path-4')];
    render(<ThemeProvider><Home /></ThemeProvider>);
    const regions = await screen.findAllByRole('region', { name: /저장되지 않은 초안/ });
    // empty 경로는 기존 empty 초안 내보내기 1개 + auth-loading 에폭 2개
    expect(regions.length).toBe(_name === 'empty' ? 3 : 2);
    expect(screen.queryByText('비밀마커')).not.toBeInTheDocument();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  test('loading/unauthenticated/!isLoaded에서는 표시 금지', async () => {
    state.authLoadingUnsavedDrafts = [draft('user-a', 1, 'al-hidden')];
    state.status = 'loading';
    const { unmount } = render(<ThemeProvider><Home /></ThemeProvider>);
    expect(screen.queryByRole('region', { name: /저장되지 않은 초안/ })).not.toBeInTheDocument();
    unmount();
    state.status = 'unauthenticated';
    const second = render(<ThemeProvider><Home /></ThemeProvider>);
    expect(screen.queryByRole('region', { name: /저장되지 않은 초안/ })).not.toBeInTheDocument();
    second.unmount();
    state.status = 'authenticated'; state.isLoaded = false;
    render(<ThemeProvider><Home /></ThemeProvider>);
    expect(screen.queryByRole('region', { name: /저장되지 않은 초안/ })).not.toBeInTheDocument();
  });

  test('기존 readOnly 초안과 동일한 auth-loading 초안은 중복 출력하지 않는다', async () => {
    const shared = draft('user-a', 1, 'shared-1');
    const other = draft('user-a', 2, 'al-other');
    state.readOnlyUnsavedDraft = shared; state.readOnlyUnsavedDraftSnapshots = [shared];
    state.authLoadingUnsavedDrafts = [shared, other];
    render(<ThemeProvider><Home /></ThemeProvider>);
    const buttons = await screen.findAllByRole('button', { name: /초안 JSON.*다운로드/ });
    expect(buttons).toHaveLength(2); // readOnly(공유) + auth-loading epoch 2
    const user = userEvent.setup();
    for (const b of buttons) await user.click(b);
    const all = await payloads();
    expect(all).toContainEqual([shared]);
    expect(all).toContainEqual([other]);
    expect(all.filter((p) => JSON.stringify(p) === JSON.stringify([shared]))).toHaveLength(1);
  });
});
