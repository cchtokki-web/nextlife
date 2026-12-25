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
type DraftShape = { scenarios: Array<{ id: string; data: SimulationParams }>; userId: string; sessionEpoch: number } | null;
type Settle = { resolve: (v: unknown) => void; reject: (e?: unknown) => void };
const okPut = { ok: true, json: async () => ({ success: true }) };

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear(); sessionState.data = { user: { id: 'user-1' } }; sessionState.status = 'authenticated'; });

function makeServer() {
  const stores = new Map<string, Map<string, SimulationParams>>([
    ['user-1', new Map([['A', withAge(30)], ['B', withAge(40)]])],
    ['user-2', new Map([['A', withAge(21)], ['B', withAge(22)]])],
  ]);
  const state: { mode: 'normal' | 'empty' } = { mode: 'normal' };
  const counts = { get: 0, post: 0, put: 0 };
  const putSettles: Settle[] = [];
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (url === '/api/scenarios' && method === 'GET') {
      counts.get += 1;
      if (state.mode === 'empty') {
        return Promise.resolve({ ok: true, json: async () => ({ data: [], e2eeEnabled: true, securityKeyResetPending: false, lastActiveScenarioId: 'A' }) });
      }
      const store = stores.get(sessionState.data.user.id)!;
      return Promise.resolve({ ok: true, json: async () => ({ data: [...store].map(([id, data]) => ({ id, name: id, isDefault: id === 'A', data: encode(data) })), e2eeEnabled: true, securityKeyResetPending: false, lastActiveScenarioId: 'A' }) });
    }
    if (url === '/api/scenarios' && method === 'POST') {
      counts.post += 1;
      return Promise.resolve({ ok: true, json: async () => ({ data: { id: 'created-1', name: '기본 시나리오', isDefault: true, data: encode(withAge(30)) } }) });
    }
    if (String(url).startsWith('/api/scenarios/') && method === 'PUT') {
      counts.put += 1;
      return new Promise<unknown>((resolve, reject) => { putSettles.push({ resolve, reject }); });
    }
    return Promise.resolve({ ok: true, json: async () => ({ success: true }) });
  });
  return { stores, counts, fetchMock, state, putSettles };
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
  const draft = () => (h.result.current as unknown as { emptyServerUnsavedDraft?: DraftShape }).emptyServerUnsavedDraft ?? null;
  const savedA = structuredClone(h.result.current.scenarios.find(s => s.id === 'A')!.data);
  return { ...server, h, unload, draft, savedA };
}

// X(30) -> Y(99) PUT 발송 후 로컬을 X로 되돌린다. 값은 lastSaved와 같아진다.
async function sendYThenRevertToX(ctx: Awaited<ReturnType<typeof setupLoaded>>) {
  vi.useFakeTimers();
  act(() => ctx.h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 99 } })));
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(ctx.putSettles).toHaveLength(1);
  expect(ctx.counts.put).toBe(1);
  act(() => ctx.h.result.current.handleUpdateActiveParams(() => structuredClone(ctx.savedA)));
  expect(ctx.h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(30);
  vi.useRealTimers();
}

test('Y PUT 진행 중 X로 되돌린 뒤 같은 세션 빈 GET이면 X를 초안에 보존하고 POST/새 PUT을 금지한다', async () => {
  const ctx = await setupLoaded();
  await sendYThenRevertToX(ctx);
  ctx.state.mode = 'empty';
  const postsBefore = ctx.counts.post; const putsBefore = ctx.counts.put;
  act(() => { ctx.h.result.current.handleRetryLoad(); });
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  expect(ctx.h.result.current.scenarios).toHaveLength(0);
  expect(ctx.counts.post).toBe(postsBefore);
  expect(ctx.counts.put).toBe(putsBefore);
  expect(ctx.draft()?.userId).toBe('user-1');
  expect(ctx.draft()?.scenarios.map(s => s.id)).toEqual(['A']);
  expect(ctx.draft()?.scenarios[0].data.userProfile.currentAge).toBe(30);
  expect(ctx.unload()).toBe(true);
  // 응답 유실: Y PUT이 거부돼 미확정(sticky)이 된다. 초안·경고·PUT 금지는 유지된다.
  await act(async () => { ctx.putSettles[0].reject(new Error('response lost')); });
  expect(ctx.draft()?.scenarios[0].data.userProfile.currentAge).toBe(30);
  expect(ctx.unload()).toBe(true);
  vi.useFakeTimers();
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  vi.useRealTimers();
  expect(ctx.counts.put).toBe(putsBefore);
  expect(ctx.counts.post).toBe(postsBefore);
  // 두 번째 빈 GET도 기존 초안을 덮지 않고 유지한다.
  act(() => { ctx.h.result.current.handleRetryLoad(); });
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  expect(ctx.counts.post).toBe(postsBefore);
  expect(ctx.counts.put).toBe(putsBefore);
  expect(ctx.draft()?.scenarios.map(s => s.id)).toEqual(['A']);
  expect(ctx.draft()?.scenarios[0].data.userProfile.currentAge).toBe(30);
  expect(ctx.unload()).toBe(true);
  ctx.h.unmount();
});

test('빈 목록 초안은 A→B→A 뒤 새 세션에 노출되지 않는다', async () => {
  const ctx = await setupLoaded();
  await sendYThenRevertToX(ctx);
  ctx.state.mode = 'empty';
  act(() => { ctx.h.result.current.handleRetryLoad(); });
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  expect(ctx.draft()?.scenarios[0].data.userProfile.currentAge).toBe(30);
  await act(async () => { ctx.putSettles[0].reject(new Error('response lost')); });
  ctx.state.mode = 'normal';
  const postsBeforeSwitch = ctx.counts.post; const putsBeforeSwitch = ctx.counts.put;
  sessionState.data = { user: { id: 'user-2' } };
  ctx.h.rerender();
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  expect(ctx.draft()).toBeNull();
  expect(ctx.h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(21);
  expect(ctx.h.result.current.scenarios.find(s => s.id === 'B')?.data.userProfile.currentAge).toBe(22);
  // 격리된 초안이 실제로 존재하므로 beforeunload 경고는 유지될 수 있다(누출 아님).
  expect(ctx.unload()).toBe(true);
  sessionState.data = { user: { id: 'user-1' } };
  ctx.h.rerender();
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  expect(ctx.draft()).toBeNull();
  expect(ctx.h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(30);
  expect(ctx.unload()).toBe(true);
  expect(ctx.counts.post).toBe(postsBeforeSwitch);
  expect(ctx.counts.put).toBe(putsBeforeSwitch);
  expect(ctx.stores.get('user-2')!.get('A')?.userProfile.currentAge).toBe(21);
  expect(ctx.stores.get('user-1')!.get('A')?.userProfile.currentAge).toBe(30);
  ctx.h.unmount();
});

test('Y PUT이 늦게 성공해도 빈 목록 초안의 X를 덮지 않고 새 PUT을 만들지 않는다', async () => {
  const ctx = await setupLoaded();
  await sendYThenRevertToX(ctx);
  ctx.state.mode = 'empty';
  act(() => { ctx.h.result.current.handleRetryLoad(); });
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  expect(ctx.draft()?.scenarios[0].data.userProfile.currentAge).toBe(30);
  await act(async () => { ctx.putSettles[0].resolve(okPut); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
  expect(ctx.draft()?.scenarios[0].data.userProfile.currentAge).toBe(30);
  expect(ctx.counts.put).toBe(1);
  expect(ctx.unload()).toBe(true);
  ctx.h.unmount();
});
