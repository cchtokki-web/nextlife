import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import type { SimulationParams } from '@/core/entities/types';

const sessionState = { data: null as unknown, status: 'loading' as string };
const signOut = vi.fn();
vi.mock('next-auth/react', () => ({
  useSession: () => sessionState,
  signOut: (...args: unknown[]) => signOut(...args),
}));

const decryptData = vi.fn();
const encryptData = vi.fn();
vi.mock('@/core/utils/crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/core/utils/crypto')>();
  return { ...actual, decryptData: (...args: unknown[]) => decryptData(...args), encryptData: (...args: unknown[]) => encryptData(...args) };
});

const loadParams = vi.fn();
const saveParams = vi.fn();
vi.mock('@/infrastructure/storage/localStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/infrastructure/storage/localStore')>();
  return { ...actual, loadParams: () => loadParams(), saveParams: (p: SimulationParams) => saveParams(p) };
});

import { useScenarios } from '@/web/features/Scenario/useScenarios';
import { initialParams } from '@/infrastructure/storage/localStore';

const USER_ID = 'user-1';
const KEY_NAME = `nextlife_e2ee_key_${USER_ID}`;
const encrypted = { isEncrypted: true, ciphertext: 'x', iv: 'y' };
function signedIn(id = USER_ID) { sessionState.data = { user: { id, email: 'a@b.c' } }; sessionState.status = 'authenticated'; }
const fetchCalls = () => (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls as Array<[string, RequestInit | undefined]>;
const getCalls = () => fetchCalls().filter(([url, init]) => url === '/api/scenarios' && !init?.method);
const putCalls = () => fetchCalls().filter(([url, init]) => String(url).startsWith('/api/scenarios/') && init?.method === 'PUT');

let consoleError: ReturnType<typeof vi.spyOn>;
let consoleWarn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  localStorage.clear();
  loadParams.mockReturnValue(null);
  saveParams.mockReset(); decryptData.mockReset(); encryptData.mockReset();
  signOut.mockReset(); signOut.mockResolvedValue(undefined);
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { consoleError.mockRestore(); consoleWarn.mockRestore(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

type Settle<T> = { resolve: (v: T) => void; reject: (e?: unknown) => void };
const okPut = () => ({ ok: true, json: async () => ({ success: true }) } as unknown as Response);
const errPut = (status: number) => ({ ok: false, status, json: async () => ({}) } as unknown as Response);
const importedWithAge = (age: number): SimulationParams => {
  const p = structuredClone(initialParams);
  p.userProfile.currentAge = age;
  return p;
};

interface Harness {
  putSettles: Array<Settle<Response>>;
  encryptSettles: Array<Settle<unknown>>;
  setPending: (v: boolean) => void;
  deferEncrypt: () => void;
}

// 기존 시나리오 로드 + 지연 409 POST로 conflictDraft를 만들고, 이후 모든 data PUT을 deferred로 둔다.
async function setupConflict() {
  signedIn();
  localStorage.setItem(KEY_NAME, 'ABCDEF');
  localStorage.setItem('nextlife_e2ee_key_user-2', 'GHIJKL');
  encryptData.mockResolvedValue(encrypted);
  decryptData.mockResolvedValue(initialParams);
  vi.spyOn(window, 'alert').mockImplementation(() => {});
  let resolvePost!: (value: Response) => void;
  const putSettles: Array<Settle<Response>> = [];
  const encryptSettles: Array<Settle<unknown>> = [];
  let pending = false;
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    if (url === '/api/scenarios' && init?.method === 'POST') return new Promise<Response>(resolve => { resolvePost = resolve; });
    if (url === '/api/scenarios') return Promise.resolve({ ok: true, json: async () => ({ data: [{ id: 'existing-default', name: '기존 기본', isDefault: true, data: encrypted }], e2eeEnabled: true, securityKeyResetPending: pending }) } as unknown as Response);
    if (String(url).startsWith('/api/scenarios/') && init?.method === 'PUT') return new Promise<Response>((resolve, reject) => { putSettles.push({ resolve, reject }); });
    return Promise.resolve({ ok: true, json: async () => ({ success: true }) } as unknown as Response);
  }));
  const hook = renderHook(() => useScenarios());
  await waitFor(() => expect(hook.result.current.isLoaded).toBe(true));
  await waitFor(() => expect(hook.result.current.scenarios.map(s => s.id)).toContain('existing-default'));
  const distinctive = importedWithAge(44);
  let createPending: Promise<unknown> = Promise.resolve();
  act(() => { createPending = hook.result.current.handleCreateScenario('기본 시나리오', distinctive, true); });
  await waitFor(() => expect(resolvePost).toBeDefined());
  await act(async () => {
    resolvePost({ ok: false, status: 409, json: async () => ({ error: '기본 시나리오가 이미 있습니다.', code: 'DEFAULT_SCENARIO_EXISTS' }) } as unknown as Response);
    await createPending;
  });
  expect(hook.result.current.conflictDraft).not.toBeNull();
  return {
    ...hook,
    putSettles, encryptSettles,
    setPending: (v: boolean) => { pending = v; },
    deferEncrypt: () => { encryptData.mockImplementation(() => new Promise((resolve, reject) => { encryptSettles.push({ resolve, reject }); })); },
  };
}

async function loadedOnly(h: { result: { current: ReturnType<typeof useScenarios> } }): Promise<void> {
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  await waitFor(() => expect(h.result.current.scenarios.map(s => s.id)).toContain('existing-default'));
}

// 초안 없는 로드 전용: readOnly 전이는 초안 없는 재로드(retryCount)로만
// 잠금 없이 일으킬 수 있다(초안이 있으면 폐기 게이트가 재로드를 막는다).
async function setupLoadedOnly() {
  signedIn();
  localStorage.setItem(KEY_NAME, 'ABCDEF');
  encryptData.mockResolvedValue(encrypted);
  decryptData.mockResolvedValue(initialParams);
  vi.spyOn(window, 'alert').mockImplementation(() => {});
  const putSettles: Array<Settle<Response>> = [];
  const encryptSettles: Array<Settle<unknown>> = [];
  let pending = false;
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    if (url === '/api/scenarios') return Promise.resolve({ ok: true, json: async () => ({ data: [{ id: 'existing-default', name: '기존 기본', isDefault: true, data: encrypted }], e2eeEnabled: true, securityKeyResetPending: pending }) } as unknown as Response);
    if (String(url).startsWith('/api/scenarios/') && init?.method === 'PUT') return new Promise<Response>((resolve, reject) => { putSettles.push({ resolve, reject }); });
    return Promise.resolve({ ok: true, json: async () => ({ success: true }) } as unknown as Response);
  }));
  const hook = renderHook(() => useScenarios());
  await waitFor(() => expect(hook.result.current.isLoaded).toBe(true));
  await waitFor(() => expect(hook.result.current.scenarios.map(s => s.id)).toContain('existing-default'));
  return {
    ...hook, putSettles, encryptSettles,
    setPending: (v: boolean) => { pending = v; },
    deferEncrypt: () => { encryptData.mockImplementation(() => new Promise((resolve, reject) => { encryptSettles.push({ resolve, reject }); })); },
  };
}

describe('handleUpdateScenarioData import guard: lock from encryption, revalidate before/after PUT', () => {
  test('암호화 시작 즉시 conflictDraft 폐기·GET을 차단하고, 정상 완료 시에만 UI가 바뀐다', async () => {
    const h = await setupConflict();
    const before = structuredClone(h.result.current.scenarios.find(s => s.id === 'existing-default')!.data);
    h.deferEncrypt();
    const encryptBefore = encryptData.mock.calls.length;
    let pending: Promise<boolean> | undefined;
    act(() => { pending = h.result.current.handleUpdateScenarioData('existing-default', importedWithAge(66)); });
    // 큐 job은 Promise microtask 후 시작하므로 암호화 호출은 waitFor로 확인한다.
    // 암호화 await 중에도 잠금은 이미 걸려 있어야 한다.
    await waitFor(() => expect(encryptData.mock.calls.length).toBe(encryptBefore + 1));
    await waitFor(() => expect(h.encryptSettles).toHaveLength(1));
    expect(putCalls()).toHaveLength(0);
    await waitFor(() => expect(h.result.current.conflictReloadBlockedByInFlightSave).toBe(true));
    expect(h.result.current.scenarios.find(s => s.id === 'existing-default')!.data).toEqual(before);
    const draft = h.result.current.conflictDraft!;
    const getsBefore = getCalls().length;
    act(() => { h.result.current.handleDiscardConflictDraft(); });
    act(() => { h.result.current.handleRetryLoadWithConfirmation(true, draft); });
    await act(async () => { await new Promise(r => setTimeout(r, 30)); });
    expect(getCalls()).toHaveLength(getsBefore);
    expect(h.result.current.conflictDraft?.params).toBe(draft.params);

    await waitFor(() => expect(h.encryptSettles).toHaveLength(1));
    await act(async () => { h.encryptSettles[0].resolve(encrypted); });
    await waitFor(() => expect(putCalls()).toHaveLength(1));
    await act(async () => { h.putSettles[0].resolve(okPut()); await pending; });
    await waitFor(() => expect(h.result.current.conflictReloadBlockedByInFlightSave).toBe(false));
    expect(h.result.current.scenarios.find(s => s.id === 'existing-default')!.data).toEqual(importedWithAge(66));
    expect(h.result.current.saveStatus).toBe('success');
    expect(h.result.current.conflictDraft).not.toBeNull();
  }, 30000);

  test('암호화 대기 중 A→B→A 전환 뒤에는 PUT도 UI 변경도 없다', async () => {
    const h = await setupConflict();
    const before = structuredClone(h.result.current.scenarios.find(s => s.id === 'existing-default')!.data);
    h.deferEncrypt();
    let pending: Promise<boolean> | undefined;
    act(() => { pending = h.result.current.handleUpdateScenarioData('existing-default', importedWithAge(66)); });
    await waitFor(() => expect(h.encryptSettles).toHaveLength(1));
    signedIn('user-2');
    h.rerender();
    await loadedOnly(h);
    signedIn('user-1');
    h.rerender();
    await loadedOnly(h);
    await act(async () => { h.encryptSettles[0].resolve(encrypted); await pending; });
    expect(putCalls()).toHaveLength(0);
    expect(h.result.current.scenarios.find(s => s.id === 'existing-default')!.data).toEqual(before);
    expect(h.result.current.saveStatus).not.toBe('success');
  }, 30000);

  test('암호화 대기 중 readOnly(pending) 전이 뒤에는 PUT도 UI 변경도 없다', async () => {
    const h = await setupLoadedOnly();
    const before = structuredClone(h.result.current.scenarios.find(s => s.id === 'existing-default')!.data);
    h.deferEncrypt();
    let pendingImport: Promise<boolean> | undefined;
    act(() => { pendingImport = h.result.current.handleUpdateScenarioData('existing-default', importedWithAge(66)); });
    await waitFor(() => expect(h.encryptSettles).toHaveLength(1));
    // 같은 계정·세션 에폭으로 pending 응답을 받아 readOnly로 전이시킨다.
    h.setPending(true);
    act(() => { h.result.current.handleRetryLoadWithConfirmation(true); });
    await waitFor(() => expect(h.result.current.readOnly).toBe(true));
    await act(async () => { h.encryptSettles[0].resolve(encrypted); await pendingImport; });
    expect(putCalls()).toHaveLength(0);
    expect(h.result.current.scenarios.find(s => s.id === 'existing-default')?.data ?? before).not.toEqual(importedWithAge(66));
  }, 30000);

  test('암호화 대기 중 언마운트 뒤에는 PUT도 UI 변경도 없다', async () => {
    const h = await setupConflict();
    h.deferEncrypt();
    let pending: Promise<boolean> | undefined;
    act(() => { pending = h.result.current.handleUpdateScenarioData('existing-default', importedWithAge(66)); });
    await waitFor(() => expect(h.encryptSettles).toHaveLength(1));
    h.unmount();
    await act(async () => { h.encryptSettles[0].resolve(encrypted); await pending; });
    expect(putCalls()).toHaveLength(0);
  }, 30000);

  test('암호화 실패: 네트워크 미발송이 확실하므로 잠금이 풀리고 UI는 바뀌지 않는다', async () => {
    const h = await setupConflict();
    const before = structuredClone(h.result.current.scenarios.find(s => s.id === 'existing-default')!.data);
    h.deferEncrypt();
    let pending: Promise<boolean> | undefined;
    act(() => { pending = h.result.current.handleUpdateScenarioData('existing-default', importedWithAge(66)); });
    await waitFor(() => expect(h.result.current.conflictReloadBlockedByInFlightSave).toBe(true));
    await waitFor(() => expect(h.encryptSettles).toHaveLength(1));
    await act(async () => { h.encryptSettles[0].reject(new Error('encrypt boom')); await pending; });
    expect(putCalls()).toHaveLength(0);
    expect(h.result.current.scenarios.find(s => s.id === 'existing-default')!.data).toEqual(before);
    expect(h.result.current.saveStatus).toBe('error');
    // 잠금이 풀리면 폐기가 다시 가능해야 한다(네트워크 미발송).
    await waitFor(() => expect(h.result.current.conflictReloadBlockedByInFlightSave).toBe(false));
    const draft = h.result.current.conflictDraft!;
    act(() => { h.result.current.handleDiscardConflictDraft(); });
    expect(h.result.current.conflictDraft).toBeNull();
    expect(draft).toBeDefined();
  }, 30000);

  test('PUT 500(보낸 뒤 불명확)은 sticky 미확정이라 폐기·GET을 계속 차단한다', async () => {
    const h = await setupConflict();
    h.deferEncrypt();
    let pending: Promise<boolean> | undefined;
    act(() => { pending = h.result.current.handleUpdateScenarioData('existing-default', importedWithAge(66)); });
    await waitFor(() => expect(h.encryptSettles).toHaveLength(1));
    await act(async () => { h.encryptSettles[0].resolve(encrypted); });
    await waitFor(() => expect(putCalls()).toHaveLength(1));
    await act(async () => { h.putSettles[0].resolve(errPut(500)); await pending; });
    expect(h.result.current.saveStatus).toBe('error');
    expect(h.result.current.conflictReloadBlockedByInFlightSave).toBe(true);
    const draft = h.result.current.conflictDraft!;
    const getsBefore = getCalls().length;
    act(() => { h.result.current.handleDiscardConflictDraft(); });
    act(() => { h.result.current.handleRetryLoadWithConfirmation(true, draft); });
    await act(async () => { await new Promise(r => setTimeout(r, 30)); });
    expect(getCalls()).toHaveLength(getsBefore);
    expect(h.result.current.conflictDraft?.params).toBe(draft.params);
  }, 30000);

  test('PUT 네트워크 예외(보낸 뒤 불명확)도 sticky 미확정이다', async () => {
    const h = await setupConflict();
    h.deferEncrypt();
    let pending: Promise<boolean> | undefined;
    act(() => { pending = h.result.current.handleUpdateScenarioData('existing-default', importedWithAge(66)); });
    await waitFor(() => expect(h.encryptSettles).toHaveLength(1));
    await act(async () => { h.encryptSettles[0].resolve(encrypted); });
    await waitFor(() => expect(putCalls()).toHaveLength(1));
    await act(async () => { h.putSettles[0].reject(new Error('network down')); await pending; });
    expect(h.result.current.conflictReloadBlockedByInFlightSave).toBe(true);
  }, 30000);

  test('PUT 대기 중 활성 시나리오 편집이 있으면 성공 응답이 최신 편집을 덮지 않고 미저장 상태로 남는다', async () => {
    const h = await setupLoadedOnly();
    await waitFor(() => expect(h.result.current.activeScenarioId).toBe('existing-default'));
    const original = structuredClone(h.result.current.scenarios.find(s => s.id === 'existing-default')!.data);
    const edited: SimulationParams = {
      ...original,
      userProfile: { ...original.userProfile, currentAge: 77 },
      assets: original.assets.length > 0
        ? original.assets.map((a, i) => (i === 0 ? { ...a, quantity: a.quantity + 10 } : a))
        : [{ id: 'edited-asset', type: 'etf', ticker: 'VOO', name: 'VOO', quantity: 10, averagePrice: 100, totalReturn: 8, dividendYield: 1, monthlyContribution: 0, reinvestDividend: true, currency: 'USD' }],
    };
    let pending: Promise<boolean> | undefined;
    act(() => { pending = h.result.current.handleUpdateScenarioData('existing-default', importedWithAge(66)); });
    await waitFor(() => expect(putCalls()).toHaveLength(1));
    // PUT이 응답 대기 중일 때 사용자가 같은 활성 시나리오를 편집한다.
    act(() => { h.result.current.handleUpdateActiveParams(() => structuredClone(edited)); });
    expect(h.result.current.scenarios.find(s => s.id === 'existing-default')!.data).toEqual(edited);

    await act(async () => { h.putSettles[0].resolve(okPut()); await pending; });

    // import 성공 응답이 시작 시점 newData(나이 66)로 화면을 덮으면 안 된다.
    expect(h.result.current.scenarios.find(s => s.id === 'existing-default')!.data).toEqual(edited);
    // 최신 편집은 아직 서버에 반영되지 않았으므로 저장됨으로 거짓 표시하지 않는다.
    expect(h.result.current.saveStatus).not.toBe('success');
    const unload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);

    // 편집의 후속 저장이 나가고, 성공하면 비로소 저장됨이 된다.
    await waitFor(() => expect(h.putSettles).toHaveLength(2), { timeout: 10000 });
    await act(async () => { h.putSettles[1].resolve(okPut()); });
    await waitFor(() => expect(h.result.current.saveStatus).toBe('success'));
    expect(h.result.current.scenarios.find(s => s.id === 'existing-default')!.data).toEqual(edited);
    const unloadAfterSave = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unloadAfterSave);
    expect(unloadAfterSave.defaultPrevented).toBe(false);
  }, 30000);

  test('PUT 응답 대기 중 계정 전환 뒤에는 성공 응답이 UI를 바꾸지 않는다', async () => {
    const h = await setupConflict();
    const before = structuredClone(h.result.current.scenarios.find(s => s.id === 'existing-default')!.data);
    h.deferEncrypt();
    let pending: Promise<boolean> | undefined;
    act(() => { pending = h.result.current.handleUpdateScenarioData('existing-default', importedWithAge(66)); });
    await waitFor(() => expect(h.encryptSettles).toHaveLength(1));
    await act(async () => { h.encryptSettles[0].resolve(encrypted); });
    await waitFor(() => expect(putCalls()).toHaveLength(1));
    signedIn('user-2');
    h.rerender();
    await loadedOnly(h);
    await act(async () => { h.putSettles[0].resolve(okPut()); await pending; });
    expect(h.result.current.scenarios.find(s => s.id === 'existing-default')!.data).toEqual(before);
    expect(h.result.current.saveStatus).not.toBe('success');
  }, 30000);
});
