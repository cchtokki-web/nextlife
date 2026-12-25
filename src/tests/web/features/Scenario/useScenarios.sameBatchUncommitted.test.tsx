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

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

async function setupLoaded() {
  localStorage.clear();
  localStorage.setItem('nextlife_e2ee_key_user-1', 'ABCDEF');
  const counts = { get: 0, post: 0, put: 0 };
  const puts: Array<{ url: string; body?: string }> = [];
  const secondGet = deferred<Response>();
  let getCalls = 0;
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (url === '/api/scenarios' && method === 'GET') {
      counts.get += 1; getCalls += 1;
      if (getCalls <= 1) {
        // 초기 로드 GET은 StrictMode에서도 이 환경에서는 1회만 발행된다(실측).
        // 2회로 오판하면 재조회 GET이 즉시 응답해 커밋 전 편집과 경합이 성립하지 않는다.
        return Promise.resolve({ ok: true, json: async () => ({ data: [{ id: 'A', name: 'A', isDefault: true, data: encode(withAge(30)) }], e2eeEnabled: true, securityKeyResetPending: false, lastActiveScenarioId: 'A' }) });
      }
      return secondGet.promise;
    }
    if (url === '/api/scenarios' && method === 'POST') { counts.post += 1; return Promise.resolve({ ok: true, json: async () => ({ data: { id: 'created-1', name: '기본 시나리오', isDefault: true, data: encode(withAge(30)) } }) }); }
    if (method === 'PUT') { counts.put += 1; puts.push({ url, body: typeof init?.body === 'string' ? init.body : undefined }); return Promise.resolve({ ok: true, json: async () => ({ success: true }) }); }
    return Promise.resolve({ ok: true, json: async () => ({ success: true }) });
  });
  vi.stubGlobal('fetch', fetchMock);
  const h = renderHook(() => useScenarios(), { wrapper: ({ children }) => <StrictMode>{children}</StrictMode> });
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  await waitFor(() => expect(h.result.current.scenarios).toHaveLength(1));
  const unload = () => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; };
  return { h, counts, puts, unload, secondGet, getCalls: () => getCalls };
}

// 같은 act 안에서: 재조회 시작 → 커밋 전 Y 편집 시도 → 응답 resolve.
// 재조회 시작 즉시 readOnly=true가 되므로 편집은 게이트에서 거부된다.
// 따라서 커밋 전 Y는 latestScenariosRef에 들어가지 않으며, 응답 처리는 X만 본다.
async function sameBatchRetryAndEdit(ctx: Awaited<ReturnType<typeof setupLoaded>>, body: Record<string, unknown>) {
  const { h, secondGet } = ctx;
  const baseline = ctx.getCalls();
  act(() => { h.result.current.handleRetryLoad(); });
  await waitFor(() => expect(ctx.getCalls()).toBeGreaterThan(baseline));
  await act(async () => {
    h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 99 } }));
    secondGet.resolve({ ok: true, json: async () => body } as Response);
    // fetchWithRetry의 await res.json() → .then 핸들러까지 microtask로 흘려보낸다.
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
}

test('same-batch 안전 계약: retry 직후 readOnly 편집 거부 → pending 응답에 초안·경고·PUT/POST 없음', async () => {
  const ctx = await setupLoaded();
  const { post: post0, put: put0 } = ctx.counts;
  await sameBatchRetryAndEdit(ctx, {
    data: [{ id: 'A', name: 'A', isDefault: true, data: encode(withAge(30)) }],
    e2eeEnabled: true, securityKeyResetPending: true, lastActiveScenarioId: 'A',
  });
  expect(ctx.h.result.current.readOnly).toBe(true);
  expect(ctx.h.result.current.scenarios).toHaveLength(0);
  expect((ctx.h.result.current as unknown as { readOnlyUnsavedDraft?: DraftShape }).readOnlyUnsavedDraft ?? null).toBeNull();
  expect(ctx.unload()).toBe(false);
  expect(ctx.counts.post).toBe(post0);
  expect(ctx.counts.put).toBe(put0);
  ctx.h.unmount();
});

test('same-batch 안전 계약: retry 직후 readOnly 편집 거부 → 빈 목록에 초안·경고·PUT 없음, 편집값 누출 없음', async () => {
  const ctx = await setupLoaded();
  const { post: post0 } = ctx.counts;
  // PUT은 두 종류다: 시나리오 데이터 PUT(/api/scenarios)과, 기본 시나리오
  // 생성 후 활성 시나리오 메타데이터 PUT(/api/user/active-scenario, useScenarios.ts
  // persistActiveScenarioId). 거부된 편집과 무관한 메타데이터 PUT이 생길 수
  // 있으므로, 데이터 PUT 기준으로만 거부·누출을 단언한다(실측: 추가 PUT은
  // {"scenarioId":"created-1"} 메타데이터뿐이었다).
  const dataPut0 = ctx.puts.filter(p => p.url === '/api/scenarios').length;
  const puts0 = ctx.puts.length;
  await sameBatchRetryAndEdit(ctx, {
    data: [], e2eeEnabled: true, securityKeyResetPending: false, lastActiveScenarioId: 'A',
  });
  // 거부된 편집이 dirty로 남지 않아 초안·경고가 없고 데이터 PUT도 없다.
  // 깨끗한 빈 서버의 기존 기본 생성 폴백은 편집과 무관하다: 그 경우에도
  // 생성된 값은 편집 시도값(99)이 아닌 초기값(30)이며 POST는 최대 1회다.
  expect((ctx.h.result.current as unknown as { emptyServerUnsavedDraft?: DraftShape }).emptyServerUnsavedDraft ?? null).toBeNull();
  expect(ctx.unload()).toBe(false);
  expect(ctx.puts.filter(p => p.url === '/api/scenarios').length).toBe(dataPut0);
  expect(ctx.puts.slice(puts0).every(p => p.url === '/api/user/active-scenario')).toBe(true);
  expect(ctx.puts.some(p => p.body?.includes('"currentAge":99'))).toBe(false);
  expect(ctx.counts.post).toBeLessThanOrEqual(post0 + 1);
  if (ctx.h.result.current.scenarios.length > 0) {
    expect(ctx.h.result.current.scenarios[0].data.userProfile.currentAge).toBe(30);
  }
  ctx.h.unmount();
});

// ── 원인 확정 (구현 변경 없음) ─────────────────────────────────────────────
// handleRetryLoad는 응답 전에 isLoaded=false로 전이하고, readOnly는
// "resetStatus.key !== loadRequestKey"인 즉시 true가 된다(useScenarios.ts:651).
// 따라서 재조회 시작 후 handleUpdateActiveParams는 `if (readOnly) return;`
// (1872)에 막혀 uncommitted 스냅샷·unsaved 표시 자체가 생기지 않는다.
// 아래 두 테스트는 그 관찰을 명시적으로 고정한다(기존 기대와 다르다).

test('원인 관찰: retry 후 편집은 readOnly 게이트에서 거부된다 (스냅샷·초안·경고 없음)', async () => {
  const ctx = await setupLoaded();
  expect(ctx.h.result.current.readOnly).toBe(false);
  expect(ctx.h.result.current.scenarios[0].data.userProfile.currentAge).toBe(30);
  act(() => { ctx.h.result.current.handleRetryLoad(); });
  // 응답을 resolve하기 전 이미:
  expect(ctx.h.result.current.isLoaded).toBe(false);
  expect(ctx.h.result.current.readOnly).toBe(true);
  act(() => {
    ctx.h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 99 } }));
  });
  // 로딩 중에는 목록이 숨겨져 있어 scenarios[0]이 없다. 숨김 자체가
  // 편집 거부 증거이며, 편집이 커밋되지 않았음은 로드 완료 뒤 최종값으로 검증한다.
  expect(ctx.h.result.current.scenarios).toHaveLength(0);
  expect(ctx.unload()).toBe(false);
  await act(async () => {
    ctx.secondGet.resolve({ ok: true, json: async () => ({ data: [{ id: 'A', name: 'A', isDefault: true, data: encode(withAge(30)) }], e2eeEnabled: true, securityKeyResetPending: true, lastActiveScenarioId: 'A' }) } as Response);
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  expect(ctx.h.result.current.readOnly).toBe(true);
  expect(ctx.h.result.current.scenarios).toHaveLength(0);
  expect((ctx.h.result.current as unknown as { readOnlyUnsavedDraft?: DraftShape }).readOnlyUnsavedDraft ?? null).toBeNull();
  expect(ctx.unload()).toBe(false);
  ctx.h.unmount();
});

test('정상 상태: 같은 act 두 함수형 updater — 순수 prev(30→40) 기반 연속 적용, 최종값 50', async () => {
  const ctx = await setupLoaded();
  const seen1: number[] = []; const seen2: number[] = [];
  act(() => {
    ctx.h.result.current.handleUpdateActiveParams(p => { seen1.push(p.userProfile.currentAge); return { ...p, userProfile: { ...p.userProfile, currentAge: 40 } }; });
    ctx.h.result.current.handleUpdateActiveParams(p => { seen2.push(p.userProfile.currentAge); return { ...p, userProfile: { ...p.userProfile, currentAge: p.userProfile.currentAge + 10 } }; });
  });
  // updater 실행 횟수는 StrictMode·React 규칙상 보장하지 않으므로 세지 않는다.
  // 대신 어떤 실행이든 같은 prev를 보고(순수성), 두 번째 편집의 베이스가 첫 편집
  // 결과(40)이며 최종값이 50임을 검증한다.
  expect(seen1.length).toBeGreaterThan(0);
  expect(seen1.every(age => age === 30)).toBe(true);
  expect(seen2.length).toBeGreaterThan(0);
  expect(seen2.every(age => age === 40)).toBe(true);
  expect(ctx.h.result.current.scenarios[0].data.userProfile.currentAge).toBe(50);
  ctx.h.unmount();
});

// 결정적 순차 경로: 편집을 커밋시킨 뒤에 GET을 시작한다.
async function editThenRetryAndResolve(ctx: Awaited<ReturnType<typeof setupLoaded>>, body: Record<string, unknown>) {
  act(() => {
    ctx.h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 99 } }));
  });
  expect(ctx.h.result.current.scenarios[0].data.userProfile.currentAge).toBe(99);
  expect(ctx.unload()).toBe(true);
  const baseline = ctx.getCalls();
  act(() => { ctx.h.result.current.handleRetryLoad(); });
  await waitFor(() => expect(ctx.getCalls()).toBeGreaterThan(baseline));
  await act(async () => {
    ctx.secondGet.resolve({ ok: true, json: async () => body } as Response);
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  });
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
}

test('순차: 편집 커밋 후 pending GET → readOnly 초안에 99, beforeunload 경고', async () => {
  const ctx = await setupLoaded();
  await editThenRetryAndResolve(ctx, {
    data: [{ id: 'A', name: 'A', isDefault: true, data: encode(withAge(30)) }],
    e2eeEnabled: true, securityKeyResetPending: true, lastActiveScenarioId: 'A',
  });
  expect(ctx.h.result.current.readOnly).toBe(true);
  expect(ctx.h.result.current.scenarios).toHaveLength(0);
  const draft = (ctx.h.result.current as unknown as { readOnlyUnsavedDraft?: DraftShape }).readOnlyUnsavedDraft ?? null;
  expect(draft?.userId).toBe('user-1');
  expect(draft?.scenarios.map(s => s.id)).toEqual(['A']);
  expect(draft?.scenarios[0].data.userProfile.currentAge).toBe(99);
  expect(ctx.unload()).toBe(true);
  ctx.h.unmount();
});

test('순차: 편집 커밋 후 빈 목록 GET → emptyServer 초안에 99, beforeunload 경고, POST/PUT 없음', async () => {
  const ctx = await setupLoaded();
  const { post: post0, put: put0 } = ctx.counts;
  await editThenRetryAndResolve(ctx, { data: [], e2eeEnabled: true, securityKeyResetPending: false, lastActiveScenarioId: 'A' });
  const draft = (ctx.h.result.current as unknown as { emptyServerUnsavedDraft?: DraftShape }).emptyServerUnsavedDraft ?? null;
  expect(draft?.userId).toBe('user-1');
  expect(draft?.scenarios.map(s => s.id)).toEqual(['A']);
  expect(draft?.scenarios[0].data.userProfile.currentAge).toBe(99);
  expect(ctx.h.result.current.scenarios).toHaveLength(0);
  expect(ctx.unload()).toBe(true);
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
  expect(ctx.counts.post).toBe(post0);
  expect(ctx.counts.put).toBe(put0);
  ctx.h.unmount();
});
