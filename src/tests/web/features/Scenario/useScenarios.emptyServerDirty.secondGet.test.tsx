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

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear(); sessionState.data = { user: { id: 'user-1' } }; sessionState.status = 'authenticated'; });

// 독립 mock 서버: 계정별 저장소를 직접 비워 "다른 기기에서 삭제"를 재현한다.
function makeServer() {
  const stores = new Map<string, Map<string, SimulationParams>>([
    ['user-1', new Map([['A', withAge(30)], ['B', withAge(40)]])],
    ['user-2', new Map([['A', withAge(21)], ['B', withAge(22)]])],
  ]);
  const counts = { get: 0, post: 0, put: 0 };
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (url === '/api/scenarios' && method === 'GET') {
      counts.get += 1;
      const store = stores.get(sessionState.data.user.id)!;
      return Promise.resolve({ ok: true, json: async () => ({ data: [...store].map(([id, data]) => ({ id, name: id, isDefault: id === 'A', data: encode(data) })), e2eeEnabled: true, securityKeyResetPending: false, lastActiveScenarioId: 'A' }) });
    }
    if (url === '/api/scenarios' && method === 'POST') {
      counts.post += 1;
      return Promise.resolve({ ok: true, json: async () => ({ data: { id: 'created-1', name: '기본 시나리오', isDefault: true, data: encode(withAge(30)) } }) });
    }
    if (method === 'PUT') { counts.put += 1; return Promise.resolve({ ok: true, json: async () => ({ success: true }) }); }
    return Promise.resolve({ ok: true, json: async () => ({ success: true }) });
  });
  return { stores, counts, fetchMock };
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
  return { ...server, h, unload, draft };
}

test('dirty A 후 같은 세션 재조회 GET이 빈 배열이면 POST 없이 Y를 세션 메모리 초안에 보존하고 경고한다', async () => {
  const { h, stores, counts, unload, draft } = await setupLoaded();
  vi.useFakeTimers();
  act(() => h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 99 } })));
  act(() => h.result.current.setActiveScenarioId('B'));
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(99);
  expect(unload()).toBe(true);
  const postsBefore = counts.post; const putsBefore = counts.put;
  // 다른 기기에서 전부 삭제: 서버 저장소를 비운 뒤 재조회.
  stores.get('user-1')!.clear();
  vi.useRealTimers();
  act(() => { h.result.current.handleRetryLoad(); });
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  expect(counts.post).toBe(postsBefore);
  expect(counts.put).toBe(putsBefore);
  // 로컬 편집 Y(99)가 기본 생성으로 대체되지 않고 별도 초안에 남는다. 깨끗한 B는 초안에 없다.
  expect(draft()?.userId).toBe('user-1');
  expect(draft()?.scenarios.map(s => s.id)).toEqual(['A']);
  expect(draft()?.scenarios[0].data.userProfile.currentAge).toBe(99);
  expect(h.result.current.scenarios).toHaveLength(0);
  expect(unload()).toBe(true);
  // 초안 시나리오에 대한 분석 기록 PUT도 만들지 않는다.
  act(() => { h.result.current.setScenarioAnalyzed('A', true, withAge(99)); });
  expect(counts.put).toBe(putsBefore);
  h.unmount();
});

test('clean empty GET은 정상 기본 생성 POST를 한다', async () => {
  const { h, stores, counts } = await setupLoaded();
  stores.get('user-1')!.clear();
  const postsBefore = counts.post;
  act(() => { h.result.current.handleRetryLoad(); });
  await waitFor(() => expect(counts.post).toBeGreaterThan(postsBefore));
  h.unmount();
});

test('빈 서버 초안은 A→B→A 전환 뒤 새 세션에 노출되지 않는다', async () => {
  const { h, stores, counts, unload, draft } = await setupLoaded();
  vi.useFakeTimers();
  act(() => h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 99 } })));
  act(() => h.result.current.setActiveScenarioId('B'));
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  stores.get('user-1')!.clear();
  vi.useRealTimers();
  act(() => { h.result.current.handleRetryLoad(); });
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  expect(draft()?.scenarios[0].data.userProfile.currentAge).toBe(99);
  const postsBeforeSwitch = counts.post; const putsBeforeSwitch = counts.put;
  // B로 전환: B의 A는 깨끗하다.
  sessionState.data = { user: { id: 'user-2' } };
  h.rerender();
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  expect(draft()).toBeNull();
  expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(21);
  expect(h.result.current.scenarios.find(s => s.id === 'B')?.data.userProfile.currentAge).toBe(22);
  // A로 복귀해도 이전 세션 초안이 되살아나지 않는다(서버는 여전히 비어 있음).
  sessionState.data = { user: { id: 'user-1' } };
  h.rerender();
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  expect(draft()).toBeNull();
  expect(h.result.current.scenarios).toHaveLength(0);
  // 격리된 99 초안이 실제로 존재하므로 beforeunload 경고는 유지될 수 있다(누출 아님).
  expect(unload()).toBe(true);
  expect(counts.post).toBe(postsBeforeSwitch);
  expect(counts.put).toBe(putsBeforeSwitch);
  expect(stores.get('user-2')!.get('A')?.userProfile.currentAge).toBe(21);
  expect(stores.get('user-1')!.size).toBe(0);
  h.unmount();
});

test('기존 빈 서버 초안이 있는 동일 세션 두 번째 빈 GET은 기본 POST/자동 PUT 없이 기존 초안을 유지한다', async () => {
  const { h, stores, counts, unload, draft } = await setupLoaded();
  vi.useFakeTimers();
  act(() => h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 99 } })));
  act(() => h.result.current.setActiveScenarioId('B'));
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  stores.get('user-1')!.clear();
  vi.useRealTimers();
  act(() => { h.result.current.handleRetryLoad(); });
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  expect(draft()?.scenarios[0].data.userProfile.currentAge).toBe(99);
  const getsBefore = counts.get; const postsBefore = counts.post; const putsBefore = counts.put;
  // scenarios가 비워져 dirty 집합이 사라진 상태에서도 기존 초안이 기본 생성을 막아야 한다.
  act(() => { h.result.current.handleRetryLoad(); });
  await waitFor(() => expect(counts.get).toBeGreaterThan(getsBefore));
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  expect(counts.post).toBe(postsBefore);
  expect(counts.put).toBe(putsBefore);
  expect(draft()?.userId).toBe('user-1');
  expect(draft()?.scenarios.map(s => s.id)).toEqual(['A']);
  expect(draft()?.scenarios[0].data.userProfile.currentAge).toBe(99);
  expect(h.result.current.scenarios).toHaveLength(0);
  expect(unload()).toBe(true);
  h.unmount();
});
