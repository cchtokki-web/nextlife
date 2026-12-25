import { test, expect, vi, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import type { SimulationParams } from '@/core/entities/types';

// RED 실측 전용: 구현을 고치지 않고 현행 sessionKey(status 포함) epoch 전이가
// dirty를 어떻게 버리는지 / 누출하는지 측정한다. 가짜 stable identity로 고치지 않는다.
const sessionState: { data: { user: { id: string } } | null; status: string } = { data: { user: { id: 'user-1' } }, status: 'authenticated' };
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
type Mode = 'normal' | 'pending';
const stores = new Map<string, Map<string, SimulationParams>>([
  ['user-1', new Map([['A', withAge(30)], ['B', withAge(40)]])],
  ['user-2', new Map([['A', withAge(21)], ['B', withAge(22)]])],
]);
const serverState: { mode: Mode } = { mode: 'normal' };
const counts = { get: 0, post: 0, put: 0 };

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear(); counts.get = counts.post = counts.put = 0; serverState.mode = 'normal'; sessionState.data = { user: { id: 'user-1' } }; sessionState.status = 'authenticated'; });

async function setup() {
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (url === '/api/scenarios' && method === 'GET') {
      counts.get += 1;
      const store = stores.get(sessionState.data?.user.id ?? '') ?? new Map();
      return Promise.resolve({ ok: true, json: async () => ({ data: [...store].map(([id, data]) => ({ id, name: id, isDefault: id === 'A', data: encode(data) })), e2eeEnabled: true, securityKeyResetPending: serverState.mode === 'pending', lastActiveScenarioId: 'A' }) });
    }
    if (url === '/api/scenarios' && method === 'POST') { counts.post += 1; return Promise.resolve({ ok: true, json: async () => ({ data: { id: 'created-1', name: '기본', isDefault: true, data: encode(withAge(30)) } }) }); }
    if (method === 'PUT') { counts.put += 1; return Promise.resolve({ ok: true, json: async () => ({ success: true }) }); }
    return Promise.resolve({ ok: true, json: async () => ({ success: true }) });
  }));
  localStorage.clear();
  localStorage.setItem('nextlife_e2ee_key_user-1', 'ABCDEF');
  localStorage.setItem('nextlife_e2ee_key_user-2', 'ABCDEF');
  sessionState.data = { user: { id: 'user-1' } }; sessionState.status = 'authenticated';
  const h = renderHook(() => useScenarios(), { wrapper: ({ children }) => <StrictMode>{children}</StrictMode> });
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  await waitFor(() => expect(h.result.current.scenarios).toHaveLength(2));
  const unload = () => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; };
  const rerenderSession = (status: string, userId: string | null) => {
    act(() => { sessionState.status = status; sessionState.data = userId ? { user: { id: userId } } : null; h.rerender(); });
  };
  // 디바운스 전 dirty: A=99, 활성 B로 이동해 활성값에만 의존하지 않게 한다.
  const makeDirtyA = () => {
    vi.useFakeTimers();
    act(() => h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 99 } })));
    act(() => h.result.current.setActiveScenarioId('B'));
    expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(99);
    vi.useRealTimers();
  };
  const markerExposed = () => h.result.current.scenarios.some(s => s.data.userProfile.currentAge === 99)
    || h.result.current.readOnlyUnsavedDraft?.scenarios.some(s => s.data.userProfile.currentAge === 99)
    || h.result.current.readOnlyUnsavedDraftSnapshots.some(d => d.scenarios.some(s => s.data.userProfile.currentAge === 99))
    || h.result.current.authLoadingUnsavedDrafts.some(d => d.kind !== 'conflict' && d.scenarios.some(s => s.data.userProfile.currentAge === 99));
  return { h, unload, rerenderSession, makeDirtyA, markerExposed };
}

test('RED A dirty → loading(세션 A 유지) → authenticated A: 불확실 중 화면/PUT 차단, 이후 dirty 보존', async () => {
  const ctx = await setup(); ctx.makeDirtyA(); const puts = counts.put;
  ctx.rerenderSession('loading', 'user-1');
  // 불확실 구간: 편집 화면의 dirty 값은 노출되지 않아야 하고 PUT도 없어야 한다.
  expect(ctx.h.result.current.scenarios.some(s => s.data.userProfile.currentAge === 99)).toBe(false);
  expect(ctx.unload()).toBe(true);
  await act(async () => { await new Promise(r => setTimeout(r, 50)); });
  expect(counts.put).toBe(puts);
  ctx.rerenderSession('authenticated', 'user-1');
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  await waitFor(() => expect(ctx.h.result.current.scenarios).toHaveLength(2));
  expect(counts.put).toBe(puts);
  expect(ctx.markerExposed()).toBe(true);
  // 재인증 후에는 일반 scenarios(서버값)에 marker가 없고, 다운로드 전용
  // 격리 스냅샷에만 원 에폭 그대로 남아 있다(자동 복원/재스탬프 없음).
  expect(ctx.h.result.current.scenarios.some(s => s.data.userProfile.currentAge === 99)).toBe(false);
  expect(ctx.h.result.current.authLoadingUnsavedDrafts).toHaveLength(1);
  expect(ctx.h.result.current.authLoadingUnsavedDrafts[0].userId).toBe('user-1');
  ctx.h.unmount();
});

test('RED A dirty → loading → authenticated B: B 화면에 A dirty 누출 금지, PUT 금지', async () => {
  const ctx = await setup(); ctx.makeDirtyA(); const puts = counts.put;
  ctx.rerenderSession('loading', 'user-1');
  expect(ctx.unload()).toBe(true);
  ctx.rerenderSession('authenticated', 'user-2');
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  await waitFor(() => expect(ctx.h.result.current.scenarios).toHaveLength(2));
  expect(ctx.h.result.current.scenarios.map(s => s.data.userProfile.currentAge).sort()).toEqual([21, 22]);
  expect(ctx.markerExposed()).toBe(false);
  expect(ctx.h.result.current.authLoadingUnsavedDrafts).toEqual([]);
  expect(ctx.h.result.current.readOnlyUnsavedDraft?.userId).not.toBe('user-1');
  expect(counts.put).toBe(puts);
  ctx.h.unmount();
});

test('RED A dirty → logout → A 재로그인: dirty 유실 금지, 로그아웃 중 화면/PUT 차단', async () => {
  const ctx = await setup(); ctx.makeDirtyA(); const puts = counts.put;
  ctx.rerenderSession('unauthenticated', null);
  expect(ctx.h.result.current.scenarios.some(s => s.data.userProfile.currentAge === 99)).toBe(false);
  expect(counts.put).toBe(puts);
  ctx.rerenderSession('authenticated', 'user-1');
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  await waitFor(() => expect(ctx.h.result.current.scenarios).toHaveLength(2));
  expect(counts.put).toBe(puts);
  expect(ctx.markerExposed()).toBe(true);
  ctx.h.unmount();
});

test('RED A dirty → B → A: 중간 B에 누출 금지, 복귀 A에서 dirty 보존', async () => {
  const ctx = await setup(); ctx.makeDirtyA(); const puts = counts.put;
  ctx.rerenderSession('loading', 'user-1'); ctx.rerenderSession('authenticated', 'user-2');
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  await waitFor(() => expect(ctx.h.result.current.scenarios).toHaveLength(2));
  expect(ctx.markerExposed()).toBe(false);
  ctx.rerenderSession('loading', 'user-2'); ctx.rerenderSession('authenticated', 'user-1');
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  await waitFor(() => expect(ctx.h.result.current.scenarios).toHaveLength(2));
  expect(counts.put).toBe(puts);
  expect(ctx.markerExposed()).toBe(true);
  ctx.h.unmount();
});
