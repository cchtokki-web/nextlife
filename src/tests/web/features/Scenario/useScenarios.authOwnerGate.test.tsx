import { test, expect, vi, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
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
// A marker: active scenario age 89 (unique). B ages 21/22.
const A_MARKER_AGE = 89;
const A_MARKER_NAME = 'marker-A-89';
const A_MARKER_ID = 'A';
const A_KEY = 'KEYAAA';
const B_KEY = 'KEYBBB';
const stores = new Map<string, Map<string, SimulationParams>>([
  ['user-a', new Map([[A_MARKER_ID, withAge(A_MARKER_AGE)], ['B', withAge(40)]])],
  ['user-b', new Map([['A', withAge(21)], ['B', withAge(22)]])],
]);
const counts = { get: 0, post: 0, put: 0, del: 0 };
const fetchDeferreds: Array<{ userId: string; resolve: (v: unknown) => void }> = [];
const requestLog: Array<{ method: string; url: string; body?: string }> = [];
let holdGetForUser: string | null = null;

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear(); counts.get = counts.post = counts.put = counts.del = 0; holdGetForUser = null; fetchDeferreds.length = 0; requestLog.length = 0; sessionState.data = { user: { id: 'user-a' } }; sessionState.status = 'authenticated'; });

async function setup() {
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    requestLog.push({ method, url, body: typeof init?.body === 'string' ? init.body : undefined });
    if (url === '/api/scenarios' && method === 'GET') {
      counts.get += 1;
      const ownerId = sessionState.data?.user.id ?? '';
      const store = stores.get(ownerId) ?? new Map();
      const payload = { data: [...store].map(([id, data]) => ({ id, name: `marker-${id}-${data.userProfile.currentAge}`, isDefault: id === 'A', data: encode(data) })), e2eeEnabled: true, securityKeyResetPending: false, lastActiveScenarioId: 'A' };
      if (holdGetForUser === ownerId) { holdGetForUser = null; return new Promise((resolve) => fetchDeferreds.push({ userId: ownerId, resolve: () => resolve({ ok: true, json: async () => payload }) })); }
      return Promise.resolve({ ok: true, json: async () => payload });
    }
    if (url === '/api/scenarios' && method === 'POST') { counts.post += 1; return Promise.resolve({ ok: true, json: async () => ({ data: { id: 'created-1', name: 'created', isDefault: true, data: encode(withAge(A_MARKER_AGE)) } }) }); }
    if (method === 'PUT') { counts.put += 1; return Promise.resolve({ ok: true, json: async () => ({ success: true }) }); }
    if (method === 'DELETE') { counts.del += 1; return Promise.resolve({ ok: true, json: async () => ({ success: true }) }); }
    return Promise.resolve({ ok: true, json: async () => ({ success: true }) });
  }));
  localStorage.clear();
  localStorage.setItem('nextlife_e2ee_key_user-a', A_KEY);
  localStorage.setItem('nextlife_e2ee_key_user-b', B_KEY);
  sessionState.data = { user: { id: 'user-a' } }; sessionState.status = 'authenticated';
  const h = renderHook(() => useScenarios(), { wrapper: ({ children }) => <StrictMode>{children}</StrictMode> });
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  await waitFor(() => expect(h.result.current.scenarios).toHaveLength(2));
  expect(h.result.current.activeParams.userProfile.currentAge).toBe(89);
  const rerenderSession = (status: string, userId: string | null) => act(() => { sessionState.status = status; sessionState.data = userId ? { user: { id: userId } } : null; h.rerender(); });
  // 전이 후 첫 호출에서 네트워크·쓰기 기준점을 잡고, 이후 호출마다 기준점 이후
  // 요청에 A marker가 없고 쓰기(POST/PUT/DELETE)가 없음을 단언한다. 초기 A 로드는
  // 전이 전이므로 기준점에 포함되지 않는다.
  let netBaseline: number | null = null;
  let writeBaseline = { post: 0, put: 0, del: 0 };
  const assertNoAMarkerLeak = () => {
    if (netBaseline === null) {
      netBaseline = requestLog.length;
      writeBaseline = { post: counts.post, put: counts.put, del: counts.del };
    } else {
      for (const req of requestLog.slice(netBaseline)) {
        expect(['GET']).toContain(req.method);
        expect(`${req.url} ${req.body ?? ''}`).not.toContain(A_MARKER_NAME);
      }
      expect(counts.post).toBe(writeBaseline.post);
      expect(counts.put).toBe(writeBaseline.put);
      expect(counts.del).toBe(writeBaseline.del);
    }
    const serializedScenarios = JSON.stringify(h.result.current.scenarios);
    expect(serializedScenarios).not.toContain(A_MARKER_NAME);
    for (const scenario of h.result.current.scenarios) {
      expect(scenario.id).not.toBe(A_MARKER_ID);
      expect(scenario.name).not.toContain(A_MARKER_NAME);
      expect(scenario.data.userProfile.currentAge).not.toBe(A_MARKER_AGE);
    }
    expect(h.result.current.activeScenarioId).not.toBe(A_MARKER_ID);
    expect(h.result.current.compareScenarioIds).not.toContain(A_MARKER_ID);
    expect(h.result.current.activeParams.userProfile.currentAge).not.toBe(A_MARKER_AGE);
    expect(JSON.stringify(h.result.current.activeParams)).not.toContain(A_MARKER_NAME);
    expect(h.result.current.localKey).not.toBe(A_KEY);
    for (let i = 0; i < localStorage.length; i += 1) {
      const value = localStorage.getItem(localStorage.key(i) ?? '') ?? '';
      expect(value).not.toContain(A_MARKER_NAME);
      expect(value).not.toContain(`"currentAge":${A_MARKER_AGE}`);
      expect(value).not.toContain(`"currentAge": ${A_MARKER_AGE}`);
    }
  };
  // 로드 전 게이트(loading·A→B·B 보류): 이전 소유자 데이터는 전량 빈 값이어야 한다.
  const noMarker = () => {
    assertNoAMarkerLeak();
    expect(h.result.current.scenarios).toEqual([]);
    expect(h.result.current.activeScenarioId).toBeNull();
    expect(h.result.current.compareScenarioIds).toEqual([]);
    expect(h.result.current.activeParams).toBe(initialParams);
    expect(h.result.current.localKey).toBeNull();
  };
  // unauthenticated는 허용된 guest-local 정상: 새로 하이드레이션된 local-default(50)만 보인다.
  const guestLocalDefault = () => {
    assertNoAMarkerLeak();
    expect(h.result.current.isLoaded).toBe(true);
    expect(h.result.current.scenarios).toHaveLength(1);
    expect(h.result.current.scenarios[0].id).toBe('local-default');
    expect(h.result.current.scenarios[0].name).toBe('기본 시나리오');
    expect(h.result.current.scenarios[0].isDefault).toBe(true);
    expect(h.result.current.scenarios[0].data.userProfile.currentAge).toBe(50);
    expect(h.result.current.activeScenarioId).toBe('local-default');
    expect(h.result.current.compareScenarioIds).toEqual([]);
    expect(h.result.current.activeParams.userProfile.currentAge).toBe(50);
    expect(h.result.current.localKey).toBeNull();
  };
  return { h, rerenderSession, noMarker, guestLocalDefault, assertNoAMarkerLeak };
}

test('loading(session null 포함) 커밋 즉시: scenarios/activeParams/active/compare 전량 차단, stale 콜백·PUT 차단', async () => {
  const { h, rerenderSession, noMarker } = await setup();
  const staleUpdate = h.result.current.handleUpdateActiveParams;
  const staleAnalyzed = h.result.current.setScenarioAnalyzed;
  const puts = counts.put;
  rerenderSession('loading', null);
  noMarker();
  // stale 콜백은 새 커밋에 반영되지 않아야 한다.
  act(() => { staleUpdate(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: A_MARKER_AGE } })); staleAnalyzed('A', true, withAge(A_MARKER_AGE)); });
  noMarker();
  await act(async () => { await new Promise(r => setTimeout(r, 30)); });
  expect(counts.put).toBe(puts);
  rerenderSession('authenticated', 'user-a');
  await waitFor(() => expect(h.result.current.scenarios).toHaveLength(2));
  expect(h.result.current.activeParams.userProfile.currentAge).toBe(89);
  h.unmount();
});

test('unauthenticated 커밋 즉시 이전 계정 차단, 허용된 local-default(50)만 표시', async () => {
  const { h, rerenderSession, guestLocalDefault } = await setup();
  // local-default 허용과 무관하게 A marker/secret/history 누출을 막는다:
  // guestLocalDefault→assertNoAMarkerLeak이 요청(쓰기 제외)·UI·localStorage의
  // A marker/age 89와 노출된 localKey(null)를 검사하고, 아래는 전체 쓰기 카운트까지 고정한다.
  // (localStorage에 남아 있는 user-a 저장 키 자체는 노출된 secret이 아니므로 값으로 단언하지 않는다.)
  const countsBefore = { ...counts };
  rerenderSession('unauthenticated', null);
  guestLocalDefault();
  await act(async () => { await new Promise(r => setTimeout(r, 30)); });
  guestLocalDefault();
  expect(counts).toEqual(countsBefore);
  h.unmount();
});

test('직접 A→B 커밋 즉시 차단, B 로드 완료 후에만 B 표시', async () => {
  const { h, rerenderSession, noMarker } = await setup();
  rerenderSession('authenticated', 'user-b');
  noMarker();
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  expect(h.result.current.scenarios.map(s => s.data.userProfile.currentAge).sort()).toEqual([21, 22]);
  expect(h.result.current.activeParams.userProfile.currentAge).toBe(21);
  h.unmount();
});

test('A→B→A: B 로드 완료 후에도 A marker 재노출은 A 로드 완료 후', async () => {
  const { h, rerenderSession, noMarker } = await setup();
  rerenderSession('authenticated', 'user-b');
  noMarker();
  await waitFor(() => expect(h.result.current.scenarios.map(s => s.data.userProfile.currentAge).sort()).toEqual([21, 22]));
  rerenderSession('authenticated', 'user-a');
  noMarker();
  await waitFor(() => expect(h.result.current.scenarios).toHaveLength(2));
  expect(h.result.current.activeParams.userProfile.currentAge).toBe(89);
  h.unmount();
});

test('늦은 A GET: A 지연 후 B 인증/로드 완료 → 늦은 A resolve에서도 B UI·훅·요청에 A marker 미혼합', async () => {
  const { h, rerenderSession } = await setup();
  // 진짜 A GET 지연: A 재로드 이펙트(loading 경유로 isLoaded=false)를 owner별로 보류한다.
  // fetch mock은 호출 시점의 owner로 payload를 캡처하므로 보류 중인 응답은 순수 A(89)다.
  holdGetForUser = 'user-a';
  rerenderSession('loading', null);
  rerenderSession('authenticated', 'user-a');
  expect(fetchDeferreds).toHaveLength(1);
  expect(fetchDeferreds[0].userId).toBe('user-a');
  expect(h.result.current.isLoaded).toBe(false);
  expect(h.result.current.scenarios).toEqual([]);
  // A GET이 아직 보류 중인 동안 A 시대 콜백을 잡아 둔다(늦은 resolve 후에도 stale이어야 한다).
  const staleUpdate = h.result.current.handleUpdateActiveParams;
  // B로 전환: A GET은 보류 상태로 남고, B GET은 즉시 응답해 B 로드가 먼저 완료된다.
  rerenderSession('authenticated', 'user-b');
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  expect(h.result.current.scenarios.map(s => s.data.userProfile.currentAge).sort()).toEqual([21, 22]);
  // 기본 행(id 'A')은 훅이 표시명으로 '기본 시나리오'로 바꾼다 — 이름만으로 A marker를 판정할 수 없으므로 나이+표시이름으로 고정한다.
  expect(h.result.current.scenarios.map(s => ({ age: s.data.userProfile.currentAge, name: s.name })).sort((a, b) => a.age - b.age)).toEqual([{ age: 21, name: '기본 시나리오' }, { age: 22, name: 'marker-B-22' }]);
  expect(h.result.current.activeParams.userProfile.currentAge).toBe(21);
  expect(h.result.current.localKey).toBe(B_KEY);
  // 늦은 A resolve 전 기준점: 이후 요청·쓰기·localStorage 변화가 없어야 한다.
  const logLength = requestLog.length;
  const countsBefore = { ...counts };
  const storageBefore = Array.from({ length: localStorage.length }, (_, i) => [localStorage.key(i), localStorage.getItem(localStorage.key(i) ?? '') ?? '']);
  await act(async () => { fetchDeferreds.filter(d => d.userId === 'user-a').forEach(d => d.resolve(undefined)); });
  await act(async () => { await new Promise(r => setTimeout(r, 30)); });
  // B UI/훅: A marker(89·marker-A-89·A_KEY)가 어디에도 섞이지 않는다.
  // (B의 id 'A'는 합법적이므로 id가 아닌 marker 이름·나이·키로 판정한다.)
  expect(h.result.current.isLoaded).toBe(true);
  expect(h.result.current.scenarios.map(s => s.data.userProfile.currentAge).sort()).toEqual([21, 22]);
  // 기본 행(id 'A')은 훅이 표시명으로 '기본 시나리오'로 바꾼다 — 이름만으로 A marker를 판정할 수 없으므로 나이+표시이름으로 고정한다.
  expect(h.result.current.scenarios.map(s => ({ age: s.data.userProfile.currentAge, name: s.name })).sort((a, b) => a.age - b.age)).toEqual([{ age: 21, name: '기본 시나리오' }, { age: 22, name: 'marker-B-22' }]);
  expect(JSON.stringify(h.result.current.scenarios)).not.toContain(A_MARKER_NAME);
  expect(JSON.stringify(h.result.current.scenarios)).not.toContain(`"currentAge":${A_MARKER_AGE}`);
  expect(h.result.current.activeParams.userProfile.currentAge).toBe(21);
  expect(h.result.current.activeScenarioId).toBe('A'); // B의 합법적 active id(나이 21)
  expect(h.result.current.localKey).toBe(B_KEY);
  expect(h.result.current.localKey).not.toBe(A_KEY);
  // 요청/history: 늦은 resolve가 새 요청·쓰기·localStorage 변경을 만들지 않는다.
  expect(requestLog).toHaveLength(logLength);
  expect(counts).toEqual(countsBefore);
  expect(Array.from({ length: localStorage.length }, (_, i) => [localStorage.key(i), localStorage.getItem(localStorage.key(i) ?? '') ?? ''])).toEqual(storageBefore);
  // stale 콜백도 B를 오염시키지 않고 PUT을 만들지 않는다.
  act(() => { staleUpdate(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: A_MARKER_AGE } })); });
  expect(h.result.current.scenarios.map(s => s.data.userProfile.currentAge).sort()).toEqual([21, 22]);
  expect(h.result.current.activeParams.userProfile.currentAge).toBe(21);
  expect(counts.put).toBe(countsBefore.put);
  h.unmount();
});

test('B 응답 보류: B GET 지연 중에는 B 정보 비노출, 해제 후 B만 로드', async () => {
  const { h, rerenderSession, noMarker } = await setup();
  holdGetForUser = 'user-b';
  rerenderSession('authenticated', 'user-b');
  expect(fetchDeferreds).toHaveLength(1);
  expect(fetchDeferreds[0].userId).toBe('user-b');
  expect(h.result.current.isLoaded).toBe(false);
  expect(h.result.current.scenarios).toEqual([]);
  expect(h.result.current.activeParams).toBe(initialParams);
  noMarker();
  await act(async () => { fetchDeferreds.filter(d => d.userId === 'user-b').forEach(d => d.resolve(undefined)); });
  await waitFor(() => expect(h.result.current.scenarios.map(s => s.data.userProfile.currentAge).sort()).toEqual([21, 22]));
  // 기본 행(id 'A')은 훅이 표시명으로 '기본 시나리오'로 바꾼다 — 이름만으로 A marker를 판정할 수 없으므로 나이+표시이름으로 고정한다.
  expect(h.result.current.scenarios.map(s => ({ age: s.data.userProfile.currentAge, name: s.name })).sort((a, b) => a.age - b.age)).toEqual([{ age: 21, name: '기본 시나리오' }, { age: 22, name: 'marker-B-22' }]);
  expect(h.result.current.activeParams.userProfile.currentAge).toBe(21);
  expect(h.result.current.localKey).toBe(B_KEY);
  // assertNoAMarkerLeak은 B 로드 전(빈 상태) 전용이다: B의 합법적 id 'A'(나이 21)가
  // A_MARKER_ID와 겹치므로, 로드 후 판정은 위 이름·나이·키 단언으로 한다.
  expect(JSON.stringify(h.result.current.scenarios)).not.toContain(A_MARKER_NAME);
  h.unmount();
});
