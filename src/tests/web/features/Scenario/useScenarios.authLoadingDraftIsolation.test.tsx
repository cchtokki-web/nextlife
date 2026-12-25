import { test, expect, vi, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import type { SimulationParams } from '@/core/entities/types';

const sessionState: { data: { user: { id: string } } | null; status: string } = { data: { user: { id: 'user-1' } }, status: 'authenticated' };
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

const stores = new Map<string, Map<string, SimulationParams>>([
  ['user-1', new Map([['A', withAge(30)], ['B', withAge(40)]])],
  ['user-2', new Map([['A', withAge(21)], ['B', withAge(22)]])],
]);
const serverState: { mode: 'normal' | 'pending'; post: 'ok' | 'conflict' } = { mode: 'normal', post: 'ok' };
const counts = { get: 0, post: 0, put: 0 };

afterEach(() => {
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear();
  counts.get = counts.post = counts.put = 0; serverState.mode = 'normal'; serverState.post = 'ok';
  stores.set('user-1', new Map([['A', withAge(30)], ['B', withAge(40)]]));
  stores.set('user-2', new Map([['A', withAge(21)], ['B', withAge(22)]]));
  sessionState.data = { user: { id: 'user-1' } }; sessionState.status = 'authenticated';
});

async function setup() {
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (url === '/api/scenarios' && method === 'GET') {
      counts.get += 1;
      const store = stores.get(sessionState.data?.user.id ?? '') ?? new Map();
      return Promise.resolve({ ok: true, json: async () => ({ data: [...store].map(([id, data]) => ({ id, name: id, isDefault: id === 'A', data: encode(data) })), e2eeEnabled: true, securityKeyResetPending: serverState.mode === 'pending', lastActiveScenarioId: 'A' }) });
    }
    if (url === '/api/scenarios' && method === 'POST') {
      counts.post += 1;
      if (serverState.post === 'conflict') return Promise.resolve({ ok: false, status: 409, json: async () => ({ code: 'DEFAULT_SCENARIO_EXISTS' }) });
      return Promise.resolve({ ok: true, json: async () => ({ data: { id: 'created-1', name: '기본', isDefault: true, data: encode(withAge(30)) } }) });
    }
    if (method === 'PUT') { counts.put += 1; return Promise.resolve({ ok: true, json: async () => ({ success: true }) }); }
    return Promise.resolve({ ok: true, json: async () => ({ success: true }) });
  }));
  localStorage.clear();
  localStorage.setItem('nextlife_e2ee_key_user-1', 'ABCDEF');
  localStorage.setItem('nextlife_e2ee_key_user-2', 'ABCDEF');
  const h = renderHook(() => useScenarios(), { wrapper: ({ children }) => <StrictMode>{children}</StrictMode> });
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  await waitFor(() => expect(h.result.current.scenarios).toHaveLength(2));
  const unload = () => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; };
  const rerenderSession = (status: string, userId: string | null) => {
    act(() => { sessionState.status = status; sessionState.data = userId ? { user: { id: userId } } : null; h.rerender(); });
  };
  const makeDirtyA = () => {
    vi.useFakeTimers();
    act(() => h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 99 } })));
    act(() => h.result.current.setActiveScenarioId('B'));
    expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(99);
    vi.useRealTimers();
  };
  const isolated = () => h.result.current.authLoadingUnsavedDrafts as unknown as Array<Record<string, unknown> & { kind?: string; scenarios?: Array<{ data: SimulationParams }>; params?: SimulationParams; userId: string; sessionEpoch: number }>;
  const ages = (draft: Record<string, unknown>) => draft.kind === 'conflict'
    ? [(draft.params as SimulationParams).userProfile.currentAge]
    : (draft.scenarios as Array<{ data: SimulationParams }>).map(s => s.data.userProfile.currentAge);
  return { h, unload, rerenderSession, makeDirtyA, isolated, ages };
}

test('conflictDraft: A→loading→A에서 원본 params가 다운로드 전용 격리본에만 보존', async () => {
  const ctx = await setup();
  vi.spyOn(window, 'alert').mockImplementation(() => {});
  serverState.post = 'conflict';
  const posts = counts.post;
  await act(async () => { await ctx.h.result.current.handleCreateScenario('새 기본', withAge(77), true); });
  expect(ctx.h.result.current.conflictDraft?.params.userProfile.currentAge).toBe(77);
  const puts = counts.put;
  ctx.rerenderSession('loading', 'user-1');
  expect(ctx.h.result.current.conflictDraft).toBeNull();
  expect(ctx.isolated()).toEqual([]);
  ctx.rerenderSession('authenticated', 'user-1');
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  expect(ctx.h.result.current.conflictDraft).toBeNull();
  expect(ctx.isolated()).toHaveLength(1);
  expect(ctx.isolated()[0].kind).toBe('conflict');
  expect(ctx.isolated()[0].userId).toBe('user-1');
  expect(ctx.ages(ctx.isolated()[0])).toEqual([77]);
  expect(ctx.h.result.current.scenarios.some(s => s.data.userProfile.currentAge === 77)).toBe(false);
  expect(counts.post).toBe(posts + 1); expect(counts.put).toBe(puts);
  ctx.h.unmount();
});

test('emptyServerUnsavedDraft: A→loading→A에서 원본이 격리본에만 보존, POST/PUT 없음', async () => {
  const ctx = await setup();
  ctx.makeDirtyA();
  stores.get('user-1')!.clear();
  act(() => { ctx.h.result.current.handleRetryLoad(); });
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  expect(ctx.h.result.current.emptyServerUnsavedDraft?.scenarios[0].data.userProfile.currentAge).toBe(99);
  const posts = counts.post; const puts = counts.put;
  ctx.rerenderSession('loading', 'user-1');
  expect(ctx.h.result.current.emptyServerUnsavedDraft).toBeNull();
  expect(ctx.unload()).toBe(true);
  ctx.rerenderSession('authenticated', 'user-1');
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  // 재인증 후 서버는 여전히 비어 있지만, 격리본은 다운로드 전용으로만 남아 있고
  // emptyServer 초안으로 되돌아가 자동 POST를 유발하지 않는다.
  expect(ctx.h.result.current.emptyServerUnsavedDraft).toBeNull();
  expect(ctx.isolated().filter(d => d.kind === 'emptyServer')).toHaveLength(1);
  expect(ctx.ages(ctx.isolated().find(d => d.kind === 'emptyServer')!)).toEqual([99]);
  expect(counts.post).toBe(posts); expect(counts.put).toBe(puts);
  ctx.h.unmount();
});

test('readOnlyUnsavedDraft+스냅샷: A→loading→A에서 중복 없이 한 격리본으로 보존', async () => {
  const ctx = await setup();
  ctx.makeDirtyA();
  serverState.mode = 'pending';
  act(() => { ctx.h.result.current.handleRetryLoad(); });
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  expect(ctx.h.result.current.readOnlyUnsavedDraft?.scenarios[0].data.userProfile.currentAge).toBe(99);
  expect(ctx.h.result.current.readOnlyUnsavedDraftSnapshots).toHaveLength(1);
  const puts = counts.put; const posts = counts.post;
  ctx.rerenderSession('loading', 'user-1');
  expect(ctx.h.result.current.readOnlyUnsavedDraft).toBeNull();
  expect(ctx.h.result.current.readOnlyUnsavedDraftSnapshots).toEqual([]);
  expect(ctx.unload()).toBe(true);
  serverState.mode = 'normal';
  ctx.rerenderSession('authenticated', 'user-1');
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  expect(ctx.h.result.current.readOnlyUnsavedDraft).toBeNull();
  const readOnlyIsolated = ctx.isolated().filter(d => d.kind === 'readOnly');
  expect(readOnlyIsolated).toHaveLength(1);
  expect(ctx.ages(readOnlyIsolated[0])).toEqual([99]);
  expect(readOnlyIsolated[0].userId).toBe('user-1');
  expect(ctx.h.result.current.scenarios.some(s => s.data.userProfile.currentAge === 99)).toBe(false);
  expect(counts.put).toBe(puts); expect(counts.post).toBe(posts);
  ctx.h.unmount();
});

test('readOnly 초안: A→B→A에서 B에 노출 없고 복귀 A에서만 격리본 보존', async () => {
  const ctx = await setup();
  ctx.makeDirtyA();
  serverState.mode = 'pending';
  act(() => { ctx.h.result.current.handleRetryLoad(); });
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  expect(ctx.h.result.current.readOnlyUnsavedDraft).not.toBeNull();
  serverState.mode = 'normal';
  ctx.rerenderSession('loading', 'user-1');
  ctx.rerenderSession('authenticated', 'user-2');
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  expect(ctx.isolated()).toEqual([]);
  expect(ctx.h.result.current.readOnlyUnsavedDraft).toBeNull();
  ctx.rerenderSession('loading', 'user-2');
  ctx.rerenderSession('authenticated', 'user-1');
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  expect(ctx.isolated().filter(d => d.kind === 'readOnly')).toHaveLength(1);
  expect(ctx.ages(ctx.isolated().find(d => d.kind === 'readOnly')!)).toEqual([99]);
  ctx.h.unmount();
});

test('conflictDraft: logout→A 재인증 후 격리본에만 보존', async () => {
  const ctx = await setup();
  vi.spyOn(window, 'alert').mockImplementation(() => {});
  serverState.post = 'conflict';
  await act(async () => { await ctx.h.result.current.handleCreateScenario('새 기본', withAge(78), true); });
  expect(ctx.h.result.current.conflictDraft?.params.userProfile.currentAge).toBe(78);
  ctx.rerenderSession('unauthenticated', null);
  expect(ctx.h.result.current.conflictDraft).toBeNull();
  expect(ctx.isolated()).toEqual([]);
  ctx.rerenderSession('authenticated', 'user-1');
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  expect(ctx.isolated().filter(d => d.kind === 'conflict')).toHaveLength(1);
  expect(ctx.ages(ctx.isolated().find(d => d.kind === 'conflict')!)).toEqual([78]);
  ctx.h.unmount();
});

test('dirty 격리 중복 방지: 두 번의 loading 왕복에도 격리본은 하나', async () => {
  const ctx = await setup();
  ctx.makeDirtyA();
  ctx.rerenderSession('loading', 'user-1');
  ctx.rerenderSession('authenticated', 'user-1');
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  const firstEpoch = ctx.isolated()[0]?.sessionEpoch;
  ctx.rerenderSession('loading', 'user-1');
  ctx.rerenderSession('authenticated', 'user-1');
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  // 재로드 후 scenarios는 서버값이므로 새 dirty가 없어 기존 격리본만 유지한다.
  expect(ctx.isolated().filter(d => d.kind === 'dirty')).toHaveLength(1);
  expect(ctx.isolated()[0]?.sessionEpoch).toBe(firstEpoch);
  ctx.h.unmount();
});

test('직렬화 실패: conflict params를 깨뜨린 뒤 전이해도 격리 성공을 가정하지 않는다', async () => {
  const ctx = await setup();
  vi.spyOn(window, 'alert').mockImplementation(() => {});
  serverState.post = 'conflict';
  await act(async () => { await ctx.h.result.current.handleCreateScenario('새 기본', withAge(79), true); });
  const params = ctx.h.result.current.conflictDraft?.params as unknown as Record<string, unknown>;
  expect(params).toBeTruthy();
  params.self = params; // JSON.stringify가 던지는 순환 참조로 직렬화 실패 유발
  expect(() => ctx.rerenderSession('loading', 'user-1')).not.toThrow();
  expect(ctx.isolated().filter(d => d.kind === 'conflict')).toEqual([]);
  ctx.rerenderSession('authenticated', 'user-1');
  await waitFor(() => expect(ctx.h.result.current.isLoaded).toBe(true));
  expect(ctx.isolated().filter(d => d.kind === 'conflict')).toEqual([]);
  expect(ctx.h.result.current.scenarios).toHaveLength(2);
  ctx.h.unmount();
});
