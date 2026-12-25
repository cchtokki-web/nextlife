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

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear(); sessionState.data = { user: { id: 'user-1' } }; sessionState.status = 'authenticated'; });

function makeFetch(stores: Map<string, Map<string, SimulationParams>>) {
  const deferredGets: { resolve: (v: unknown) => void }[] = [];
  const deferNextGet = { current: false };
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    if (url === '/api/scenarios' && !init?.method) {
      const userId = sessionState.data.user.id;
      const store = stores.get(userId)!;
      const payload = () => ({ data: [...store].map(([id, data]) => ({ id, name: id, isDefault: id === 'A', data: encode(data) })), e2eeEnabled: true, securityKeyResetPending: false, lastActiveScenarioId: 'A' });
      // 초기 로드는 즉시 응답하고, 테스트가 deferNextGet을 켠 뒤의 재조회 GET만 지연시킨다.
      // (StrictMode 이중 마운트 횟수에 의존하지 않는다.)
      if (!deferNextGet.current) return Promise.resolve({ ok: true, json: async () => payload() });
      deferNextGet.current = false;
      return new Promise(resolve => deferredGets.push({ resolve: (v: unknown) => resolve({ ok: true, json: async () => (v as never) }) }));
    }
    return Promise.resolve({ ok: true, json: async () => ({ success: true }) });
  });
  return { fetchMock, deferredGets, deferNextGet, resolveNextGet: (storesArg: Map<string, Map<string, SimulationParams>>) => {
    const userId = sessionState.data.user.id; const store = storesArg.get(userId)!;
    const payload = { data: [...store].map(([id, data]) => ({ id, name: id, isDefault: id === 'A', data: encode(data) })), e2eeEnabled: true, securityKeyResetPending: false, lastActiveScenarioId: 'A' };
    while (deferredGets.length) deferredGets.shift()!.resolve(payload);
  } };
}

async function setupDirtyA() {
  localStorage.clear();
  localStorage.setItem('nextlife_e2ee_key_user-1', 'ABCDEF');
  localStorage.setItem('nextlife_e2ee_key_user-2', 'ABCDEF');
  const stores = new Map<string, Map<string, SimulationParams>>([
    ['user-1', new Map([['A', withAge(30)], ['B', withAge(40)]])],
    ['user-2', new Map([['A', withAge(21)], ['B', withAge(22)]])],
  ]);
  const { fetchMock, deferredGets, resolveNextGet, deferNextGet } = makeFetch(stores);
  vi.stubGlobal('fetch', fetchMock);
  const h = renderHook(() => useScenarios(), { wrapper: ({ children }) => <StrictMode>{children}</StrictMode> });
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  await waitFor(() => expect(h.result.current.scenarios).toHaveLength(2));
  vi.useFakeTimers();
  act(() => h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 99 } })));
  act(() => h.result.current.setActiveScenarioId('B'));
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(99);
  const unload = () => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; };
  return { h, stores, resolveNextGet, deferredGets, deferNextGet, unload, fetchMock };
}

test('미저장 A 편집 후 같은 계정 reload(GET 지연) 중에도 이탈 경고하고, 응답이 A를 덮지 않는다', async () => {
  const { h, stores, resolveNextGet, deferNextGet, unload } = await setupDirtyA();
  // 서버 쪽 B만 바뀌었다. A는 서버에 30으로 남아 있다.
  stores.get('user-1')!.set('B', withAge(41));
  deferNextGet.current = true;
  act(() => { h.result.current.handleRetryLoad(); });
  expect(h.result.current.isLoaded).toBe(false);
  // GET이 아직 응답 전: 같은 세션의 미저장 A는 보호되어야 한다.
  expect(unload()).toBe(true);
  await act(async () => { resolveNextGet(stores); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(h.result.current.isLoaded).toBe(true);
  // A의 미저장 편집은 보존되고, lastSaved는 서버값으로 거짓 갱신되지 않아 계속 dirty다.
  expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(99);
  // 깨끗한 B는 서버값으로 갱신된다.
  expect(h.result.current.scenarios.find(s => s.id === 'B')?.data.userProfile.currentAge).toBe(41);
  expect((h.result.current as unknown as { reloadPreservedUnsavedEdits?: boolean }).reloadPreservedUnsavedEdits).toBe(true);
  expect(unload()).toBe(true);
  h.unmount();
});

test('clean reload는 서버값을 그대로 적용하고 보존 경고를 내지 않는다', async () => {
  const { h, stores, deferredGets, resolveNextGet, deferNextGet, unload } = await setupDirtyA();
  // A 편집을 되돌려 clean 상태로 만든다(서버값 30과 일치).
  act(() => { h.result.current.setActiveScenarioId('A'); });
  act(() => { h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 30 } })); });
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(unload()).toBe(false);
  vi.useRealTimers();
  stores.get('user-1')!.set('A', withAge(31));
  deferNextGet.current = true;
  act(() => { h.result.current.handleRetryLoad(); });
  await waitFor(() => expect(deferredGets.length).toBeGreaterThan(0));
  await act(async () => { resolveNextGet(stores); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(31);
  expect((h.result.current as unknown as { reloadPreservedUnsavedEdits?: boolean }).reloadPreservedUnsavedEdits).toBe(false);
  expect(unload()).toBe(false);
  h.unmount();
});

test('다른 계정으로 전환하면 이전 계정의 미저장 편집이 새 계정에 노출되지 않는다', async () => {
  const { h, stores, deferredGets, resolveNextGet, deferNextGet } = await setupDirtyA();
  vi.useRealTimers();
  deferNextGet.current = true;
  sessionState.data = { user: { id: 'user-2' } };
  h.rerender();
  await waitFor(() => expect(deferredGets.length).toBeGreaterThan(0));
  await act(async () => { resolveNextGet(stores); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  await waitFor(() => expect(h.result.current.scenarios).toHaveLength(2));
  expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(21);
  expect(h.result.current.scenarios.find(s => s.id === 'B')?.data.userProfile.currentAge).toBe(22);
  expect(stores.get('user-1')!.get('A')?.userProfile.currentAge).toBe(30);
  h.unmount();
});
