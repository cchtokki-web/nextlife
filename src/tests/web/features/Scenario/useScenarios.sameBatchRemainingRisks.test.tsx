import { test, expect, vi, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import type { RenderHookResult } from '@testing-library/react';
import { StrictMode } from 'react';
import type { SimulationParams } from '@/core/entities/types';

const sessionState: { data: { user: { id: string } }; status: string } = { data: { user: { id: 'user-1' } }, status: 'authenticated' };
vi.mock('next-auth/react', () => ({ useSession: () => sessionState, signOut: vi.fn() }));

// 실제 훅(useScenarios)은 그대로 쓰고, 암호화 경계만 결정적 mock으로 둔다.
// encode/decode는 평문 JSON 왕복이라 서버 행의 age(30/40/99)가 그대로 구분된다.
// B(40) 복호화 게이트: gateB가 promise이면 그 promise를, 아니면 즉시 복호화한다.
// 초기 로드 게이트를 풀고 재조회 게이트를 새로 걸 수 있게 한다.
let bGate: Promise<SimulationParams> | null = null;
function makeBGate() {
  let resolve!: (v: SimulationParams) => void;
  const promise = new Promise<SimulationParams>((r) => { resolve = r; });
  bGate = promise;
  return { resolve };
}
const decryptCalls: number[] = [];
vi.mock('@/core/utils/crypto', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/core/utils/crypto')>()),
  encryptData: async (p: SimulationParams) => encode(p),
  decryptData: async (p: { ciphertext: string }) => {
    const decoded = decode(p);
    decryptCalls.push(decoded.userProfile.currentAge);
    if (decoded.userProfile.currentAge === 40 && bGate) return bGate;
    return decoded;
  },
}));
import { useScenarios } from '@/web/features/Scenario/useScenarios';
import { initialParams } from '@/infrastructure/storage/localStore';

const withAge = (age: number) => { const p = structuredClone(initialParams); p.userProfile.currentAge = age; return p; };
const encode = (p: SimulationParams) => ({ isEncrypted: true, ciphertext: JSON.stringify(p), iv: 'y' });
const decode = (p: { ciphertext: string }): SimulationParams => JSON.parse(p.ciphertext);

type DraftShape = { scenarios: Array<{ id: string; data: SimulationParams }>; userId: string; sessionEpoch: number } | null;

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear(); decryptCalls.length = 0; bGate = null; sessionState.data = { user: { id: 'user-1' } }; sessionState.status = 'authenticated'; });

type HookResult = { result: { current: ReturnType<typeof useScenarios> } };
const unloadOf = (h: HookResult) => () => {
  const e = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(e);
  return e.defaultPrevented;
};
const draftOf = (h: HookResult, key: 'emptyServerUnsavedDraft' | 'readOnlyUnsavedDraft') =>
  ((h.result.current as unknown as Record<string, DraftShape>)[key] ?? null);

// ── (1) 같은 act: 편집 먼저, 즉시 handleRetryLoad ─────────────────────────────
// 기존 sameBatchUncommitted 테스트는 retry를 먼저 커밋시킨 뒤 편집을 시도해
// readOnly 게이트에서 거부되는(반대 순서) 경우만 고정한다. 이 파일은 그 반대
// 순서 — 편집 호출 시점의 클로저 readOnly가 아직 false라 수락된 뒤, 같은 act
// 안에서 retryCount만 올리는 경우 — 를 검증한다. GET은 deferred로 대기시켜
// 응답 시점이 편집 커밋 이후임을 결정적으로 고정한다.
function setupRetryDeferred() {
  localStorage.clear();
  localStorage.setItem('nextlife_e2ee_key_user-1', 'ABCDEF');
  const counts = { get: 0, post: 0, put: 0 };
  let getCalls = 0;
  let resolveSecond!: (v: Response) => void;
  const secondGet = new Promise<Response>((r) => { resolveSecond = r; });
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (url === '/api/scenarios' && method === 'GET') {
      counts.get += 1; getCalls += 1;
      if (getCalls <= 1) {
        return Promise.resolve({ ok: true, json: async () => ({ data: [{ id: 'A', name: 'A', isDefault: true, data: encode(withAge(30)) }], e2eeEnabled: true, securityKeyResetPending: false, lastActiveScenarioId: 'A' }) });
      }
      return secondGet;
    }
    if (url === '/api/scenarios' && method === 'POST') { counts.post += 1; return Promise.resolve({ ok: true, json: async () => ({ data: { id: 'created-1', name: '기본 시나리오', isDefault: true, data: encode(withAge(30)) } }) }); }
    if (method === 'PUT') { counts.put += 1; return Promise.resolve({ ok: true, json: async () => ({ success: true }) }); }
    return Promise.resolve({ ok: true, json: async () => ({ success: true }) });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { counts, getCalls: () => getCalls, resolveSecond };
}

async function setupLoadedA() {
  const server = setupRetryDeferred();
  const h = renderHook(() => useScenarios(), { wrapper: ({ children }) => <StrictMode>{children}</StrictMode> });
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  await waitFor(() => expect(h.result.current.scenarios).toHaveLength(1));
  expect(h.result.current.readOnly).toBe(false);
  expect(h.result.current.activeScenarioId).toBe('A');
  expect(h.result.current.scenarios[0].data.userProfile.currentAge).toBe(30);
  return { ...server, h, unload: unloadOf(h) };
}

// 단 하나의 act 안에서 편집 → 즉시 retry. act 종료 시점에 편집이 실제로
// 수락됐어야 한다(30이 아니라 99). retry를 먼저 커밋시킨 뒤 편집하면
// readOnly 게이트에서 거부돼 30으로 남는 것과 대비된다.
async function editThenRetryInOneAct(ctx: Awaited<ReturnType<typeof setupLoadedA>>) {
  const baseline = ctx.getCalls();
  const { post: post0, put: put0 } = ctx.counts;
  act(() => {
    ctx.h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 99 } }));
    ctx.h.result.current.handleRetryLoad();
  });
  // 같은 act 안에서 편집이 수락됐음은 dirty 경고(beforeunload)로 증명한다.
  // 이후 커밋된 렌더에서는 로딩 중이라 목록이 숨겨진다.
  expect(ctx.unload()).toBe(true);
  expect(ctx.h.result.current.isLoaded).toBe(false);
  expect(ctx.h.result.current.scenarios).toEqual([]);
  expect(ctx.h.result.current.activeScenarioId).toBeNull();
  // 로딩 중 편집 시도는 거부되고 쓰기가 늘지 않는다.
  act(() => { ctx.h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 55 } })); });
  expect(ctx.h.result.current.scenarios).toEqual([]);
  expect(ctx.unload()).toBe(true);
  expect(ctx.counts.post).toBe(post0);
  expect(ctx.counts.put).toBe(put0);
  await waitFor(() => expect(ctx.getCalls()).toBeGreaterThan(baseline));
}

async function resolveSecondGet(ctx: Awaited<ReturnType<typeof setupLoadedA>>, body: Record<string, unknown>) {
  await act(async () => {
    ctx.resolveSecond({ ok: true, json: async () => body } as Response);
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  });
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
}

test('(1) 같은 act 편집(99)→즉시 retry, pending 응답: 초안에 99 보존·경고 유지·기본 POST/PUT 금지', async () => {
  const ctx = await setupLoadedA();
  const { post: post0, put: put0 } = ctx.counts;
  await editThenRetryInOneAct(ctx);
  await resolveSecondGet(ctx, {
    data: [{ id: 'A', name: 'A', isDefault: true, data: encode(withAge(30)) }],
    e2eeEnabled: true, securityKeyResetPending: true, lastActiveScenarioId: 'A',
  });
  expect(ctx.h.result.current.readOnly).toBe(true);
  expect(ctx.h.result.current.scenarios).toHaveLength(0);
  const draft = draftOf(ctx.h, 'readOnlyUnsavedDraft');
  expect(draft?.userId).toBe('user-1');
  expect(draft?.scenarios.map(s => s.id)).toEqual(['A']);
  expect(draft?.scenarios[0].data.userProfile.currentAge).toBe(99);
  expect(ctx.unload()).toBe(true);
  expect(ctx.counts.post).toBe(post0);
  expect(ctx.counts.put).toBe(put0);
  ctx.h.unmount();
});

test('(1) 같은 act 편집(99)→즉시 retry, 빈 목록 응답: emptyServer 초안에 99 보존·경고 유지·기본 POST/PUT 금지', async () => {
  const ctx = await setupLoadedA();
  const { post: post0, put: put0 } = ctx.counts;
  await editThenRetryInOneAct(ctx);
  await resolveSecondGet(ctx, { data: [], e2eeEnabled: true, securityKeyResetPending: false, lastActiveScenarioId: 'A' });
  expect(ctx.h.result.current.scenarios).toHaveLength(0);
  const draft = draftOf(ctx.h, 'emptyServerUnsavedDraft');
  expect(draft?.userId).toBe('user-1');
  expect(draft?.scenarios.map(s => s.id)).toEqual(['A']);
  expect(draft?.scenarios[0].data.userProfile.currentAge).toBe(99);
  expect(ctx.unload()).toBe(true);
  expect(ctx.counts.post).toBe(post0);
  expect(ctx.counts.put).toBe(put0);
  ctx.h.unmount();
});

// ── (2) decryptAll 도중 편집 ─────────────────────────────────────────────────
// 초기 로드 중에는 scenarios/activeScenarioId가 아직 비어 있어 편집이
// 불가능하다(실측: activeScenarioId=null). 따라서 편집은 retry 전 writable
// 로드 완료 상태에서 수락·증명하고, 재조회(decryptAll 2차) 중에는 목록이
// 숨겨지고 편집이 거부됨을 단언한 뒤 B 복호화를 resolve한다.
test('(2) decryptAll(재조회): A 복호화 후 B 대기 중 이전 writable 상태의 A 편집(99)이 덮이지 않고 경고 유지', async () => {
  localStorage.clear();
  localStorage.setItem('nextlife_e2ee_key_user-1', 'ABCDEF');
  const counts = { get: 0, post: 0, put: 0 };
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (url === '/api/scenarios' && method === 'GET') {
      counts.get += 1;
      return Promise.resolve({ ok: true, json: async () => ({ data: [
        { id: 'A', name: 'A', isDefault: true, data: encode(withAge(30)) },
        { id: 'B', name: 'B', isDefault: false, data: encode(withAge(40)) },
      ], e2eeEnabled: true, securityKeyResetPending: false, lastActiveScenarioId: 'A' }) });
    }
    if (url === '/api/scenarios' && method === 'POST') { counts.post += 1; return Promise.resolve({ ok: true, json: async () => ({ success: true }) }); }
    if (method === 'PUT') { counts.put += 1; return Promise.resolve({ ok: true, json: async () => ({ success: true }) }); }
    return Promise.resolve({ ok: true, json: async () => ({ success: true }) });
  });
  vi.stubGlobal('fetch', fetchMock);
  const h = renderHook(() => useScenarios(), { wrapper: ({ children }) => <StrictMode>{children}</StrictMode> });
  // 초기 로드는 게이트 없이 완료시킨다(이전 writable 컨텍스트 확보).
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  await waitFor(() => expect(h.result.current.scenarios).toHaveLength(2));
  expect(h.result.current.readOnly).toBe(false);
  expect(h.result.current.activeScenarioId).toBe('A');
  expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(30);
  const getsBefore = counts.get;

  // retry 전 writable 세션에서 편집 수락을 먼저 증명한다.
  act(() => { h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 99 } })); });
  expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(99);
  expect(unloadOf(h)()).toBe(true);

  // 재조회: B 복호화를 게이트로 대기시킨다.
  const gate = makeBGate();
  act(() => { h.result.current.handleRetryLoad(); });
  await waitFor(() => expect(counts.get).toBeGreaterThan(getsBefore));
  // 재조회 decryptAll이 A(30)를 다시 복호화하고 B(40) 게이트에서 대기할 때까지.
  await waitFor(() => expect(decryptCalls.filter(a => a === 30).length).toBeGreaterThanOrEqual(2));
  await waitFor(() => expect(decryptCalls.filter(a => a === 40).length).toBeGreaterThanOrEqual(2));
  // 로딩 중에는 목록이 숨겨지고 편집은 거부되며, retry 전 편집의 경고는 유지된다.
  expect(h.result.current.isLoaded).toBe(false);
  expect(h.result.current.readOnly).toBe(false);
  expect(h.result.current.scenarios).toEqual([]);
  expect(h.result.current.activeScenarioId).toBeNull();
  act(() => { h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 55 } })); });
  expect(h.result.current.scenarios).toEqual([]);
  expect(unloadOf(h)()).toBe(true);
  expect(counts.post).toBe(0);
  expect(counts.put).toBe(0);

  // B 복호화 완료 → retry 전 수락된 편집(99)이 덮이지 않는다.
  bGate = null;
  await act(async () => { gate.resolve(withAge(40)); });
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(99);
  expect(h.result.current.scenarios.find(s => s.id === 'B')?.data.userProfile.currentAge).toBe(40);
  expect(unloadOf(h)()).toBe(true);
  expect(counts.post).toBe(0);
  expect(counts.put).toBe(0);
  h.unmount();
});

// ── (3) decryptAll dirty 캡처 후 B 대기 중 dirty→clean 되돌림 ────────────────
// A를 로드 시작값 X=30에서 Y=99로 편집해 retry한 뒤 B 복호화를 지연시킨다.
// 로딩 중 편집은 거부되므로, B 완료 후 로드된 writable 세션에서 A를 X=30으로
// 되돌리는 최종 편집을 증명한다. 최종 화면은 실제 마지막 편집 X여야 하며
// 캡처 당시의 옛 Y가 복원되면 안 된다.
// 서버값이 X와 같으면 clean으로 확정하고(경고·보존 차단 없음), 서버가 Z로
// 바뀌었으면 최신 로컬 X를 보존하고 PUT/분석 fail-closed(preserved ids)를 유지한다.
function setupDirtyToClean(serverAge: number) {
  localStorage.clear();
  localStorage.setItem('nextlife_e2ee_key_user-1', 'ABCDEF');
  const counts = { get: 0, post: 0, put: 0 };
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (url === '/api/scenarios' && method === 'GET') {
      counts.get += 1;
      const aAge = counts.get === 1 ? 30 : serverAge;
      return Promise.resolve({ ok: true, json: async () => ({ data: [
        { id: 'A', name: 'A', isDefault: true, data: encode(withAge(aAge)) },
        { id: 'B', name: 'B', isDefault: false, data: encode(withAge(40)) },
      ], e2eeEnabled: true, securityKeyResetPending: false, lastActiveScenarioId: 'A' }) });
    }
    if (url === '/api/scenarios' && method === 'POST') { counts.post += 1; return Promise.resolve({ ok: true, json: async () => ({ success: true }) }); }
    if (method === 'PUT') { counts.put += 1; return Promise.resolve({ ok: true, json: async () => ({ success: true }) }); }
    return Promise.resolve({ ok: true, json: async () => ({ success: true }) });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { counts };
}

async function loadThenEdit99ThenGate(h: RenderHookResult<ReturnType<typeof useScenarios>, void>) {
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  await waitFor(() => expect(h.result.current.scenarios).toHaveLength(2));
  expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(30);
  act(() => { h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 99 } })); });
  expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(99);
  const gate = makeBGate();
  act(() => { h.result.current.handleRetryLoad(); });
  return gate;
}

test('(3) dirty(99) 캡처 후 B 대기 중 X=30으로 되돌림, 서버도 X: 최종 X·경고 없음·보존 차단 없음', async () => {
  const { counts } = setupDirtyToClean(30);
  const h = renderHook(() => useScenarios(), { wrapper: ({ children }) => <StrictMode>{children}</StrictMode> });
  const gate = await loadThenEdit99ThenGate(h);
  // 재조회 decryptAll이 A를 처리하고 B(40) 게이트에서 대기할 때까지.
  await waitFor(() => expect(decryptCalls.filter(a => a === 30).length).toBeGreaterThanOrEqual(2));
  await waitFor(() => expect(decryptCalls.filter(a => a === 40).length).toBeGreaterThanOrEqual(2));
  // 로딩 중에는 목록이 숨겨지고 편집은 거부되며, retry 전 편집(99)의 경고는 유지된다.
  expect(h.result.current.isLoaded).toBe(false);
  expect(h.result.current.scenarios).toEqual([]);
  expect(h.result.current.activeScenarioId).toBeNull();
  act(() => { h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 55 } })); });
  expect(h.result.current.scenarios).toEqual([]);
  expect(unloadOf(h as never)()).toBe(true);
  expect(counts.post).toBe(0);
  expect(counts.put).toBe(0);
  bGate = null;
  await act(async () => { gate.resolve(withAge(40)); });
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  // retry 전 수락된 편집(99)이 보존된다.
  expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(99);
  // 로드 완료된 writable 세션에서 되돌림 수락을 증명한다.
  act(() => { h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 30 } })); });
  expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(30);
  expect(h.result.current.scenarios.find(s => s.id === 'B')?.data.userProfile.currentAge).toBe(40);
  // 되돌린 값이 서버 X와 같아도 preserved 표시가 지워지려면 재조회가 필요하다.
  // 로딩 중에는 숨김·편집 거부·쓰기 없음, resolve 후에는 clean으로 확정된다.
  act(() => { h.result.current.handleRetryLoad(); });
  expect(h.result.current.isLoaded).toBe(false);
  expect(h.result.current.scenarios).toEqual([]);
  act(() => { h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 55 } })); });
  expect(h.result.current.scenarios).toEqual([]);
  expect(counts.post).toBe(0);
  expect(counts.put).toBe(0);
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(30);
  expect(h.result.current.scenarios.find(s => s.id === 'B')?.data.userProfile.currentAge).toBe(40);
  expect(h.result.current.reloadPreservedUnsavedEdits).toBe(false);
  expect(h.result.current.reloadPreservedScenarioIds).toEqual([]);
  expect(unloadOf(h as never)()).toBe(false);
  expect(counts.post).toBe(0);
  expect(counts.put).toBe(0);
  h.unmount();
});

test('(3) dirty(99) 캡처 후 B 대기 중 X=30으로 되돌림, 서버 Z=77: 최종 로컬 X 보존·자동 덮기 금지·fail-closed', async () => {
  const { counts } = setupDirtyToClean(77);
  const h = renderHook(() => useScenarios(), { wrapper: ({ children }) => <StrictMode>{children}</StrictMode> });
  const gate = await loadThenEdit99ThenGate(h);
  // 재조회 decryptAll이 서버 A(77)를 복호화하고 B(40) 게이트에서 대기할 때까지.
  await waitFor(() => expect(decryptCalls).toContain(77));
  await waitFor(() => expect(decryptCalls.filter(a => a === 40).length).toBeGreaterThanOrEqual(2));
  // 로딩 중에는 목록이 숨겨지고 편집은 거부되며, retry 전 편집(99)의 경고는 유지된다.
  expect(h.result.current.isLoaded).toBe(false);
  expect(h.result.current.scenarios).toEqual([]);
  expect(h.result.current.activeScenarioId).toBeNull();
  act(() => { h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 55 } })); });
  expect(h.result.current.scenarios).toEqual([]);
  expect(unloadOf(h as never)()).toBe(true);
  expect(counts.post).toBe(0);
  expect(counts.put).toBe(0);
  bGate = null;
  await act(async () => { gate.resolve(withAge(40)); });
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  // retry 전 수락된 편집(99)이 보존된다.
  expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(99);
  // 로드 완료된 writable 세션에서 되돌림 수락을 증명한다.
  act(() => { h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 30 } })); });
  expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(30);
  // 서버 Z(77)나 캡처 당시 Y(99)가 아니라 실제 마지막 편집 X(30)가 남는다.
  expect(h.result.current.scenarios.find(s => s.id === 'B')?.data.userProfile.currentAge).toBe(40);
  // 충돌이 있으므로 PUT/분석 fail-closed 보존 상태와 경고가 유지된다.
  expect(h.result.current.reloadPreservedUnsavedEdits).toBe(true);
  expect(h.result.current.reloadPreservedScenarioIds).toEqual(['A']);
  expect(unloadOf(h as never)()).toBe(true);
  expect(counts.post).toBe(0);
  expect(counts.put).toBe(0);
  h.unmount();
});
