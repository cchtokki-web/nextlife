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
type Settle = { resolve: (v: unknown) => void; reject: (e?: unknown) => void };
const okPut = { ok: true, json: async () => ({ success: true }) };

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear(); sessionState.data = { user: { id: 'user-1' } }; sessionState.status = 'authenticated'; });

function makeServer() {
  const stores = new Map<string, Map<string, SimulationParams>>([
    ['user-1', new Map([['A', withAge(30)], ['B', withAge(40)]])],
    ['user-2', new Map([['A', withAge(21)], ['B', withAge(22)]])],
  ]);
  const state: { mode: 'normal' | 'missingA' } = { mode: 'normal' };
  const counts = { get: 0, post: 0, put: 0 };
  const putSettles: Settle[] = [];
  const getSettles: Settle[] = [];
  let deferNextGet = false;
  const listResponse = () => {
    const store = stores.get(sessionState.data.user.id)!;
    const entries = state.mode === 'missingA' && sessionState.data.user.id === 'user-1'
      ? [...store].filter(([id]) => id !== 'A')
      : [...store];
    return { ok: true, json: async () => ({ data: entries.map(([id, data]) => ({ id, name: id, isDefault: id === 'A', data: encode(data) })), e2eeEnabled: true, securityKeyResetPending: false, lastActiveScenarioId: 'A' }) };
  };
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (url === '/api/scenarios' && method === 'GET') {
      counts.get += 1;
      if (deferNextGet) {
        deferNextGet = false;
        return new Promise<unknown>((resolve, reject) => { getSettles.push({ resolve, reject }); });
      }
      return Promise.resolve(listResponse());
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
  return { stores, counts, fetchMock, state, putSettles, getSettles, deferNextGet: () => { deferNextGet = true; }, listResponse };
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
  const savedA = structuredClone(h.result.current.scenarios.find(s => s.id === 'A')!.data);
  return { ...server, h, unload, savedA };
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

function expectMissingPreserved(ctx: Awaited<ReturnType<typeof setupLoaded>>, putsBefore: number, postsBefore: number) {
  expect(ctx.h.result.current.scenarios.find(s => s.id === 'B')?.data.userProfile.currentAge).toBe(40);
  expect(ctx.h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(30);
  expect(ctx.h.result.current.reloadPreservedScenarioIds).toContain('A');
  expect(ctx.counts.put).toBe(putsBefore);
  expect(ctx.counts.post).toBe(postsBefore);
  expect(ctx.unload()).toBe(true);
  // 누락 행 A를 정상 서버 행인 척 자동 PUT하거나 분석 기록 PUT을 만들지 않는다.
  act(() => { ctx.h.result.current.setScenarioAnalyzed('A', true, withAge(30)); });
  expect(ctx.counts.put).toBe(putsBefore);
}

test('Y PUT 진행 중 X로 되돌린 뒤 B만 반환하는 GET이면 X를 격리 보존하고 B를 정상 표시한다', async () => {
  const ctx = await setupLoaded();
  await sendYThenRevertToX(ctx);
  ctx.state.mode = 'missingA';
  const putsBefore = ctx.counts.put; const postsBefore = ctx.counts.post;
  act(() => { ctx.h.result.current.handleRetryLoad(); });
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  expectMissingPreserved(ctx, putsBefore, postsBefore);
  ctx.h.unmount();
});

test('응답이 유실돼 미확정이 된 뒤 B만 반환하는 GET이면 X를 격리 보존한다', async () => {
  const ctx = await setupLoaded();
  await sendYThenRevertToX(ctx);
  await act(async () => { ctx.putSettles[0].reject(new Error('response lost')); });
  ctx.state.mode = 'missingA';
  const putsBefore = ctx.counts.put; const postsBefore = ctx.counts.post;
  act(() => { ctx.h.result.current.handleRetryLoad(); });
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  expectMissingPreserved(ctx, putsBefore, postsBefore);
  vi.useFakeTimers();
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  vi.useRealTimers();
  expect(ctx.counts.put).toBe(putsBefore);
  expect(ctx.counts.post).toBe(postsBefore);
  ctx.h.unmount();
});

test('B만 반환하는 GET 뒤 Y PUT이 늦게 성공해도 X를 덮지 않고 새 PUT을 만들지 않는다', async () => {
  const ctx = await setupLoaded();
  await sendYThenRevertToX(ctx);
  ctx.state.mode = 'missingA';
  act(() => { ctx.h.result.current.handleRetryLoad(); });
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  expectMissingPreserved(ctx, 1, 0);
  await act(async () => { ctx.putSettles[0].resolve(okPut); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
  expect(ctx.h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(30);
  expect(ctx.h.result.current.scenarios.find(s => s.id === 'B')?.data.userProfile.currentAge).toBe(40);
  expect(ctx.counts.put).toBe(1);
  expect(ctx.unload()).toBe(true);
  vi.useFakeTimers();
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  vi.useRealTimers();
  expect(ctx.counts.put).toBe(1);
  ctx.h.unmount();
});

test('stale-success 토큰이 GET 시점에 이미 있어도 B만 반환하면 X를 격리 보존한다', async () => {
  const ctx = await setupLoaded();
  await sendYThenRevertToX(ctx);
  // 재조회로 readOnly/generation 전이 후 GET이 지연되는 동안 Y PUT이
  // 늦게 성공하면 staleSuccessful 토큰으로 남는다(서버 쓰기는 일어날 수 있음).
  ctx.deferNextGet();
  act(() => { ctx.h.result.current.handleRetryLoad(); });
  await waitFor(() => expect(ctx.h.result.current.readOnly).toBe(true));
  await act(async () => { ctx.putSettles[0].resolve(okPut); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
  ctx.state.mode = 'missingA';
  await act(async () => { ctx.getSettles[0].resolve(ctx.listResponse()); });
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  expectMissingPreserved(ctx, 1, 0);
  ctx.h.unmount();
});

test('누락 행 보존은 A→B→A 전환 뒤 새 세션에 노출되지 않는다', async () => {
  const ctx = await setupLoaded();
  await sendYThenRevertToX(ctx);
  await act(async () => { ctx.putSettles[0].reject(new Error('response lost')); });
  ctx.state.mode = 'missingA';
  act(() => { ctx.h.result.current.handleRetryLoad(); });
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  expect(ctx.h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(30);
  sessionState.data = { user: { id: 'user-2' } };
  ctx.h.rerender();
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  expect(ctx.h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(21);
  expect(ctx.h.result.current.reloadPreservedScenarioIds).toEqual([]);
  expect(ctx.unload()).toBe(false);
  sessionState.data = { user: { id: 'user-1' } };
  ctx.h.rerender();
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  expect(ctx.h.result.current.scenarios.find(s => s.id === 'A')).toBeUndefined();
  expect(ctx.h.result.current.reloadPreservedScenarioIds).toEqual([]);
  expect(ctx.unload()).toBe(false);
  ctx.h.unmount();
});

test('위험 토큰 없는 깨끗한 누락 행은 유령 시나리오로 보존하지 않는다', async () => {
  const ctx = await setupLoaded();
  ctx.state.mode = 'missingA';
  act(() => { ctx.h.result.current.handleRetryLoad(); });
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  expect(ctx.h.result.current.scenarios.map(s => s.id)).toEqual(['B']);
  expect(ctx.h.result.current.reloadPreservedScenarioIds).toEqual([]);
  expect(ctx.unload()).toBe(false);
  ctx.h.unmount();
});
