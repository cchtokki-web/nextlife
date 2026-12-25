import { test, expect, vi, afterEach, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import type { RenderHookResult } from '@testing-library/react';
import { StrictMode } from 'react';
import type { SimulationParams } from '@/core/entities/types';

const sessionState: { data: { user: { id: string } }; status: string } = { data: { user: { id: 'user-1' } }, status: 'authenticated' };
vi.mock('next-auth/react', () => ({ useSession: () => sessionState, signOut: vi.fn() }));

// B 계정의 유일 행(나이 22) 복호화만 게이트로 지연시킨다. A(30)는 즉시 복호화.
let gateB: Promise<SimulationParams> | null = null;
let resolveGateB: ((v: SimulationParams) => void) | null = null;
const decryptCalls: number[] = [];
vi.mock('@/core/utils/crypto', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/core/utils/crypto')>()),
  encryptData: async (p: SimulationParams) => encode(p),
  decryptData: async (p: { ciphertext: string }) => {
    const decoded = decode(p);
    decryptCalls.push(decoded.userProfile.currentAge);
    if (decoded.userProfile.currentAge === 22 && gateB) return gateB;
    return decoded;
  },
}));
import { useScenarios } from '@/web/features/Scenario/useScenarios';
import { initialParams } from '@/infrastructure/storage/localStore';

const MARKER = 999;
const withAge = (age: number) => { const p = structuredClone(initialParams); p.userProfile.currentAge = age; return p; };
const encode = (p: SimulationParams) => ({ isEncrypted: true, ciphertext: JSON.stringify(p), iv: 'y' });
const decode = (p: { ciphertext: string }): SimulationParams => JSON.parse(p.ciphertext);

const stores = new Map<string, Map<string, SimulationParams>>([
  ['user-1', new Map([['A', withAge(30)]])],
  ['user-2', new Map([['B', withAge(22)]])],
]);
const counts = { get: 0, post: 0, put: 0, delete: 0 };
const putBodies: string[] = [];
const fetchMock = vi.fn((url: string, init?: RequestInit) => {
  const method = init?.method ?? 'GET';
  if (url === '/api/scenarios' && method === 'GET') {
    counts.get += 1;
    const store = stores.get(sessionState.data.user.id)!;
    return Promise.resolve({ ok: true, json: async () => ({ data: [...store].map(([id, data]) => ({ id, name: id, isDefault: id === 'A', data: encode(data) })), e2eeEnabled: true, securityKeyResetPending: false, lastActiveScenarioId: [...store.keys()][0] ?? null }) });
  }
  if (url === '/api/scenarios' && method === 'POST') { counts.post += 1; return Promise.resolve({ ok: true, json: async () => ({ data: { id: 'created-1', name: '기본 시나리오', isDefault: true, data: encode(withAge(30)) } }) }); }
  if (method === 'PUT') { counts.put += 1; putBodies.push(String(init?.body ?? '')); return Promise.resolve({ ok: true, json: async () => ({ success: true }) }); }
  if (method === 'DELETE') { counts.delete += 1; return Promise.resolve({ ok: true, json: async () => ({ success: true }) }); }
  return Promise.resolve({ ok: true, json: async () => ({ success: true }) });
});

const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  localStorage.clear();
  localStorage.setItem('nextlife_e2ee_key_user-1', 'ABCDEF');
  localStorage.setItem('nextlife_e2ee_key_user-2', 'ABCDEF');
  stores.get('user-1')!.set('A', withAge(30));
  stores.get('user-1')!.delete('B');
  stores.get('user-2')!.clear();
  stores.get('user-2')!.set('B', withAge(22));
  counts.get = 0; counts.post = 0; counts.put = 0; counts.delete = 0; putBodies.length = 0;
  decryptCalls.length = 0; gateB = null; resolveGateB = null;
  sessionState.data = { user: { id: 'user-1' } }; sessionState.status = 'authenticated';
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear(); gateB = null; resolveGateB = null; });

function unloadOf(_h: RenderHookResult<ReturnType<typeof useScenarios>, void>) {
  return () => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; };
}
function drafts(h: RenderHookResult<ReturnType<typeof useScenarios>, void>) {
  const c = h.result.current as unknown as Record<string, unknown>;
  return { empty: c.emptyServerUnsavedDraft ?? null, readOnly: c.readOnlyUnsavedDraft ?? null };
}
function assertMarkerAbsent(h: RenderHookResult<ReturnType<typeof useScenarios>, void>) {
  expect(h.result.current.scenarios.map(s => s.id)).not.toContain('A');
  expect(JSON.stringify(h.result.current.scenarios)).not.toContain(String(MARKER));
  expect(drafts(h)).toEqual({ empty: null, readOnly: null });
  expect(h.result.current.reloadPreservedUnsavedEdits).toBe(false);
  expect(h.result.current.reloadPreservedScenarioIds).toEqual([]);
  // 격리(quarantine)된 A 초안이 실제로 존재하므로 beforeunload 경고는 유지될 수 있다.
  // 경고 자체는 누출이 아니며, 아래 단언이 다른 계정 노출·쓰기·서버 오염을 막는다.
  expect(unloadOf(h)()).toBe(true);
  expect(counts.put).toBe(0);
  expect(counts.post).toBe(0);
  expect(counts.delete).toBe(0);
  expect(putBodies.join('')).not.toContain(String(MARKER));
  expect(errorSpy.mock.calls.map(c => JSON.stringify(c)).join('')).not.toContain(String(MARKER));
}
async function loadAAndEditMarker(h: RenderHookResult<ReturnType<typeof useScenarios>, void>) {
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  await waitFor(() => expect(h.result.current.scenarios).toHaveLength(1));
  expect(h.result.current.scenarios[0].data.userProfile.currentAge).toBe(30);
  vi.useFakeTimers();
  act(() => h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: MARKER } })));
  expect(h.result.current.scenarios[0].data.userProfile.currentAge).toBe(MARKER);
  expect(unloadOf(h)()).toBe(true);
  vi.useRealTimers();
}

test('A dirty 마커 후 B 전환: B GET 비어있지 않고 A id 없음, 지연 복호화 후에도 B에 A 마커 노출·PUT 없음', async () => {
  const h = renderHook(() => useScenarios(), { wrapper: ({ children }) => <StrictMode>{children}</StrictMode> });
  await loadAAndEditMarker(h);
  // B 복호화를 게이트로 막고 전환 타이밍을 강제한다.
  gateB = new Promise<SimulationParams>((r) => { resolveGateB = r; });
  act(() => { sessionState.data = { user: { id: 'user-2' } }; h.rerender(); });
  await waitFor(() => expect(decryptCalls).toContain(22));
  await act(async () => { resolveGateB!(withAge(22)); });
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  expect(h.result.current.scenarios).toHaveLength(1);
  expect(h.result.current.scenarios[0].id).toBe('B');
  expect(h.result.current.scenarios[0].data.userProfile.currentAge).toBe(22);
  assertMarkerAbsent(h);
  h.unmount();
});

test('A→B→A: B 복호화 게이트 대기 중 A 복귀, 낡은 B 콜백이 A 화면을 오염시키지 않음', async () => {
  const h = renderHook(() => useScenarios(), { wrapper: ({ children }) => <StrictMode>{children}</StrictMode> });
  await loadAAndEditMarker(h);
  gateB = new Promise<SimulationParams>((r) => { resolveGateB = r; });
  act(() => { sessionState.data = { user: { id: 'user-2' } }; h.rerender(); });
  await waitFor(() => expect(decryptCalls).toContain(22));
  // 게이트가 풀리기 전에 A로 복귀한다.
  act(() => { sessionState.data = { user: { id: 'user-1' } }; h.rerender(); });
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  expect(h.result.current.scenarios.map(s => s.id)).toEqual(['A']);
  expect(h.result.current.scenarios[0].data.userProfile.currentAge).toBe(30);
  // 낡은 B 콜백을 뒤늦게 해소해도 적용되지 않아야 한다.
  await act(async () => { resolveGateB!(withAge(22)); });
  await act(async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); });
  expect(h.result.current.scenarios.map(s => s.id)).toEqual(['A']);
  expect(JSON.stringify(h.result.current.scenarios)).not.toContain(String(MARKER));
  expect(h.result.current.reloadPreservedUnsavedEdits).toBe(false);
  expect(h.result.current.reloadPreservedScenarioIds).toEqual([]);
  // 격리된 A 초안이 존재하므로 경고 유지가 허용된다(누출 단언은 위/아래에서 유지).
  expect(unloadOf(h)()).toBe(true);
  expect(counts.put).toBe(0);
  expect(counts.post).toBe(0);
  expect(counts.delete).toBe(0);
  expect(putBodies.join('')).not.toContain(String(MARKER));
  h.unmount();
});

test('같은 계정 같은 세션: 서버에서 삭제된 dirty A는 재조회 시 보존되고 경고 유지, B는 정상', async () => {
  // user-1에 B(40)를 추가해 재조회 목록이 비어 있지 않게 한다.
  stores.get('user-1')!.set('B', withAge(40));
  const h = renderHook(() => useScenarios(), { wrapper: ({ children }) => <StrictMode>{children}</StrictMode> });
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  await waitFor(() => expect(h.result.current.scenarios).toHaveLength(2));
  vi.useFakeTimers();
  act(() => h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: MARKER } })));
  expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(MARKER);
  act(() => h.result.current.setActiveScenarioId('B'));
  vi.useRealTimers();
  // 다른 기기에서 A만 삭제.
  stores.get('user-1')!.delete('A');
  const putsBefore = counts.put;
  act(() => { h.result.current.handleRetryLoad(); });
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(MARKER);
  expect(h.result.current.scenarios.find(s => s.id === 'B')?.data.userProfile.currentAge).toBe(40);
  expect(h.result.current.reloadPreservedUnsavedEdits).toBe(true);
  expect(h.result.current.reloadPreservedScenarioIds).toContain('A');
  expect(unloadOf(h)()).toBe(true);
  expect(counts.put).toBe(putsBefore);
  h.unmount();
});
