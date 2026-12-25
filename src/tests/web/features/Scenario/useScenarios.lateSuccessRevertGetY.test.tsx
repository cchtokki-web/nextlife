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

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear(); sessionState.data = { user: { id: 'user-1' } }; sessionState.status = 'authenticated'; });

function makeServer() {
  const stores = new Map<string, Map<string, SimulationParams>>([
    ['user-1', new Map([['A', withAge(30)], ['B', withAge(40)]])],
    ['user-2', new Map([['A', withAge(21)], ['B', withAge(22)]])],
  ]);
  const counts = { get: 0, post: 0, put: 0 };
  const putSettles: Settle[] = [];
  const getSettles: Settle[] = [];
  let deferNextGet = false;
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (url === '/api/scenarios' && method === 'GET') {
      counts.get += 1;
      const store = stores.get(sessionState.data.user.id)!;
      const body = {
        data: [...store].map(([id, data]) => ({ id, name: id, isDefault: id === 'A', data: encode(data) })),
        e2eeEnabled: true, securityKeyResetPending: false, lastActiveScenarioId: 'A',
      };
      if (deferNextGet) {
        deferNextGet = false;
        return new Promise<unknown>((resolve) => { getSettles.push({ resolve, reject: () => {} }); });
      }
      return Promise.resolve({ ok: true, json: async () => body });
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
  return { stores, counts, fetchMock, putSettles, getSettles, deferNextGet: () => { deferNextGet = true; } };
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
  const lastSavedBefore = h.result.current.lastSaved;
  const statusBefore = h.result.current.saveStatus;
  return { ...server, h, unload, savedA, lastSavedBefore, statusBefore };
}

test('되돌림 후 늦은 Y 성공과 지연 GET(Y)이 X 의도를 초안/로컬에서 보존하고 자동 쓰기를 금지한다', async () => {
  const ctx = await setupLoaded();
  // X(30) -> Y(99) PUT 발송
  vi.useFakeTimers();
  act(() => ctx.h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 99 } })));
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(ctx.putSettles).toHaveLength(1);
  expect(ctx.counts.put).toBe(1);
  // 화면을 X로 되돌림
  act(() => ctx.h.result.current.handleUpdateActiveParams(() => structuredClone(ctx.savedA)));
  expect(ctx.h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(30);
  vi.useRealTimers();
  // 재조회 시작: readOnly/context generation 전이, GET 지연
  ctx.deferNextGet();
  act(() => { ctx.h.result.current.handleRetryLoad(); });
  await waitFor(() => expect(ctx.h.result.current.readOnly).toBe(true));
  expect(ctx.getSettles).toHaveLength(1);
  // 로딩 중에는 목록이 숨겨지고, 되돌림(30)은 retry 전 writable 세션에서
  // 이미 수락·증명됐다(위 expect). 로딩 중 편집 시도는 거부된다.
  expect(ctx.h.result.current.isLoaded).toBe(false);
  expect(ctx.h.result.current.scenarios).toEqual([]);
  expect(ctx.h.result.current.activeScenarioId).toBeNull();
  act(() => ctx.h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 55 } })));
  expect(ctx.h.result.current.scenarios).toEqual([]);
  expect(ctx.counts.put).toBe(1);
  expect(ctx.counts.post).toBe(0);
  expect(ctx.unload()).toBe(true);
  // 기존 Y PUT이 늦게 성공한다. 성공 시점에 서버가 Y를 커밋했다고 가정한다.
  ctx.stores.get('user-1')!.set('A', withAge(99));
  await act(async () => { ctx.putSettles[0].resolve({ ok: true, json: async () => ({ success: true }) }); });
  await act(async () => { await new Promise(r => setTimeout(r, 50)); });
  // 낡은 성공은 UI/lastSaved를 오염시키지 않고, 위험표시는 reconciliation 전까지 유지한다.
  expect(ctx.h.result.current.saveStatus).not.toBe('success');
  expect(ctx.h.result.current.lastSaved).toBe(ctx.lastSavedBefore);
  expect(ctx.unload()).toBe(true);
  expect(ctx.counts.put).toBe(1);
  // 지연 GET 응답: 서버는 Y를 돌려준다.
  await act(async () => { ctx.getSettles[0].resolve({ ok: true, json: async () => ({ data: [...ctx.stores.get('user-1')!].map(([id, data]) => ({ id, name: id, isDefault: id === 'A', data: encode(data) })), e2eeEnabled: true, securityKeyResetPending: false, lastActiveScenarioId: 'A' }) }); });
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  // 최종 사용자 의도 X가 로컬에 보존되고, Y로 덮이지 않는다.
  expect(ctx.h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(30);
  expect(ctx.h.result.current.reloadPreservedScenarioIds).toContain('A');
  expect(ctx.h.result.current.saveStatus).not.toBe('success');
  expect(ctx.h.result.current.lastSaved).toBe(ctx.lastSavedBefore);
  expect(ctx.unload()).toBe(true);
  expect(ctx.counts.put).toBe(1);
  expect(ctx.counts.post).toBe(0);
  // 되돌림 후속 PUT·자동 PUT이 뒤늦게도 나가지 않는다.
  vi.useFakeTimers();
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  vi.useRealTimers();
  expect(ctx.counts.put).toBe(1);
  expect(ctx.counts.post).toBe(0);
  // 다른 계정으로 가면 낡은 위험/에폭 정보가 새 계정에 노출되지 않는다.
  sessionState.data = { user: { id: 'user-2' } };
  ctx.h.rerender();
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  expect(ctx.h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(21);
  expect(ctx.unload()).toBe(false);
  ctx.h.unmount();
}, 30000);
