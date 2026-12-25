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

// 독립 mock 서버: 훅과 분리된 store가 진실 원본이고, PUT body를 복호화해
// 관찰·기록한 뒤에만 store를 갱신한다. GET은 store 스냅샷을 응답한다.
interface DataPut { id: string; age: number; body: unknown }
function makeServer(initial: Record<string, number>) {
  const store = new Map<string, SimulationParams>(Object.entries(initial).map(([id, age]) => [id, withAge(age)]));
  const dataPuts: DataPut[] = [];
  const deferredGets: { resolve: (v: unknown) => void }[] = [];
  const deferNextGet = { current: false };
  const payload = () => ({ data: [...store].map(([id, data]) => ({ id, name: id, isDefault: id === 'A', data: encode(data) })), e2eeEnabled: true, securityKeyResetPending: false, lastActiveScenarioId: 'A' });
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    if (url === '/api/scenarios' && !init?.method) {
      if (!deferNextGet.current) return Promise.resolve({ ok: true, json: async () => payload() });
      deferNextGet.current = false;
      return new Promise(resolve => deferredGets.push({ resolve: (v: unknown) => resolve({ ok: true, json: async () => v as never }) }));
    }
    if (String(url).startsWith('/api/scenarios/') && init?.method === 'PUT') {
      const body = JSON.parse(String(init.body)) as { data?: { ciphertext: string } };
      if (body.data) {
        const id = String(url).split('/').pop()!;
        const data = decode(body.data);
        dataPuts.push({ id, age: data.userProfile.currentAge, body });
        store.set(id, structuredClone(data));
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    }
    return Promise.resolve({ ok: true, json: async () => ({ success: true }) });
  });
  return {
    store, dataPuts, deferredGets, deferNextGet, fetchMock,
    resolveNextGet: () => { const p = payload(); while (deferredGets.length) deferredGets.shift()!.resolve(p); },
    // 다른 기기의 독립 변경: 훅을 거치지 않고 서버 store만 바꾼다.
    changeServer: (id: string, age: number) => store.set(id, withAge(age)),
  };
}

async function setup() {
  localStorage.clear();
  localStorage.setItem('nextlife_e2ee_key_user-1', 'ABCDEF');
  const server = makeServer({ A: 30, B: 40 });
  vi.stubGlobal('fetch', server.fetchMock);
  const h = renderHook(() => useScenarios(), { wrapper: ({ children }) => <StrictMode>{children}</StrictMode> });
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  await waitFor(() => expect(h.result.current.scenarios).toHaveLength(2));
  vi.useFakeTimers();
  const unload = () => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; };
  const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
  return { h, server, unload, advance };
}

test('활성 dirty A가 재조회로 보존되면 시간 진행 시 Y로 PUT하지 않고 서버 Z와 로컬 Y를 모두 보존한다', async () => {
  const { h, server, unload, advance } = await setup();
  // 서버 X(30) → 로컬 dirty Y(99). 디바운스(1.5s) 전 재조회한다.
  act(() => h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 99 } })));
  expect(unload()).toBe(true);
  // 재조회 GET 지연 중 다른 기기가 서버를 Z(31)로 바꾼다.
  server.changeServer('A', 31);
  server.deferNextGet.current = true;
  act(() => { h.result.current.handleRetryLoad(); });
  expect(h.result.current.isLoaded).toBe(false);
  await act(async () => { server.resolveNextGet(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(h.result.current.isLoaded).toBe(true);
  // 로컬 Y 보존, 서버 Z는 화면에 덮지 않음, 보존 플래그·이탈 경고 유지.
  expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(99);
  expect(h.result.current.reloadPreservedUnsavedEdits).toBe(true);
  expect(unload()).toBe(true);
  // 시간 진행: 재조회 후 새로 예약된 autosave가 Y로 PUT하면 서버 Z가 사라진다.
  await advance(5000);
  expect(server.dataPuts).toHaveLength(0);
  expect(server.store.get('A')?.userProfile.currentAge).toBe(31);
  expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(99);
  expect(unload()).toBe(true);
  h.unmount();
});

test('비활성 A가 재조회로 보존되면 이후 A로 전환해도 시간 진행 시 PUT하지 않는다', async () => {
  const { h, server, unload, advance } = await setup();
  act(() => h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 99 } })));
  act(() => { h.result.current.setActiveScenarioId('B'); });
  await advance(5000);
  expect(server.dataPuts).toHaveLength(0);
  server.changeServer('A', 31);
  server.deferNextGet.current = true;
  act(() => { h.result.current.handleRetryLoad(); });
  await act(async () => { server.resolveNextGet(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(99);
  expect(h.result.current.reloadPreservedUnsavedEdits).toBe(true);
  expect(unload()).toBe(true);
  // 비활성 보존만으로는 PUT이 없어도, A로 돌아오는 순간 autosave가 발동할 수 있다.
  act(() => { h.result.current.setActiveScenarioId('A'); });
  await advance(5000);
  expect(server.dataPuts).toHaveLength(0);
  expect(server.store.get('A')?.userProfile.currentAge).toBe(31);
  expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(99);
  expect(unload()).toBe(true);
  h.unmount();
});

test('보존된 A의 분석 기록(setScenarioAnalyzed)은 서버에 쓰지 않는다', async () => {
  const { h, server, advance } = await setup();
  act(() => h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 99 } })));
  server.changeServer('A', 31);
  server.deferNextGet.current = true;
  act(() => { h.result.current.handleRetryLoad(); });
  await act(async () => { server.resolveNextGet(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  const putCalls = () => server.fetchMock.mock.calls.filter(([url, init]) => String(url).startsWith('/api/scenarios/') && init?.method === 'PUT');
  const before = putCalls().length;
  act(() => { h.result.current.setScenarioAnalyzed('A', true, h.result.current.scenarios.find(s => s.id === 'A')!.data); });
  await advance(100);
  expect(putCalls()).toHaveLength(before);
  expect(server.dataPuts).toHaveLength(0);
  h.unmount();
});

test('보존된 A에 직접 import해도 PUT하지 않고 로컬 보존값(99)을 유지한다', async () => {
  vi.spyOn(window, 'alert').mockImplementation(() => {});
  const { h, server } = await setup();
  act(() => h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 99 } })));
  server.changeServer('A', 31);
  server.deferNextGet.current = true;
  act(() => { h.result.current.handleRetryLoad(); });
  await act(async () => { server.resolveNextGet(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(h.result.current.reloadPreservedUnsavedEdits).toBe(true);
  let ok: boolean | undefined;
  await act(async () => { ok = await h.result.current.importScenarioData('A', withAge(77)); });
  expect(ok).toBe(false);
  expect(server.dataPuts).toHaveLength(0);
  expect(server.store.get('A')?.userProfile.currentAge).toBe(31);
  expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(99);
  h.unmount();
});

test('clean reload는 보존 차단 없이 서버값을 적용하고 이후 편집의 autosave가 동작한다', async () => {
  const { h, server, unload, advance } = await setup();
  server.changeServer('A', 31);
  server.deferNextGet.current = true;
  act(() => { h.result.current.handleRetryLoad(); });
  await act(async () => { server.resolveNextGet(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(31);
  expect(h.result.current.reloadPreservedUnsavedEdits).toBe(false);
  expect(unload()).toBe(false);
  act(() => h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 32 } })));
  await advance(2000);
  expect(server.dataPuts).toHaveLength(1);
  expect(server.dataPuts[0]).toMatchObject({ id: 'A', age: 32 });
  expect(server.store.get('A')?.userProfile.currentAge).toBe(32);
  h.unmount();
});
