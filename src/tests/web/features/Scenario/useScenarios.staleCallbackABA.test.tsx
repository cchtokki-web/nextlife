import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import type { RenderHookResult } from '@testing-library/react';
import type { SimulationParams } from '@/core/entities/types';

const sessionState: { data: { user: { id: string } } | null; status: string } = { data: { user: { id: 'user-a' } }, status: 'authenticated' };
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

const STORES = new Map<string, Map<string, SimulationParams>>([
  ['user-a', new Map([['A', withAge(89)], ['B', withAge(40)]])],
  ['user-b', new Map([['A', withAge(21)], ['B', withAge(22)]])],
]);
const counts = { get: 0, post: 0, put: 0, del: 0 };
let holdDelete = false;
let deleteResolve: ((v: unknown) => void) | null = null;

const fetchMock = vi.fn((url: string, init?: RequestInit) => {
  const method = init?.method ?? 'GET';
  if (url === '/api/scenarios' && method === 'GET') {
    counts.get += 1;
    const owner = sessionState.data?.user.id ?? '';
    const store = STORES.get(owner) ?? new Map();
    const payload = { data: [...store].map(([id, data]) => ({ id, name: `name-${id}-${data.userProfile.currentAge}`, isDefault: id === 'A', data: encode(data) })), e2eeEnabled: true, securityKeyResetPending: false, lastActiveScenarioId: 'A' };
    return Promise.resolve({ ok: true, json: async () => payload });
  }
  if (url === '/api/scenarios' && method === 'POST') { counts.post += 1; return Promise.resolve({ ok: true, json: async () => ({ data: { id: 'created-stale', name: 'stale', isDefault: false, data: encode(withAge(99)) } }) }); }
  if (method === 'PUT') { counts.put += 1; return Promise.resolve({ ok: true, json: async () => ({ success: true }) }); }
  if (method === 'DELETE') {
    counts.del += 1;
    if (holdDelete) return new Promise((resolve) => { deleteResolve = resolve; });
    return Promise.resolve({ ok: true, json: async () => ({ success: true }) });
  }
  return Promise.resolve({ ok: true, json: async () => ({ success: true }) });
});

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('alert', vi.fn());
  localStorage.clear();
  localStorage.setItem('nextlife_e2ee_key_user-a', 'KEYAAA');
  localStorage.setItem('nextlife_e2ee_key_user-b', 'KEYBBB');
  sessionState.data = { user: { id: 'user-a' } }; sessionState.status = 'authenticated';
  counts.get = counts.post = counts.put = counts.del = 0; holdDelete = false; deleteResolve = null;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear(); });

type HookResult = RenderHookResult<ReturnType<typeof useScenarios>, void>;

const storageSnapshot = () => Array.from({ length: localStorage.length }, (_, i) => [localStorage.key(i), localStorage.getItem(localStorage.key(i) ?? '') ?? ''] as const);

async function loadA(h: HookResult) {
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  await waitFor(() => expect(h.result.current.scenarios.map(s => s.data.userProfile.currentAge).sort((a, b) => a - b)).toEqual([40, 89]));
}
async function loadB(h: HookResult) {
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  await waitFor(() => expect(h.result.current.scenarios.map(s => s.data.userProfile.currentAge).sort((a, b) => a - b)).toEqual([21, 22]));
}
const switchTo = (h: HookResult, id: string) => act(() => { sessionState.data = { user: { id } }; sessionState.status = 'authenticated'; h.rerender(); });

async function setupABA() {
  const h = renderHook(() => useScenarios());
  await loadA(h);
  const stale = {
    setActiveScenarioId: h.result.current.setActiveScenarioId,
    handleUpdateActiveParams: h.result.current.handleUpdateActiveParams,
    setScenarioAnalyzed: h.result.current.setScenarioAnalyzed,
    toggleCompareScenario: h.result.current.toggleCompareScenario,
    handleRenameScenario: h.result.current.handleRenameScenario,
    handleDeleteScenario: h.result.current.handleDeleteScenario,
    handleCreateScenario: h.result.current.handleCreateScenario,
    handleDuplicateScenario: h.result.current.handleDuplicateScenario,
    handleUpdateScenarioData: h.result.current.handleUpdateScenarioData,
    importScenarioData: h.result.current.importScenarioData,
  };
  switchTo(h, 'user-b'); await loadB(h);
  switchTo(h, 'user-a'); await loadA(h);
  return { h, stale };
}

describe('A→B→A 오래된 콜백 (동일 id 재사용)', () => {
  test('원 A 렌더 콜백은 새 A 세션에서 PUT/POST/DELETE/localStorage/UI를 바꾸지 않는다', async () => {
    const { h, stale } = await setupABA();
    const before = {
      scenarios: JSON.stringify(h.result.current.scenarios),
      active: h.result.current.activeScenarioId,
      compare: [...h.result.current.compareScenarioIds],
      counts: { ...counts },
      storage: storageSnapshot(),
    };
    await act(async () => {
      stale.setActiveScenarioId('B');
      stale.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 999 } }));
      stale.setScenarioAnalyzed('A', true, withAge(999));
      stale.toggleCompareScenario('B');
      await stale.handleRenameScenario('B', 'STALE-NAME');
      await stale.handleDeleteScenario('B');
      await stale.handleCreateScenario('stale-created', withAge(99));
      await stale.handleDuplicateScenario('B');
      await stale.handleUpdateScenarioData('B', withAge(98));
      await stale.importScenarioData('B', withAge(97));
    });
    expect(JSON.stringify(h.result.current.scenarios)).toBe(before.scenarios);
    expect(h.result.current.activeScenarioId).toBe(before.active);
    expect(h.result.current.compareScenarioIds).toEqual(before.compare);
    expect(counts).toEqual(before.counts);
    expect(storageSnapshot()).toEqual(before.storage);
    h.unmount();
  });

  test('발송된 DELETE 응답이 A→B→A 뒤에 오면 새 A UI를 삭제하지 않는다', async () => {
    const h = renderHook(() => useScenarios());
    await loadA(h);
    holdDelete = true;
    let deletePromise: Promise<void> | undefined;
    act(() => { deletePromise = h.result.current.handleDeleteScenario('B'); });
    await waitFor(() => expect(counts.del).toBe(1));
    switchTo(h, 'user-b'); await loadB(h);
    switchTo(h, 'user-a'); await loadA(h);
    const countsBeforeResolve = { ...counts };
    await act(async () => { deleteResolve?.({ ok: true, json: async () => ({ success: true }) }); });
    await act(async () => { await deletePromise; });
    // 이미 발송된 DELETE는 서버 취소 불가 — 클라이언트는 응답의 UI 적용만 막는다.
    expect(counts).toEqual(countsBeforeResolve);
    expect(h.result.current.scenarios.map(s => s.id).sort()).toEqual(['A', 'B']);
    expect(h.result.current.scenarios.find(s => s.id === 'B')?.data.userProfile.currentAge).toBe(40);
    expect(h.result.current.activeScenarioId).toBe('A');
    expect(h.result.current.compareScenarioIds).toEqual([]);
    h.unmount();
  });

  test('정상 동일 세션 콜백은 계속 동작한다', async () => {
    const h = renderHook(() => useScenarios());
    await loadA(h);
    act(() => { h.result.current.setActiveScenarioId('B'); });
    expect(h.result.current.activeScenarioId).toBe('B');
    expect(localStorage.getItem('nextlife_active_scenario_user-a')).toBe('B');
    act(() => { h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 41 } })); });
    expect(h.result.current.activeParams.userProfile.currentAge).toBe(41);
    act(() => { h.result.current.toggleCompareScenario('A'); });
    expect(h.result.current.compareScenarioIds).toEqual(['A']);
    act(() => { h.result.current.setScenarioAnalyzed('B', true, withAge(41)); });
    expect(h.result.current.scenarios.find(s => s.id === 'B')?.analyzedAt).not.toBeNull();
    await act(async () => { await h.result.current.handleRenameScenario('B', 'renamed'); });
    expect(h.result.current.scenarios.find(s => s.id === 'B')?.name).toBe('renamed');
    h.unmount();
  });
});
