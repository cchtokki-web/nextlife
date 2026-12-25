import { test, expect, vi, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import type { SimulationParams } from '@/core/entities/types';

const sessionState: { data: { user: { id: string } }; status: string } = { data: { user: { id: 'user-1' } }, status: 'authenticated' };
vi.mock('next-auth/react', () => ({ useSession: () => sessionState, signOut: vi.fn() }));
vi.mock('@/core/utils/crypto', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/core/utils/crypto')>()),
  encryptData: async (p: SimulationParams) => encode(p),
  decryptData: async (p: { ciphertext: string }) => decode(p),
}));
import { useScenarios } from '@/web/features/Scenario/useScenarios';
import { initialParams } from '@/infrastructure/storage/localStore';

const withAge = (age: number) => { const p = structuredClone(initialParams); p.userProfile.currentAge = age; return p; };
const encode = (p: SimulationParams) => ({ isEncrypted: true, ciphertext: JSON.stringify(p), iv: 'y' });
const decode = (p: { ciphertext: string }): SimulationParams => JSON.parse(p.ciphertext);
type Mode = 'normal' | 'pending' | 'unknown' | 'error';
type DraftShape = { scenarios: Array<{ id: string; data: SimulationParams }>; userId: string; sessionEpoch: number } | null;

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear(); sessionState.data = { user: { id: 'user-1' } }; sessionState.status = 'authenticated'; });

function makeServer() {
  const stores = new Map<string, Map<string, SimulationParams>>([
    ['user-1', new Map([['A', withAge(30)], ['B', withAge(40)]])],
    ['user-2', new Map([['A', withAge(21)], ['B', withAge(22)]])],
  ]);
  const state: { mode: Mode } = { mode: 'normal' };
  const counts = { get: 0, post: 0, put: 0 };
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (url === '/api/scenarios' && method === 'GET') {
      counts.get += 1;
      if (state.mode === 'error') return Promise.resolve({ ok: false, status: 500, json: async () => ({}) });
      const store = stores.get(sessionState.data.user.id)!;
      const body: Record<string, unknown> = {
        data: [...store].map(([id, data]) => ({ id, name: id, isDefault: id === 'A', data: encode(data) })),
        e2eeEnabled: true,
        lastActiveScenarioId: 'A',
      };
      if (state.mode === 'normal') body.securityKeyResetPending = false;
      if (state.mode === 'pending') body.securityKeyResetPending = true;
      // unknown: 필드 누락
      return Promise.resolve({ ok: true, json: async () => body });
    }
    if (url === '/api/scenarios' && method === 'POST') {
      counts.post += 1;
      return Promise.resolve({ ok: true, json: async () => ({ data: { id: 'created-1', name: '기본 시나리오', isDefault: true, data: encode(withAge(30)) } }) });
    }
    if (method === 'PUT') { counts.put += 1; return Promise.resolve({ ok: true, json: async () => ({ success: true }) }); }
    return Promise.resolve({ ok: true, json: async () => ({ success: true }) });
  });
  return { stores, counts, fetchMock, state };
}

async function setupLoaded() {
  localStorage.clear();
  localStorage.setItem('nextlife_e2ee_key_user-1', 'ABCDEF');
  localStorage.setItem('nextlife_e2ee_key_user-2', 'ABCDEF');
  const server = makeServer();
  vi.stubGlobal('fetch', server.fetchMock);
  const h = renderHook(() => useScenarios(), { wrapper: ({ children }) => <StrictMode>{children}</StrictMode> });
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  await waitFor(() => expect(h.result.current.scenarios).toHaveLength(2));
  const unload = () => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; };
  const draft = () => (h.result.current as unknown as { readOnlyUnsavedDraft?: DraftShape }).readOnlyUnsavedDraft ?? null;
  const makeDirtyA = () => {
    vi.useFakeTimers();
    act(() => h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 99 } })));
    act(() => h.result.current.setActiveScenarioId('B'));
    // 디바운스(1.5s) 전이면 PUT이 나가지 않아야 한다. 타이머를 돌리되 PUT을 막지
    // 않는 건 readOnly 전이 후 검사이므로, 여기서는 편집 커밋만 확인한다.
    expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(99);
    vi.useRealTimers();
  };
  return { ...server, h, unload, draft, makeDirtyA };
}

async function transitionWithMode(server: ReturnType<typeof makeServer>, h: { current: ReturnType<typeof useScenarios> }, mode: Mode) {
  server.state.mode = mode;
  if (mode === 'error') {
    vi.useFakeTimers();
    act(() => { h.current.handleRetryLoad(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    vi.useRealTimers();
  } else {
    act(() => { h.current.handleRetryLoad(); });
  }
  await waitFor(() => expect(h.current.isLoaded).toBe(true));
}

test.each(['pending', 'unknown', 'error'] as const)('dirty A 후 같은 세션 GET %s → readOnly, PUT 금지, 세션 초안 보존, unload 경고', async (mode) => {
  const ctx = await setupLoaded();
  ctx.makeDirtyA();
  const putsBefore = ctx.counts.put;
  const postsBefore = ctx.counts.post;
  await transitionWithMode(ctx, ctx.h.result, mode);
  expect(ctx.h.result.current.readOnly).toBe(true);
  // 편집 화면/상태에는 민감한 미저장 값을 표시하지 않는다.
  expect(ctx.h.result.current.scenarios).toHaveLength(0);
  expect(ctx.draft()?.userId).toBe('user-1');
  expect(ctx.draft()?.scenarios.map(s => s.id)).toEqual(['A']);
  expect(ctx.draft()?.scenarios[0].data.userProfile.currentAge).toBe(99);
  expect(ctx.unload()).toBe(true);
  // 디바운스가 readOnly에서 재발송하지 않는다.
  vi.useFakeTimers();
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  vi.useRealTimers();
  expect(ctx.counts.put).toBe(putsBefore);
  expect(ctx.counts.post).toBe(postsBefore);
  // readOnly에서 추가 편집도 PUT으로 이어지지 않는다.
  act(() => ctx.h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 55 } })));
  expect(ctx.draft()?.scenarios[0].data.userProfile.currentAge).toBe(99);
  ctx.h.unmount();
});

test('clean pending은 초안 없이 readOnly가 되고 unload 경고를 내지 않는다', async () => {
  const ctx = await setupLoaded();
  await transitionWithMode(ctx, ctx.h.result, 'pending');
  expect(ctx.h.result.current.readOnly).toBe(true);
  expect(ctx.h.result.current.scenarios).toHaveLength(0);
  expect(ctx.draft()).toBeNull();
  expect(ctx.unload()).toBe(false);
  ctx.h.unmount();
});

test('readOnly 초안은 A→B→A 뒤 새 세션에 노출되지 않는다', async () => {
  const ctx = await setupLoaded();
  ctx.makeDirtyA();
  await transitionWithMode(ctx, ctx.h.result, 'pending');
  expect(ctx.draft()?.scenarios[0].data.userProfile.currentAge).toBe(99);
  // pending 모드는 전역 목 상태라 B 계정도 읽기 전용이 된다. B의 정상 로드를
  // 검증하려면 모드를 정상으로 되돌린다(단언은 그대로 둔다).
  ctx.state.mode = 'normal';
  sessionState.data = { user: { id: 'user-2' } };
  ctx.h.rerender();
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  expect(ctx.draft()).toBeNull();
  expect(ctx.h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(21);
  sessionState.data = { user: { id: 'user-1' } };
  ctx.h.rerender();
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  expect(ctx.draft()).toBeNull();
  // A 복귀 시에도 readOnly 스냅샷은 격리 보존되므로 beforeunload 경고는 유지된다.
  // 경고만 유지되고 초안 내용·서버 값은 노출되지 않는다.
  expect(ctx.unload()).toBe(true);
  ctx.h.unmount();
});

test('기존 읽기전용 초안 A 보존 후 writable 새 dirty B를 다시 읽기전용으로 전환하면 두 스냅샷 모두 덮어쓰지 않고 격리 보존한다', async () => {
  const ctx = await setupLoaded();
  const snapshots = () => (ctx.h.result.current as unknown as { readOnlyUnsavedDraftSnapshots?: DraftShape[] }).readOnlyUnsavedDraftSnapshots ?? [];
  const nonNullSnapshots = () => {
    const all = snapshots();
    expect(all).not.toContain(null);
    return all.filter((s): s is NonNullable<DraftShape> => s !== null);
  };
  ctx.makeDirtyA();
  await transitionWithMode(ctx, ctx.h.result, 'pending');
  expect(ctx.draft()?.scenarios[0].data.userProfile.currentAge).toBe(99);
  expect(nonNullSnapshots().map(s => s.scenarios[0].data.userProfile.currentAge)).toEqual([99]);
  // 정상 writable 복귀: 서버 값을 표시하고 편집할 수 있어야 한다.
  await transitionWithMode(ctx, ctx.h.result, 'normal');
  expect(ctx.h.result.current.readOnly).toBe(false);
  expect(ctx.h.result.current.scenarios).toHaveLength(2);
  vi.useFakeTimers();
  act(() => ctx.h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 77 } })));
  act(() => ctx.h.result.current.setActiveScenarioId('B'));
  expect(ctx.h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(77);
  vi.useRealTimers();
  // 활성 전환의 선택 기록 PUT까지 포함한 기준 이후, 읽기전용 전이는 서버 쓰기를 하지 않아야 한다.
  const postsBefore = ctx.counts.post; const putsBefore = ctx.counts.put;
  await transitionWithMode(ctx, ctx.h.result, 'pending');
  expect(ctx.h.result.current.readOnly).toBe(true);
  expect(ctx.h.result.current.scenarios).toHaveLength(0);
  expect(ctx.counts.post).toBe(postsBefore);
  expect(ctx.counts.put).toBe(putsBefore);
  // 기존 초안은 덮어쓰지 않고, 새 dirty는 별도 스냅샷으로 격리한다.
  expect(ctx.draft()?.scenarios[0].data.userProfile.currentAge).toBe(99);
  expect(nonNullSnapshots().map(s => s.scenarios.map(x => x.id))).toEqual([['A'], ['A']]);
  expect(nonNullSnapshots().map(s => s.scenarios[0].data.userProfile.currentAge)).toEqual([99, 77]);
  expect(ctx.unload()).toBe(true);
  // 계정·세션 격리: B와 A 복귀(새 세션)에서는 이전 스냅샷이 노출되지 않는다.
  ctx.state.mode = 'normal';
  sessionState.data = { user: { id: 'user-2' } };
  ctx.h.rerender();
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  expect(ctx.draft()).toBeNull();
  expect(snapshots()).toEqual([]);
  expect(ctx.h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(21);
  expect(ctx.h.result.current.scenarios.find(s => s.id === 'B')?.data.userProfile.currentAge).toBe(22);
  // 격리된 99/77 초안이 실제로 존재하므로 beforeunload 경고는 유지될 수 있다(누출 아님).
  expect(ctx.unload()).toBe(true);
  sessionState.data = { user: { id: 'user-1' } };
  ctx.h.rerender();
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  expect(ctx.draft()).toBeNull();
  expect(snapshots()).toEqual([]);
  expect(ctx.h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(30);
  expect(ctx.h.result.current.scenarios.find(s => s.id === 'B')?.data.userProfile.currentAge).toBe(40);
  expect(JSON.stringify(ctx.h.result.current.scenarios)).not.toContain('"currentAge":99');
  expect(JSON.stringify(ctx.h.result.current.scenarios)).not.toContain('"currentAge":77');
  expect(ctx.unload()).toBe(true);
  ctx.h.unmount();
});
