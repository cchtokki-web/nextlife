import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import type { SimulationParams } from '@/core/entities/types';
import { scenarioAnalysisHash } from '@/core/utils/scenarioAnalysisHash';

// useSession은 훅 전체 분기의 입구다. 테스트마다 값을 갈아 끼운다.
const sessionState = { data: null as unknown, status: 'loading' as string };
const signOut = vi.fn();
vi.mock('next-auth/react', () => ({
  useSession: () => sessionState,
  signOut: (...args: unknown[]) => signOut(...args),
}));

// 암복호화는 WebCrypto가 필요해 jsdom에서 그대로 돌릴 수 없다. 그 둘만 대역으로 바꾸고
// 나머지는 실물을 쓴다 — 특히 형태 판정(isEncryptedPayload)은 규칙을 복제하면 안 된다.
// 복제본은 원본이 강화될 때(예: iterations 검증 추가) 조용히 어긋나고, 그러면 이 파일의
// needsKeyRestore 테스트 전체가 실제와 다른 분기를 통과시킨다.
const decryptData = vi.fn();
const encryptData = vi.fn();
vi.mock('@/core/utils/crypto', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/core/utils/crypto')>(),
  decryptData: (...args: unknown[]) => decryptData(...args),
  encryptData: (...args: unknown[]) => encryptData(...args),
}));

const loadParams = vi.fn();
const saveParams = vi.fn();
vi.mock('@/infrastructure/storage/localStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/infrastructure/storage/localStore')>();
  return {
    ...actual,
    loadParams: () => loadParams(),
    saveParams: (p: SimulationParams) => saveParams(p),
  };
});

import { useScenarios } from '@/web/features/Scenario/useScenarios';
import { initialParams } from '@/infrastructure/storage/localStore';
import { isEncryptedPayload } from '@/core/utils/crypto';
import { activeScenarioKeyName, LOCAL_ANALYZED_AT_KEY } from '@/infrastructure/storage/storageKeys';

const USER_ID = 'user-1';
const KEY_NAME = `nextlife_e2ee_key_${USER_ID}`;

function signedIn() {
  sessionState.data = { user: { id: USER_ID, email: 'a@b.c' } };
  sessionState.status = 'authenticated';
}
function signedOut() {
  sessionState.data = null;
  sessionState.status = 'unauthenticated';
}

const encrypted = { isEncrypted: true, ciphertext: 'x', iv: 'y' };

// fetch 대역. 경로별로 응답을 지정하고, 지정하지 않은 경로는 빈 성공으로 답한다.
function mockFetch(routes: Record<string, unknown>) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${url}`;
    let body = routes[key] ?? routes[url] ?? { success: true };
    if (url === '/api/scenarios' && !init?.method && body && typeof body === 'object' && !('securityKeyResetPending' in body)) {
      body = { securityKeyResetPending: false, ...body };
    }
    return { ok: true, json: async () => body } as unknown as Response;
  });
}

type FetchCall = [string, RequestInit | undefined];
const fetchCalls = () => (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls as FetchCall[];
const sendKeyCalls = () => fetchCalls().filter(([url]) => url === '/api/user/send-backup-key');
const scenarioPostCalls = () =>
  fetchCalls().filter(([url, init]) => url === '/api/scenarios' && init?.method === 'POST');
// 시나리오 데이터를 서버로 올리는 요청. 마지막 선택을 기록하는 PUT과 구분해야 한다 —
// "저장이 나가지 않아야 한다"는 단언이 후자까지 세면 데이터와 무관한 요청에 걸려 넘어진다.
const isScenarioPut = ([url, init]: FetchCall) =>
  String(url).startsWith('/api/scenarios') && init?.method === 'PUT';
const selectionPutBodies = () =>
  fetchCalls()
    .filter(([url]) => url === '/api/user/active-scenario')
    .map(([, init]) => JSON.parse(String(init?.body)) as {
      scenarioId?: string;
      compareScenarioIds?: string[];
    });
const activeScenarioPuts = () =>
  selectionPutBodies()
    .filter((body) => body.scenarioId !== undefined)
    .map((body) => body.scenarioId as string);
const comparePuts = () =>
  selectionPutBodies()
    .filter((body) => body.compareScenarioIds !== undefined)
    .map((body) => body.compareScenarioIds as string[]);
/** 분석 표시만 바꾸는 PUT. 시나리오 데이터 저장과 구분해야 한다. */
const analyzedPuts = () =>
  fetchCalls()
    .filter(([url, init]) => String(url).startsWith('/api/scenarios/') && init?.method === 'PUT')
    .map(([url, init]) => [
      String(url),
      JSON.parse(String(init?.body)) as { analyzed?: boolean; analyzedParamsHash?: string | null },
    ] as const)
    .filter(([, body]) => body.analyzed !== undefined);

let consoleError: ReturnType<typeof vi.spyOn>;
let consoleWarn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  localStorage.clear();
  loadParams.mockReturnValue(null);
  saveParams.mockReset();
  decryptData.mockReset();
  encryptData.mockReset();
  signOut.mockReset();
  signOut.mockResolvedValue(undefined);
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('fetch', mockFetch({}));
});

afterEach(() => {
  consoleError.mockRestore();
  consoleWarn.mockRestore();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('load isolation and duplicate defaults', () => {
  test('keeps original names for duplicate defaults without writes', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'ABCDEF');
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': {
      securityKeyResetPending: true,
      data: ['first', 'second'].map((name, i) => ({ id: `s${i}`, name, isDefault: true, data: initialParams })),
    } }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(result.current.scenarios.map(s => s.name)).toEqual(['first', 'second']);
    expect(fetchCalls().filter(([, init]) => init?.method && init.method !== 'GET')).toEqual([]);
  });

  test('an old decrypt cannot overwrite a later account, even after A to B to A', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'ABCDEF');
    localStorage.setItem('nextlife_e2ee_key_user-2', 'GHIJKL');
    let resolveOld!: (value: SimulationParams) => void;
    decryptData.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
      .mockResolvedValue({ ...initialParams, baseExchangeRate: 2222 });
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': {
      securityKeyResetPending: true,
      data: [{ id: 's1', name: 'original', isDefault: true, data: encrypted }],
    } }));
    const { result, rerender } = renderHook(() => useScenarios());
    await waitFor(() => expect(resolveOld).toBeDefined());
    sessionState.data = { user: { id: 'user-2' } };
    rerender();
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    signedIn();
    rerender();
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    await act(async () => resolveOld({ ...initialParams, baseExchangeRate: 1111 }));
    expect(result.current.activeParams.baseExchangeRate).toBe(2222);
    expect(fetchCalls().filter(([, init]) => init?.method && init.method !== 'GET')).toEqual([]);
  });
});

describe('handleRestoreKey account-switch invalidation', () => {
  const keyNameFor = (id: string) => `nextlife_e2ee_key_${id}`;
  const backedUpNameFor = (id: string) => `nextlife_e2ee_backed_up_${id}`;
  const switchTo = (rerender: () => void, id: string) => {
    sessionState.data = { user: { id } };
    sessionState.status = 'authenticated';
    rerender();
  };
  // A has an encrypted scenario and no stored key, so it waits in needsKeyRestore.
  // The returned promise stays pending until the deferred decrypt settles.
  const startDelayedRestore = async (result: { current: ReturnType<typeof useScenarios> }, rerender: () => void) => {
    let resolveDecrypt!: (value: SimulationParams) => void;
    let rejectDecrypt!: (reason?: unknown) => void;
    decryptData.mockImplementationOnce(() => new Promise((resolve, reject) => {
      resolveDecrypt = resolve;
      rejectDecrypt = reject;
    }));
    let restorePromise: Promise<boolean> | undefined;
    act(() => { restorePromise = result.current.handleRestoreKey('ABC123'); });
    await waitFor(() => expect(resolveDecrypt).toBeDefined());
    return { restorePromise: restorePromise!, resolveDecrypt, rejectDecrypt, rerender };
  };
  const makeAlertSpy = () => vi.spyOn(window, 'alert').mockImplementation(() => {});
  const keyStorageWrites = (writes: ReturnType<typeof vi.spyOn<Storage, 'setItem'>>) =>
    writes.mock.calls.filter(([key]) =>
      [keyNameFor(USER_ID), backedUpNameFor(USER_ID), keyNameFor('user-2'), backedUpNameFor('user-2')].includes(key));
  const bStateOf = (result: { current: ReturnType<typeof useScenarios> }) => ({
    localKey: result.current.localKey,
    needsKeyRestore: result.current.needsKeyRestore,
    restoreError: result.current.restoreError,
    restoreUnverifiable: result.current.restoreUnverifiable,
    scenarios: result.current.scenarios.length,
  });
  const encryptedBody = () => ({
    data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }],
    e2eeEnabled: true,
    securityKeyResetPending: false,
  });
  const okResponse = (body: unknown = encryptedBody()) =>
    ({ ok: true, json: async () => body } as unknown as Response);
  // The restore's own /api/scenarios call is the first one against the replacement
  // fetch; later calls (B's load after a switch) answer with an encrypted payload
  // so B waits for a key instead of issuing one and writing storage.
  const startDeferredFetchRestore = async (
    result: { current: ReturnType<typeof useScenarios> },
  ) => {
    let settleFetch!: { resolve: (value: Response) => void; reject: (reason?: unknown) => void };
    let restoreCalls = 0;
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/scenarios' && restoreCalls === 0) {
        restoreCalls += 1;
        return new Promise<Response>((resolve, reject) => { settleFetch = { resolve, reject }; });
      }
      return Promise.resolve(okResponse());
    }));
    let restorePromise: Promise<boolean> | undefined;
    act(() => { restorePromise = result.current.handleRestoreKey('ABC123'); });
    await waitFor(() => expect(settleFetch).toBeDefined());
    return { restorePromise: restorePromise!, settleFetch };
  };
  const startDeferredJsonRestore = async (
    result: { current: ReturnType<typeof useScenarios> },
  ) => {
    let settleJson!: { resolve: (value: unknown) => void; reject: (reason?: unknown) => void };
    let restoreCalls = 0;
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/scenarios' && restoreCalls === 0) {
        restoreCalls += 1;
        return Promise.resolve({
          ok: true,
          json: () => new Promise((resolve, reject) => { settleJson = { resolve, reject }; }),
        } as unknown as Response);
      }
      return Promise.resolve(okResponse());
    }));
    let restorePromise: Promise<boolean> | undefined;
    act(() => { restorePromise = result.current.handleRestoreKey('ABC123'); });
    await waitFor(() => expect(settleJson).toBeDefined());
    return { restorePromise: restorePromise!, settleJson };
  };

  test('a late successful restore for A does not write A keys or change B UI state', async () => {
    signedIn();
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': { data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }], e2eeEnabled: true } }));
    const { result, rerender } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));
    const { restorePromise, resolveDecrypt } = await startDelayedRestore(result, rerender);
    switchTo(rerender, 'user-2');
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    const bState = { localKey: result.current.localKey, needsKeyRestore: result.current.needsKeyRestore, restoreError: result.current.restoreError, scenarios: result.current.scenarios.length };
    let restored: boolean | undefined;
    await act(async () => { resolveDecrypt(initialParams); restored = await restorePromise; });
    expect(restored).toBe(false);
    expect(localStorage.getItem(keyNameFor(USER_ID))).toBeNull();
    expect(localStorage.getItem(backedUpNameFor(USER_ID))).toBeNull();
    expect(localStorage.getItem(keyNameFor('user-2'))).toBeNull();
    expect(result.current.localKey).toBe(bState.localKey);
    expect(result.current.needsKeyRestore).toBe(bState.needsKeyRestore);
    expect(result.current.restoreError).toBe(bState.restoreError);
    expect(result.current.scenarios).toHaveLength(bState.scenarios);
  });

  test('a late failed restore for A does not show an error on B', async () => {
    signedIn();
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': { data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }], e2eeEnabled: true } }));
    const { result, rerender } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));
    const { restorePromise, rejectDecrypt } = await startDelayedRestore(result, rerender);
    switchTo(rerender, 'user-2');
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    let restored: boolean | undefined;
    await act(async () => { rejectDecrypt(new Error('bad key')); restored = await restorePromise; });
    expect(restored).toBe(false);
    expect(result.current.restoreError).toBeNull();
    expect(result.current.needsKeyRestore).toBe(true);
    expect(localStorage.getItem(keyNameFor(USER_ID))).toBeNull();
    expect(localStorage.getItem(keyNameFor('user-2'))).toBeNull();
  });

  test('A to B to A still invalidates the first restore', async () => {
    signedIn();
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': { data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }], e2eeEnabled: true } }));
    const { result, rerender } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));
    const alertSpy = makeAlertSpy();
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const { restorePromise, resolveDecrypt } = await startDelayedRestore(result, rerender);
    switchTo(rerender, 'user-2');
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    switchTo(rerender, USER_ID);
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));
    let restored: boolean | undefined;
    await act(async () => { resolveDecrypt(initialParams); restored = await restorePromise; });
    expect(restored).toBe(false);
    expect(alertSpy).not.toHaveBeenCalled();
    expect(keyStorageWrites(writes)).toEqual([]);
    expect(localStorage.getItem(keyNameFor(USER_ID))).toBeNull();
    expect(localStorage.getItem(backedUpNameFor(USER_ID))).toBeNull();
    expect(localStorage.getItem(keyNameFor('user-2'))).toBeNull();
    expect(localStorage.getItem(backedUpNameFor('user-2'))).toBeNull();
    expect(result.current.localKey).toBeNull();
    expect(result.current.needsKeyRestore).toBe(true);
    writes.mockRestore();
    alertSpy.mockRestore();
  });

  test('two encrypted scenarios: first decrypt fails and second succeeds after A to B switch', async () => {
    signedIn();
    const aBody = {
      data: [
        { id: 's1', name: 'first', isDefault: true, data: encrypted },
        { id: 's2', name: 'second', isDefault: false, data: encrypted },
      ],
      e2eeEnabled: true,
      securityKeyResetPending: false,
    };
    const bBody = {
      data: [
        { id: 'b1', name: 'B-first', isDefault: false, data: encrypted },
        { id: 'b2', name: 'B-second', isDefault: false, data: encrypted },
      ],
      e2eeEnabled: true,
      securityKeyResetPending: false,
    };
    // The first two /api/scenarios GETs are A's load and the restore's own fetch.
    // Every later call — B's load and any unrelated fetch (e.g. /api/etfs) —
    // goes through the original mockFetch helper with B's normal response.
    const baseFetch = mockFetch({ '/api/scenarios': bBody });
    let scenarioCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/scenarios' && !init?.method && scenarioCalls < 2) {
        scenarioCalls += 1;
        return { ok: true, json: async () => aBody } as unknown as Response;
      }
      return baseFetch(url, init);
    }));
    const { result, rerender } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));
    let resolveSecond!: (value: SimulationParams) => void;
    decryptData
      .mockRejectedValueOnce(new Error('first decrypt failed'))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve; }));
    const alertSpy = makeAlertSpy();
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    let restorePromise: Promise<boolean> | undefined;
    act(() => { restorePromise = result.current.handleRestoreKey('ABC123'); });
    await waitFor(() => expect(resolveSecond).toBeDefined());
    switchTo(rerender, 'user-2');
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    const before = bStateOf(result);
    const bScenarios = result.current.scenarios.map(s => ({
      id: s.id,
      name: s.name,
      data: JSON.parse(JSON.stringify(s.data)) as SimulationParams,
    }));
    expect(bScenarios).toEqual([
      { id: 'b1', name: 'B-first', data: initialParams },
      { id: 'b2', name: 'B-second', data: initialParams },
    ]);
    let restored: boolean | undefined;
    await act(async () => { resolveSecond(initialParams); restored = await restorePromise; });
    expect(restored).toBe(false);
    expect(result.current.scenarios.map(s => ({
      id: s.id,
      name: s.name,
      data: JSON.parse(JSON.stringify(s.data)) as SimulationParams,
    }))).toEqual(bScenarios);
    expect(alertSpy).not.toHaveBeenCalled();
    expect(keyStorageWrites(writes)).toEqual([]);
    expect(localStorage.getItem(keyNameFor(USER_ID))).toBeNull();
    expect(localStorage.getItem(backedUpNameFor(USER_ID))).toBeNull();
    expect(localStorage.getItem(keyNameFor('user-2'))).toBeNull();
    expect(localStorage.getItem(backedUpNameFor('user-2'))).toBeNull();
    expect(bStateOf(result)).toEqual(before);
    writes.mockRestore();
    alertSpy.mockRestore();
  });

  test('fetch pending across A to B switch: late success does not touch B or write keys', async () => {
    signedIn();
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': { data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }], e2eeEnabled: true } }));
    const { result, rerender } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));
    const alertSpy = makeAlertSpy();
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const { restorePromise, settleFetch } = await startDeferredFetchRestore(result);
    switchTo(rerender, 'user-2');
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    const before = bStateOf(result);
    let restored: boolean | undefined;
    await act(async () => { settleFetch.resolve(okResponse()); restored = await restorePromise; });
    expect(restored).toBe(false);
    expect(bStateOf(result)).toEqual(before);
    expect(alertSpy).not.toHaveBeenCalled();
    expect(keyStorageWrites(writes)).toEqual([]);
    expect(localStorage.getItem(keyNameFor(USER_ID))).toBeNull();
    expect(localStorage.getItem(backedUpNameFor(USER_ID))).toBeNull();
    expect(localStorage.getItem(keyNameFor('user-2'))).toBeNull();
    expect(localStorage.getItem(backedUpNameFor('user-2'))).toBeNull();
    writes.mockRestore();
    alertSpy.mockRestore();
  });

  test('fetch pending across A to B switch: late rejection does not show an error on B', async () => {
    signedIn();
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': { data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }], e2eeEnabled: true } }));
    const { result, rerender } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));
    const alertSpy = makeAlertSpy();
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const { restorePromise, settleFetch } = await startDeferredFetchRestore(result);
    switchTo(rerender, 'user-2');
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    const before = bStateOf(result);
    let restored: boolean | undefined;
    await act(async () => { settleFetch.reject(new Error('offline')); restored = await restorePromise; });
    expect(restored).toBe(false);
    expect(bStateOf(result)).toEqual(before);
    expect(result.current.restoreError).toBeNull();
    expect(alertSpy).not.toHaveBeenCalled();
    expect(keyStorageWrites(writes)).toEqual([]);
    expect(localStorage.getItem(keyNameFor(USER_ID))).toBeNull();
    expect(localStorage.getItem(backedUpNameFor(USER_ID))).toBeNull();
    expect(localStorage.getItem(keyNameFor('user-2'))).toBeNull();
    expect(localStorage.getItem(backedUpNameFor('user-2'))).toBeNull();
    writes.mockRestore();
    alertSpy.mockRestore();
  });

  test('response.json pending across A to B switch: late success does not touch B or write keys', async () => {
    signedIn();
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': { data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }], e2eeEnabled: true } }));
    const { result, rerender } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));
    const alertSpy = makeAlertSpy();
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const { restorePromise, settleJson } = await startDeferredJsonRestore(result);
    switchTo(rerender, 'user-2');
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    const before = bStateOf(result);
    let restored: boolean | undefined;
    await act(async () => { settleJson.resolve(encryptedBody()); restored = await restorePromise; });
    expect(restored).toBe(false);
    expect(bStateOf(result)).toEqual(before);
    expect(alertSpy).not.toHaveBeenCalled();
    expect(keyStorageWrites(writes)).toEqual([]);
    expect(localStorage.getItem(keyNameFor(USER_ID))).toBeNull();
    expect(localStorage.getItem(backedUpNameFor(USER_ID))).toBeNull();
    expect(localStorage.getItem(keyNameFor('user-2'))).toBeNull();
    expect(localStorage.getItem(backedUpNameFor('user-2'))).toBeNull();
    writes.mockRestore();
    alertSpy.mockRestore();
  });

  test('response.json pending across A to B switch: late rejection does not show an error on B', async () => {
    signedIn();
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': { data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }], e2eeEnabled: true } }));
    const { result, rerender } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));
    const alertSpy = makeAlertSpy();
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const { restorePromise, settleJson } = await startDeferredJsonRestore(result);
    switchTo(rerender, 'user-2');
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    const before = bStateOf(result);
    let restored: boolean | undefined;
    await act(async () => { settleJson.reject(new Error('bad json')); restored = await restorePromise; });
    expect(restored).toBe(false);
    expect(bStateOf(result)).toEqual(before);
    expect(result.current.restoreError).toBeNull();
    expect(alertSpy).not.toHaveBeenCalled();
    expect(keyStorageWrites(writes)).toEqual([]);
    expect(localStorage.getItem(keyNameFor(USER_ID))).toBeNull();
    expect(localStorage.getItem(backedUpNameFor(USER_ID))).toBeNull();
    expect(localStorage.getItem(keyNameFor('user-2'))).toBeNull();
    expect(localStorage.getItem(backedUpNameFor('user-2'))).toBeNull();
    writes.mockRestore();
    alertSpy.mockRestore();
  });

  test('fetch pending across unmount: late success writes nothing and does not alert', async () => {
    signedIn();
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': { data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }], e2eeEnabled: true } }));
    const { result, unmount } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));
    const alertSpy = makeAlertSpy();
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const { restorePromise, settleFetch } = await startDeferredFetchRestore(result);
    act(() => unmount());
    let restored: boolean | undefined;
    await act(async () => { settleFetch.resolve(okResponse()); restored = await restorePromise; });
    expect(restored).toBe(false);
    expect(alertSpy).not.toHaveBeenCalled();
    expect(keyStorageWrites(writes)).toEqual([]);
    expect(localStorage.getItem(keyNameFor(USER_ID))).toBeNull();
    expect(localStorage.getItem(backedUpNameFor(USER_ID))).toBeNull();
    writes.mockRestore();
    alertSpy.mockRestore();
  });

  test('fetch pending across unmount: late rejection writes nothing and does not alert', async () => {
    signedIn();
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': { data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }], e2eeEnabled: true } }));
    const { result, unmount } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));
    const alertSpy = makeAlertSpy();
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const { restorePromise, settleFetch } = await startDeferredFetchRestore(result);
    act(() => unmount());
    let restored: boolean | undefined;
    await act(async () => { settleFetch.reject(new Error('offline')); restored = await restorePromise; });
    expect(restored).toBe(false);
    expect(consoleError).not.toHaveBeenCalled();
    expect(alertSpy).not.toHaveBeenCalled();
    expect(keyStorageWrites(writes)).toEqual([]);
    expect(localStorage.getItem(keyNameFor(USER_ID))).toBeNull();
    expect(localStorage.getItem(backedUpNameFor(USER_ID))).toBeNull();
    writes.mockRestore();
    alertSpy.mockRestore();
  });

  test('decrypt pending across unmount: late success writes nothing and does not alert', async () => {
    signedIn();
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': { data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }], e2eeEnabled: true } }));
    const { result, rerender, unmount } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));
    const alertSpy = makeAlertSpy();
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const { restorePromise, resolveDecrypt } = await startDelayedRestore(result, rerender);
    act(() => unmount());
    let restored: boolean | undefined;
    await act(async () => { resolveDecrypt(initialParams); restored = await restorePromise; });
    expect(restored).toBe(false);
    expect(alertSpy).not.toHaveBeenCalled();
    expect(keyStorageWrites(writes)).toEqual([]);
    expect(localStorage.getItem(keyNameFor(USER_ID))).toBeNull();
    expect(localStorage.getItem(backedUpNameFor(USER_ID))).toBeNull();
    writes.mockRestore();
    alertSpy.mockRestore();
  });

  test('decrypt pending across unmount: late rejection writes nothing and does not alert', async () => {
    signedIn();
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': {
      data: [
        { id: 's1', name: 'first', isDefault: true, data: encrypted },
        { id: 's2', name: 'second', isDefault: false, data: encrypted },
      ],
      e2eeEnabled: true,
    } }));
    const { result, unmount } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));
    const alertSpy = makeAlertSpy();
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    let rejectDecrypt!: (reason?: unknown) => void;
    decryptData.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectDecrypt = reject; }));
    let restorePromise: Promise<boolean> | undefined;
    act(() => { restorePromise = result.current.handleRestoreKey('ABC123'); });
    await waitFor(() => expect(rejectDecrypt).toBeDefined());
    act(() => unmount());
    let restored: boolean | undefined;
    await act(async () => { rejectDecrypt(new Error('bad key')); restored = await restorePromise; });
    expect(restored).toBe(false);
    expect(decryptData).toHaveBeenCalledTimes(1);
    expect(alertSpy).not.toHaveBeenCalled();
    expect(keyStorageWrites(writes)).toEqual([]);
    expect(localStorage.getItem(keyNameFor(USER_ID))).toBeNull();
    expect(localStorage.getItem(backedUpNameFor(USER_ID))).toBeNull();
    writes.mockRestore();
    alertSpy.mockRestore();
  });

  test('pendingLegacyData restore completing after a switch does not touch B or write A keys', async () => {
    signedIn();
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': { data: [], pendingLegacyData: encrypted, e2eeEnabled: true, securityKeyResetPending: true } }));
    const { result, rerender } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));
    const { restorePromise, resolveDecrypt } = await startDelayedRestore(result, rerender);
    switchTo(rerender, 'user-2');
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    let restored: boolean | undefined;
    await act(async () => { resolveDecrypt(initialParams); restored = await restorePromise; });
    expect(restored).toBe(false);
    expect(localStorage.getItem(keyNameFor(USER_ID))).toBeNull();
    expect(result.current.localKey).toBeNull();
  });

  test('pendingLegacyData restore failing after a switch does not show an error on B', async () => {
    signedIn();
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': { data: [], pendingLegacyData: encrypted, e2eeEnabled: true, securityKeyResetPending: true } }));
    const { result, rerender } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));
    const { restorePromise, rejectDecrypt } = await startDelayedRestore(result, rerender);
    switchTo(rerender, 'user-2');
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    let restored: boolean | undefined;
    await act(async () => { rejectDecrypt(new Error('bad key')); restored = await restorePromise; });
    expect(restored).toBe(false);
    expect(result.current.restoreError).toBeNull();
    expect(localStorage.getItem(keyNameFor(USER_ID))).toBeNull();
  });

  test('a delayed restore on the same account still succeeds', async () => {
    signedIn();
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': { data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }], e2eeEnabled: true } }));
    const { result, rerender } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));
    const { restorePromise, resolveDecrypt } = await startDelayedRestore(result, rerender);
    let restored: boolean | undefined;
    await act(async () => { resolveDecrypt(initialParams); restored = await restorePromise; });
    expect(restored).toBe(true);
    expect(localStorage.getItem(keyNameFor(USER_ID))).toBe('ABC123');
    expect(localStorage.getItem(backedUpNameFor(USER_ID))).toBe('true');
    expect(result.current.localKey).toBe('ABC123');
  });
});

describe('pending reset issuance safety', () => {
  test('encrypted pending legacy can be restored with the existing key without writes', async () => {
    const { webcrypto } = await import('node:crypto');
    Object.defineProperty(window.crypto, 'subtle', { configurable: true, value: webcrypto.subtle });
    const crypto = await vi.importActual<typeof import('@/core/utils/crypto')>('@/core/utils/crypto');
    const payload = await crypto.encryptData({ ...initialParams, baseExchangeRate: 1234 }, 'ABCDEF', USER_ID);
    decryptData.mockImplementation(crypto.decryptData);
    signedIn();
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': {
      data: [], pendingLegacyData: payload, e2eeEnabled: true, securityKeyResetPending: true,
    } }));
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(result.current.needsKeyRestore).toBe(true);
    let restored = true;
    await act(async () => { restored = await result.current.handleRestoreKey('WRONG1'); });
    expect(restored).toBe(false);
    expect(result.current.scenarios).toHaveLength(0);
    expect(writes).not.toHaveBeenCalled();
    await act(async () => { restored = await result.current.handleRestoreKey('ABCDEF'); });
    expect(restored).toBe(true);
    expect(result.current.readOnly).toBe(true);
    expect(result.current.activeParams.baseExchangeRate).toBe(1234);
    act(() => result.current.handleUpdateActiveParams({ ...result.current.activeParams, baseExchangeRate: 9999 }));
    expect(result.current.activeParams.baseExchangeRate).toBe(1234);
    expect(writes).not.toHaveBeenCalled();
    expect(fetchCalls().filter(([, init]) => init?.method && init.method !== 'GET')).toEqual([]);
  });
  test('decrypted malformed legacy payload does not unlock or write', async () => {
    const { webcrypto } = await import('node:crypto');
    Object.defineProperty(window.crypto, 'subtle', { configurable: true, value: webcrypto.subtle });
    const crypto = await vi.importActual<typeof import('@/core/utils/crypto')>('@/core/utils/crypto');
    const payload = await crypto.encryptData({ userProfile: {} }, 'ABCDEF', USER_ID);
    decryptData.mockImplementation(crypto.decryptData);
    signedIn();
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': {
      data: [], pendingLegacyData: payload, securityKeyResetPending: true,
    } }));
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));
    let restored = true;
    await act(async () => { restored = await result.current.handleRestoreKey('ABCDEF'); });
    expect(restored).toBe(false);
    expect(result.current.needsKeyRestore).toBe(true);
    expect(result.current.scenarios).toHaveLength(0);
    expect(result.current.restoreError).toBeTruthy();
    expect(writes).not.toHaveBeenCalled();
    expect(fetchCalls().filter(([, init]) => init?.method && init.method !== 'GET')).toEqual([]);
  });
  test('pending plaintext is available without a key, without storage or server writes', async () => {
    signedIn();
    const params = { ...initialParams, baseExchangeRate: 1234 };
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': {
      data: [{ id: 's1', name: 'existing', isDefault: true, data: params }],
      e2eeEnabled: true, securityKeyResetPending: true,
    } }));
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(result.current.loadError).toBeNull();
    expect(result.current.needsKeyRestore).toBe(false);
    expect(result.current.readOnly).toBe(true);
    expect(result.current.activeParams.baseExchangeRate).toBe(1234);
    act(() => {
      result.current.setActiveScenarioId('s1');
      result.current.handleUpdateActiveParams({ ...params, baseExchangeRate: 9999 });
    });
    expect(result.current.activeParams.baseExchangeRate).toBe(1234);
    expect(writes).not.toHaveBeenCalled();
    expect(fetchCalls().filter(([, init]) => init?.method && init.method !== 'GET')).toEqual([]);
    expect(encryptData).not.toHaveBeenCalled();
  });
  test('separately returned pending legacy plaintext is readable without creating a server scenario', async () => {
    signedIn();
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': {
      data: [], pendingLegacyData: { ...initialParams, baseExchangeRate: 1234 },
      securityKeyResetPending: true,
    } }));
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(result.current.loadError).toBeNull();
    expect(result.current.readOnly).toBe(true);
    expect(result.current.activeParams.baseExchangeRate).toBe(1234);
    expect(writes).not.toHaveBeenCalled();
    expect(fetchCalls().filter(([, init]) => init?.method && init.method !== 'GET')).toEqual([]);
  });
  test('pending malformed encryption marker is not treated as plaintext', async () => {
    signedIn();
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': {
      data: [{ id: 's1', name: 'x', data: { ...initialParams, isEncrypted: true } }],
      securityKeyResetPending: true,
    } }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(result.current.loadError).toBeTruthy();
    expect(result.current.scenarios).toHaveLength(0);
  });
  test('stale local key and plaintext scenario cannot be edited or autosaved', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'STALE1');
    localStorage.setItem(`nextlife_e2ee_backed_up_${USER_ID}`, 'true');
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': {
      securityKeyResetPending: true, e2eeEnabled: false,
      data: [{ id: 's1', name: 'default', isDefault: true, data: initialParams, createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() }],
    } }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    const original = result.current.activeParams;
    act(() => result.current.handleUpdateActiveParams({ ...original, baseExchangeRate: 9999 }));
    expect(result.current.activeParams.baseExchangeRate).toBe(original.baseExchangeRate);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 1700)); });
    expect(fetchCalls().filter(isScenarioPut)).toHaveLength(0);
    expect(encryptData).not.toHaveBeenCalled();
  });
  test('a stale dev status response after sign out cannot initialize a key', async () => {
    vi.stubEnv('NEXT_PUBLIC_DEV_MODE', 'true');
    signedIn();
    let respond!: (value: Response) => void;
    vi.stubGlobal('fetch', vi.fn((url: string) => url === '/api/scenarios'
      ? new Promise<Response>(resolve => { respond = resolve; })
      : Promise.resolve({ ok: true, json: async () => ({ success: true }) } as Response)));
    const { rerender } = renderHook(() => useScenarios());
    await waitFor(() => expect(respond).toBeDefined());
    signedOut();
    rerender();
    await act(async () => respond({ ok: true, json: async () => ({ data: [], securityKeyResetPending: false }) } as Response));
    expect(localStorage.getItem(KEY_NAME)).toBeNull();
  });

  test('dev mode waits for live status and blocks unknown status', async () => {
    vi.stubEnv('NEXT_PUBLIC_DEV_MODE', 'true');
    signedIn();
    let respond!: (value: Response) => void;
    vi.stubGlobal('fetch', vi.fn((url: string) => url === '/api/scenarios'
      ? new Promise<Response>(resolve => { respond = resolve; })
      : Promise.resolve({ ok: true, json: async () => ({ success: true }) } as Response)));
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(respond).toBeDefined());
    expect(localStorage.getItem(KEY_NAME)).toBeNull();
    expect(writes.mock.calls.filter(([key]) => key === KEY_NAME || key === `nextlife_e2ee_backed_up_${USER_ID}`)).toEqual([]);
    await act(async () => respond({ ok: true, json: async () => ({ data: [], e2eeEnabled: false }) } as Response));
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(result.current.loadError).toBeTruthy();
    expect(localStorage.getItem(KEY_NAME)).toBeNull();
    expect(scenarioPostCalls()).toHaveLength(0);
    expect(sendKeyCalls()).toHaveLength(0);
  });

  test('dev pending account preserves stored key and backup flag without data writes', async () => {
    vi.stubEnv('NEXT_PUBLIC_DEV_MODE', 'true');
    signedIn();
    localStorage.setItem(KEY_NAME, 'WRONG1');
    const backupName = `nextlife_e2ee_backed_up_${USER_ID}`;
    localStorage.setItem(backupName, 'false');
    decryptData.mockRejectedValue(new Error('bad key'));
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': {
      data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }],
      securityKeyResetPending: true, lastActiveScenarioId: 's1',
    } }));
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));
    expect(localStorage.getItem(KEY_NAME)).toBe('WRONG1');
    expect(localStorage.getItem(backupName)).toBe('false');
    expect(result.current.keyNotice).toBeNull();
    expect(writes.mock.calls.filter(([key]) => key === KEY_NAME || key === backupName)).toEqual([]);
    expect(fetchCalls().filter(isScenarioPut)).toHaveLength(0);
    expect(scenarioPostCalls()).toHaveLength(0);
    expect(sendKeyCalls()).toHaveLength(0);
    writes.mockRestore();
    vi.unstubAllEnvs();
  });

  test('dev pending account without a key offers restoration without creating one', async () => {
    vi.stubEnv('NEXT_PUBLIC_DEV_MODE', 'true');
    signedIn();
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': {
      data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }],
      securityKeyResetPending: true, lastActiveScenarioId: 's1',
    } }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));
    expect(localStorage.getItem(KEY_NAME)).toBeNull();
    expect(result.current.localKey).toBeNull();
    expect(scenarioPostCalls()).toHaveLength(0);
    expect(fetchCalls().filter(isScenarioPut)).toHaveLength(0);
    expect(sendKeyCalls()).toHaveLength(0);
    decryptData.mockResolvedValue(initialParams);
    let restored = false;
    await act(async () => { restored = await result.current.handleRestoreKey('ABC123'); });
    expect(restored).toBe(true);
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(false));
    expect(localStorage.getItem(KEY_NAME)).toBe('ABC123');
    vi.unstubAllEnvs();
  });

  test('dev account with confirmed nonpending status initializes its key and loads', async () => {
    vi.stubEnv('NEXT_PUBLIC_DEV_MODE', 'true');
    signedIn();
    decryptData.mockResolvedValue(initialParams);
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': {
      data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }],
      securityKeyResetPending: false, lastActiveScenarioId: 's1',
    } }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(result.current.localKey).toBe('000000');
    expect(localStorage.getItem(KEY_NAME)).toBe('000000');
    expect(result.current.needsKeyRestore).toBe(false);
    vi.unstubAllEnvs();
  });

  test('pending account can restore its existing key without issuing another', async () => {
    signedIn();
    decryptData.mockResolvedValue(initialParams);
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': { data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }], securityKeyResetPending: true } }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));
    let restored = false;
    await act(async () => { restored = await result.current.handleRestoreKey('ABC123'); });
    expect(restored).toBe(true);
    expect(localStorage.getItem(KEY_NAME)).toBe('ABC123');
    expect(sendKeyCalls()).toHaveLength(0);
  });
  test('does not migrate plaintext scenarios for pending accounts with a stored key', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'ABC234');
    localStorage.setItem(`nextlife_e2ee_backed_up_${USER_ID}`, 'true');
    encryptData.mockResolvedValue(encrypted);
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': { data: [{ id: 's1', name: 'existing', isDefault: true, data: initialParams }], securityKeyResetPending: true } }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(fetchCalls().filter(isScenarioPut)).toHaveLength(0);
  });
  test.each([true, undefined])('does not issue a key when server reset status is %s', async (pending) => {
    signedIn();
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': { data: [], e2eeEnabled: false, securityKeyResetPending: pending } }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(localStorage.getItem(KEY_NAME)).toBeNull();
    expect(result.current.localKey).toBeNull();
    expect(result.current.keyNotice).toBeNull();
    expect(sendKeyCalls()).toHaveLength(0);
    expect(scenarioPostCalls()).toHaveLength(0);
    expect(result.current.loadError).toBeTruthy();
  });
});

describe('useScenarios — 비로그인', () => {
  test('저장된 출생연도가 있으면 시나리오 적재 시 현재 연도의 나이로 갱신한다', async () => {
    signedOut();
    loadParams.mockReturnValue({ ...initialParams, birthYear: new Date().getFullYear() - 40,
      userProfile: { ...initialParams.userProfile, currentAge: 39 } });
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(result.current.activeParams.birthYear).toBe(new Date().getFullYear() - 40);
    expect(result.current.activeParams.userProfile.currentAge).toBe(40);
  });
  test('로컬 기본 시나리오를 만들고 로딩을 끝낸다', async () => {
    signedOut();
    const { result } = renderHook(() => useScenarios());

    await waitFor(() => expect(result.current.isLoaded).toBe(true));

    expect(result.current.scenarios).toHaveLength(1);
    expect(result.current.activeScenarioId).toBe('local-default');
    expect(result.current.scenarios[0].isDefault).toBe(true);
  });

  test('저장된 params가 있으면 그것으로 시작한다', async () => {
    signedOut();
    const saved: SimulationParams = {
      ...initialParams,
      userProfile: { ...initialParams.userProfile, currentAge: 41 },
    };
    loadParams.mockReturnValue(saved);

    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));

    expect(result.current.activeParams.userProfile.currentAge).toBe(41);
  });

  test('값을 바꾸면 로컬 저장소에 즉시 저장한다', async () => {
    signedOut();
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    saveParams.mockClear();

    act(() => {
      result.current.handleUpdateActiveParams((prev) => ({
        ...prev,
        userProfile: { ...prev.userProfile, currentAge: 52 },
      }));
    });

    await waitFor(() => expect(saveParams).toHaveBeenCalled());
    expect(result.current.saveStatus).toBe('success');
    expect(result.current.activeParams.userProfile.currentAge).toBe(52);
  });

  test('같은 값을 다시 넣으면 저장하지 않는다', async () => {
    signedOut();
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    saveParams.mockClear();

    act(() => {
      result.current.handleUpdateActiveParams((prev) => ({ ...prev }));
    });

    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(saveParams).not.toHaveBeenCalled();
  });

  // 파일 불러오기는 예전에 `json.userProfile`의 존재만 확인하고 캐스팅해 넘겼다. 그래서
  // 조작된 JSON의 expectancy: 1e9가 상태·엔진·저장소까지 그대로 들어갔고, 그 값은 오류
  // 없이 10억 번 도는 루프가 된다. 다른 로드 경로와 같은 정제를 지나야 한다.
  describe('importScenarioData', () => {
    test('pending reset rejects an import instead of reporting success', async () => {
      signedIn();
      vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': { data: [], securityKeyResetPending: true } }));
      const { result } = renderHook(() => useScenarios());
      await waitFor(() => expect(result.current.isLoaded).toBe(true));
      let imported: unknown;
      await act(async () => { imported = await result.current.importScenarioData('s1', initialParams); });
      expect(imported).toBe(false);
    });
    test('불러온 JSON의 범위 밖 나이를 정제해 저장한다', async () => {
      signedOut();
      const { result } = renderHook(() => useScenarios());
      await waitFor(() => expect(result.current.isLoaded).toBe(true));
      saveParams.mockClear();

      let imported: unknown;
      await act(async () => {
        imported = await result.current.importScenarioData('local-default', {
          ...initialParams,
          userProfile: { ...initialParams.userProfile, expectancy: 1e9 },
        });
      });

      // humanAge는 「보정」이 아니라 기본값 복귀다 — 120으로 깎아 두면 사용자가 넣은 적
      // 없는 기대수명이 계획에 남는다(normalizeSimulationParams의 humanAge 주석).
      expect(result.current.activeParams.userProfile.expectancy)
        .toBe(initialParams.userProfile.expectancy);
      expect(saveParams).toHaveBeenCalled();
      expect(imported).toBe(true);
    });

    test('시나리오 형태가 아닌 값을 넘겨도 기본값으로 복구해 저장한다', async () => {
      signedOut();
      const { result } = renderHook(() => useScenarios());
      await waitFor(() => expect(result.current.isLoaded).toBe(true));

      await act(async () => {
        await result.current.importScenarioData('local-default', { userProfile: 'not-an-object' });
      });

      expect(result.current.activeParams.userProfile.currentAge)
        .toBe(initialParams.userProfile.currentAge);
      expect(Array.isArray(result.current.activeParams.assets)).toBe(true);
    });
  });
});

describe('useScenarios — 로그인', () => {
  const twoScenarios = [
    { id: 's1', name: '기본', isDefault: true, data: initialParams },
    { id: 's2', name: '마지막 선택', isDefault: false, data: initialParams },
  ];

  test('계정에 기록된 마지막 선택을 이 브라우저에 기록이 없어도 복원한다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'KEY123');
    // 다른 기기에서 고른 선택. 이 브라우저의 localStorage는 비어 있다.
    vi.stubGlobal('fetch', mockFetch({
      '/api/scenarios': { data: twoScenarios, lastActiveScenarioId: 's2' },
    }));

    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));

    expect(result.current.activeScenarioId).toBe('s2');
    expect(result.current.activeParams).toBe(result.current.scenarios[1].data);
    // 이미 서버 값과 같으므로 다시 올리지 않는다.
    expect(activeScenarioPuts()).toEqual([]);
  });

  test('계정 값이 브라우저 값보다 우선한다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'KEY123');
    localStorage.setItem(activeScenarioKeyName(USER_ID), 's1');
    vi.stubGlobal('fetch', mockFetch({
      '/api/scenarios': { data: twoScenarios, lastActiveScenarioId: 's2' },
    }));

    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));

    expect(result.current.activeScenarioId).toBe('s2');
    expect(localStorage.getItem(activeScenarioKeyName(USER_ID))).toBe('s2');
  });

  test('계정에 아직 값이 없으면 브라우저 값을 쓰고 그것을 계정으로 올린다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'KEY123');
    localStorage.setItem(activeScenarioKeyName(USER_ID), 's2');
    vi.stubGlobal('fetch', mockFetch({
      '/api/scenarios': { data: twoScenarios, lastActiveScenarioId: null },
    }));

    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));

    expect(result.current.activeScenarioId).toBe('s2');
    await waitFor(() => expect(activeScenarioPuts()).toEqual(['s2']));
  });

  test('선택한 시나리오를 계정과 브라우저 저장소 양쪽에 기록한다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'KEY123');
    vi.stubGlobal('fetch', mockFetch({
      '/api/scenarios': { data: twoScenarios, lastActiveScenarioId: 's1' },
    }));

    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));

    act(() => result.current.setActiveScenarioId('s2'));

    expect(result.current.activeScenarioId).toBe('s2');
    expect(localStorage.getItem(activeScenarioKeyName(USER_ID))).toBe('s2');
    await waitFor(() => expect(activeScenarioPuts()).toEqual(['s2']));
  });

  test('계정 기록이 실패해도 화면의 선택은 그대로다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'KEY123');
    vi.stubGlobal('fetch', vi.fn(async (url: string, _init?: RequestInit) => {
      if (url === '/api/user/active-scenario') throw new Error('offline');
      if (url === '/api/scenarios') {
        return { ok: true, json: async () => ({ data: twoScenarios, lastActiveScenarioId: 's1', securityKeyResetPending: false }) } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));

    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));

    act(() => result.current.setActiveScenarioId('s2'));

    expect(result.current.activeScenarioId).toBe('s2');
    expect(localStorage.getItem(activeScenarioKeyName(USER_ID))).toBe('s2');
  });

  test('기억된 시나리오가 삭제됐으면 첫 시나리오로 복구하고 양쪽의 낡은 값을 교체한다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'KEY123');
    localStorage.setItem(activeScenarioKeyName(USER_ID), 'deleted');
    vi.stubGlobal('fetch', mockFetch({
      '/api/scenarios': {
        data: [{ id: 's1', name: '기본', isDefault: true, data: initialParams }],
        lastActiveScenarioId: 'deleted',
      },
    }));

    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));

    expect(result.current.activeScenarioId).toBe('s1');
    expect(localStorage.getItem(activeScenarioKeyName(USER_ID))).toBe('s1');
    await waitFor(() => expect(activeScenarioPuts()).toEqual(['s1']));
  });

  test('활성 시나리오를 삭제하면 남은 시나리오 중에서 고른다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'KEY123');
    vi.stubGlobal('fetch', mockFetch({
      '/api/scenarios': { data: twoScenarios, lastActiveScenarioId: 's2' },
    }));

    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(result.current.activeScenarioId).toBe('s2');

    await act(async () => {
      await result.current.handleDeleteScenario('s2');
    });

    expect(result.current.activeScenarioId).toBe('s1');
    await waitFor(() => expect(activeScenarioPuts()).toEqual(['s1']));
  });

  // 평문 행은 읽을 수 있지만 그대로 두면 안 된다. 서버에 평문이 하나라도 남아 있는 동안은
  // 그 계정이 키 없이 열리기 때문이다. 다음 편집을 기다리지 않고 지금 암호화해 되돌린다.
  test('평문으로 저장된 시나리오를 읽고 즉시 암호화해 되돌린다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'KEY123');
    encryptData.mockResolvedValue(encrypted);
    vi.stubGlobal('fetch', mockFetch({
      '/api/scenarios': {
        data: [{ id: 's1', name: '내 시나리오', isDefault: true, data: initialParams }],
      },
    }));

    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));

    expect(result.current.scenarios).toHaveLength(1);
    expect(result.current.activeScenarioId).toBe('s1');
    expect(result.current.needsKeyRestore).toBe(false);

    const reencrypt = await waitFor(() => {
      const call = fetchCalls().find(([url, init]) => url === '/api/scenarios/s1' && init?.method === 'PUT');
      expect(call).toBeDefined();
      return call!;
    });
    expect(JSON.parse(reencrypt[1]!.body as string).data).toEqual(encrypted);
  });

  test('암호화된 시나리오를 키로 복호화해 읽는다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'KEY123');
    const secret: SimulationParams = {
      ...initialParams,
      userProfile: { ...initialParams.userProfile, currentAge: 47 },
    };
    decryptData.mockResolvedValue(secret);
    vi.stubGlobal('fetch', mockFetch({
      '/api/scenarios': {
        data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }],
      },
    }));

    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));

    expect(result.current.activeParams.userProfile.currentAge).toBe(47);
    expect(result.current.needsKeyRestore).toBe(false);
  });

  // 복호화된 payload는 서버에서 올라온 JSON이고, decryptData<SimulationParams>의 제네릭은
  // 아무것도 검사하지 않는다. 예전 버전이 쓴 필드나 손상된 값이 그대로 엔진까지 갔다.
  test('복호화된 시나리오의 깨진 값을 계산 전에 정제한다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'KEY123');
    decryptData.mockResolvedValue({
      ...initialParams,
      userProfile: { ...initialParams.userProfile, currentAge: '47' },
      inflationRate: Number.NaN,
      assets: [{ ...initialParams.assets[0], quantity: null }],
    });
    vi.stubGlobal('fetch', mockFetch({
      '/api/scenarios': {
        data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }],
      },
    }));

    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));

    const params = result.current.activeParams;
    expect(params.userProfile.currentAge).toBe(initialParams.userProfile.currentAge);
    expect(params.inflationRate).toBe(initialParams.inflationRate);
    // 자산 자체는 남는다. 사용자가 화면에서 보고 고칠 수 있어야 한다.
    expect(params.assets).toHaveLength(1);
    expect(params.assets[0].quantity).toBe(0);
  });

  // 키가 없는데 서버에 암호화된 데이터가 있으면 복호화할 수 없다. 이때 기본값으로 덮어
  // 저장해 버리면 사용자의 실제 데이터가 영구히 사라진다 — needsKeyRestore가 그것을 막는다.
  test('키가 없으면 복구를 요구하고 기본값으로 덮어쓰지 않는다', async () => {
    signedIn();
    vi.stubGlobal('fetch', mockFetch({
      '/api/scenarios': {
        data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }],
      },
    }));

    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));

    expect(result.current.isLoaded).toBe(true);
    // 자동저장이 막혀 서버로 PUT이 나가지 않아야 한다.
    await new Promise((r) => setTimeout(r, 50));
    expect(fetchCalls().some(isScenarioPut)).toBe(false);
  });

  // 이 계정이 잠겨 있다는 사실은 서버가 기억한다(e2eeEnabled). payload가 평문이라는 이유로
  // 키 요구가 사라지면, 평문 행이 하나 생긴 계정은 시크릿 창에서도 그냥 열린다 — E2EE가
  // 조용히 꺼진 채로 로그인만 하면 자산 데이터가 보인다.
  test('서버가 잠긴 계정이라 하면 평문이 와도 키를 요구하고 내용을 감춘다', async () => {
    signedIn();
    const exposed: SimulationParams = {
      ...initialParams,
      userProfile: { ...initialParams.userProfile, currentAge: 47 },
    };
    vi.stubGlobal('fetch', mockFetch({
      '/api/scenarios': {
        data: [{ id: 's1', name: 'x', isDefault: true, data: exposed }],
        e2eeEnabled: true,
      },
    }));

    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));

    expect(result.current.needsKeyRestore).toBe(true);
    expect(result.current.activeParams.userProfile.currentAge)
      .toBe(initialParams.userProfile.currentAge);
  });

  // E2EE 도입 이전에 만들어진 계정이다. 평문 데이터가 있다는 이유로 발급을 건너뛰면 이 계정은
  // 영영 키를 못 받고, 평문인 채로 남는다.
  //
  // 이 테스트는 발급까지만 본다. 실제 재암호화는 사용자가 '확인'을 눌러 이펙트가 다시 돈
  // 뒤다 — 위 '평문으로 저장된 시나리오를 읽고 즉시 암호화해 되돌린다'가 그쪽을 덮는다.
  test('키를 받은 적 없는 계정은 평문 데이터가 있어도 보안키를 발급한다', async () => {
    signedIn();
    vi.stubGlobal('fetch', mockFetch({
      '/api/scenarios': {
        data: [{ id: 's1', name: 'x', isDefault: true, data: initialParams }],
        e2eeEnabled: false,
      },
    }));

    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.keyNotice).not.toBeNull());

    expect(sendKeyCalls()).toHaveLength(1);
    expect(localStorage.getItem(KEY_NAME)).toMatch(/^[2-9A-HJ-NP-Z]{6}$/);
    expect(result.current.needsKeyRestore).toBe(false);
  });

  test('복호화에 실패해도 복구를 요구하고 로딩은 끝낸다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'WRONGKEY');
    decryptData.mockRejectedValue(new Error('bad key'));
    vi.stubGlobal('fetch', mockFetch({
      '/api/scenarios': {
        data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }],
      },
    }));

    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));

    expect(result.current.needsKeyRestore).toBe(true);
  });

  // 처음 가입한 사용자다. 사용자가 키를 고르게 두면 111111 같은 키가 들어오므로 시스템이 발급한다.
  test('키를 받은 적 없는 신규 가입자에게 보안키를 발급해 이메일로 보낸다', async () => {
    signedIn();
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': { data: [] } }));

    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.keyNotice?.status).toBe('sent'));

    const issuedKey = result.current.keyNotice!.key;
    // 생성기의 문자셋(모호한 0/O/1/I 제외)을 벗어나면 엔트로피 전제가 깨진 것이다.
    expect(issuedKey).toMatch(/^[23456789A-HJ-NP-Z]{6}$/);
    expect(localStorage.getItem(KEY_NAME)).toBe(issuedKey);
    // 아직 확인 전이므로 백업이 확인되지 않은 상태여야 한다.
    expect(localStorage.getItem(`nextlife_e2ee_backed_up_${USER_ID}`)).toBe('false');

    const sendCalls = sendKeyCalls();
    expect(sendCalls).toHaveLength(1);
    expect(JSON.parse(sendCalls[0][1]!.body as string).key).toBe(issuedKey);

    // 확인을 누르기 전에는 기본 시나리오를 만들지 않는다.
    expect(scenarioPostCalls()).toHaveLength(0);
  }, 10000);

  test('발급된 키를 확인하면 기본 시나리오를 만들고 진입시킨다', async () => {
    signedIn();
    encryptData.mockResolvedValue(encrypted);
    decryptData.mockResolvedValue(initialParams);
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': { data: [] } }));

    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.keyNotice?.status).toBe('sent'));
    const issuedKey = result.current.keyNotice!.key;

    await act(async () => { result.current.handleAcknowledgeKey(); });

    await waitFor(() => expect(result.current.keyNotice).toBeNull());
    expect(result.current.localKey).toBe(issuedKey);
    expect(localStorage.getItem(`nextlife_e2ee_backed_up_${USER_ID}`)).toBe('true');
    await waitFor(() => expect(scenarioPostCalls().length).toBeGreaterThan(0), { timeout: 8000 });
  }, 15000);

  test('이메일 전송이 실패하면 같은 키로 재시도할 수 있다', async () => {
    signedIn();
    let sendShouldFail = true;
    vi.stubGlobal('fetch', vi.fn(async (url: string, _init?: RequestInit) => {
      if (url === '/api/user/send-backup-key') {
        return sendShouldFail
          ? { ok: false, status: 429, json: async () => ({ error: '너무 많은 요청입니다.' }) } as unknown as Response
          : { ok: true, json: async () => ({ success: true }) } as unknown as Response;
      }
      if (url === '/api/scenarios') {
        return { ok: true, json: async () => ({ data: [], securityKeyResetPending: false }) } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));

    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.keyNotice?.status).toBe('failed'));
    const issuedKey = result.current.keyNotice!.key;
    // 사용자가 무엇을 기다려야 하는지 알 수 있도록 서버 사유를 그대로 전달한다.
    expect(result.current.keyNotice).toMatchObject({ error: '너무 많은 요청입니다.' });

    sendShouldFail = false;
    await act(async () => { await result.current.handleRetrySendKey(); });

    await waitFor(() => expect(result.current.keyNotice?.status).toBe('sent'));
    // 새 키를 만들면 이미 발송된 키로 암호화된 데이터를 열 수 없게 된다.
    expect(result.current.keyNotice!.key).toBe(issuedKey);
    expect(localStorage.getItem(KEY_NAME)).toBe(issuedKey);
  }, 10000);

  // 외부 API 응답 본문이나 예외 메시지가 모달에 뜨면 사용자에게는 읽을 수 없는 잡음이고,
  // 우리에게는 내부 사정의 노출이다.
  test('사용자용이 아닌 서버 오류 문구는 모달에 전달하지 않는다', async () => {
    signedIn();
    const rawError = 'SMTP failed: {"responseCode":550}';
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/user/send-backup-key') {
        return { ok: false, status: 400, json: async () => ({ error: rawError }) } as unknown as Response;
      }
      if (url === '/api/scenarios') {
        return { ok: true, json: async () => ({ data: [], securityKeyResetPending: false }) } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));

    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.keyNotice?.status).toBe('failed'));
    expect(result.current.keyNotice).toMatchObject({ error: '이메일 전송에 실패했습니다.' });
  }, 10000);

  test('사용자용 이메일 오류 문구는 그대로 전달한다', async () => {
    signedIn();
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/user/send-backup-key') {
        return {
          ok: false,
          status: 500,
          json: async () => ({
            error: '이메일로 보안키를 보내지 못했습니다. 잠시 후 다시 시도해 주세요.',
          }),
        } as unknown as Response;
      }
      if (url === '/api/scenarios') {
        return { ok: true, json: async () => ({ data: [], securityKeyResetPending: false }) } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));

    const { result } = renderHook(() => useScenarios());

    await waitFor(() => expect(result.current.keyNotice?.status).toBe('failed'));
    expect(result.current.keyNotice).toMatchObject({
      error: '이메일로 보안키를 보내지 못했습니다. 잠시 후 다시 시도해 주세요.',
    });
  }, 10000);

  // 이펙트가 다시 돌 때마다 발급하면 이메일에 서로 다른 키가 여러 개 도착한다.
  test('재렌더가 반복돼도 보안키는 한 번만 발급한다', async () => {
    signedIn();
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': { data: [] } }));

    const { result, rerender } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.keyNotice?.status).toBe('sent'));

    rerender();
    rerender();
    await waitFor(() => expect(result.current.isLoaded).toBe(true));

    expect(sendKeyCalls()).toHaveLength(1);
  }, 10000);

  // 발급 도중 창을 닫은 사용자. 키는 localStorage에 있지만 백업이 확인되지 않았다.
  test('백업이 확인되지 않은 키가 있으면 다시 안내한다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'KEY123');
    localStorage.setItem(`nextlife_e2ee_backed_up_${USER_ID}`, 'false');
    decryptData.mockResolvedValue(initialParams);
    vi.stubGlobal('fetch', mockFetch({
      '/api/scenarios': { data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }] },
    }));

    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.keyNotice?.status).toBe('unbacked'));
    expect(result.current.keyNotice!.key).toBe('KEY123');
    // 재발급이 아니라 이미 가진 키를 다시 안내하는 것이므로 새 발송이 나가면 안 된다.
    expect(sendKeyCalls()).toHaveLength(0);

    await act(async () => { result.current.handleAcknowledgeKey(); });
    await waitFor(() => expect(result.current.keyNotice).toBeNull());
    expect(localStorage.getItem(`nextlife_e2ee_backed_up_${USER_ID}`)).toBe('true');
  }, 10000);

  test('서버 응답이 실패하면 오류를 노출하고 로딩을 끝낸다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'KEY123');
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) } as unknown as Response)));

    const { result } = renderHook(() => useScenarios());

    // fetchWithRetry가 3회 재시도한다(1.5초 간격). 타이머를 실제로 기다리지 않도록
    // 최종 상태만 확인한다.
    await waitFor(() => expect(result.current.loadError).not.toBeNull(), { timeout: 8000 });
    expect(result.current.isLoaded).toBe(true);
  }, 15000);
});

describe('useScenarios — 로그인 사용자의 자동저장', () => {
  async function loadedHook() {
    signedIn();
    localStorage.setItem(KEY_NAME, 'KEY123');
    encryptData.mockResolvedValue(encrypted);
    // 이미 암호화된 상태로 시작한다. 평문으로 두면 로드 직후의 재암호화 PUT이 섞여
    // "디바운스 전에는 PUT이 없다"를 검증할 수 없다.
    decryptData.mockResolvedValue(initialParams);
    vi.stubGlobal('fetch', mockFetch({
      '/api/scenarios': {
        data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }],
        e2eeEnabled: true,
      },
    }));
    const hook = renderHook(() => useScenarios());
    await waitFor(() => expect(hook.result.current.isLoaded).toBe(true));
    return hook;
  }

  const putCalls = () => fetchCalls().filter(isScenarioPut);

  test('편집 직후에는 저장 중 상태로 표시하고 디바운스 뒤에 보낸다', async () => {
    const { result } = await loadedHook();

    act(() => {
      result.current.handleUpdateActiveParams((prev) => ({
        ...prev,
        userProfile: { ...prev.userProfile, currentAge: 53 },
      }));
    });

    // 즉시 보내지 않는다 — 타이핑 중 매 글자마다 서버로 나가면 안 된다.
    await waitFor(() => expect(result.current.isSaving).toBe(true));
    expect(putCalls()).toHaveLength(0);

    await waitFor(() => expect(putCalls().length).toBeGreaterThan(0), { timeout: 4000 });
    await waitFor(() => expect(result.current.saveStatus).toBe('success'));
    expect(result.current.isSaving).toBe(false);
  }, 10000);

  // 저장 경로별 가드를 하나씩 검증하면 "지금 도달 가능한 경로"만 잡힌다. 여기서는 결과를 본다
  // — 로드/편집/가져오기/생성을 모두 거친 뒤, 서버로 나간 모든 쓰기의 data가 예외 없이 암호문
  // 형태여야 한다. isEncryptedPayload는 실물이므로(위 vi.mock 참조) 판정을 복제하지 않는다.
  test('서버로 나간 모든 쓰기는 예외 없이 암호문이다', async () => {
    const { result } = await loadedHook();

    act(() => {
      result.current.handleUpdateActiveParams((prev) => ({
        ...prev,
        userProfile: { ...prev.userProfile, currentAge: 56 },
      }));
    });
    await waitFor(() => expect(putCalls().length).toBeGreaterThan(0), { timeout: 4000 });

    await act(async () => {
      await result.current.handleUpdateScenarioData('s1', {
        ...initialParams,
        userProfile: { ...initialParams.userProfile, currentAge: 57 },
      });
    });
    await act(async () => {
      await result.current.handleCreateScenario('추가', initialParams);
    });

    const writes = fetchCalls().filter(
      (call) => isScenarioPut(call) || (call[0] === '/api/scenarios' && call[1]?.method === 'POST'),
    );
    expect(writes.length).toBeGreaterThan(2);
    for (const [url, init] of writes) {
      const body = JSON.parse(init!.body as string);
      if (body.data === undefined) continue;
      expect(isEncryptedPayload(body.data), `${init!.method} ${url} sent plaintext`).toBe(true);
    }
  }, 15000);

  // isSaving과 saveStatus가 따로 놀던 시절, 디바운스 안에 값을 되돌리면 이펙트 cleanup이
  // 타이머를 지워 finally가 영영 안 돌았다. Header는 isSaving을 먼저 보므로 저장이 멈춘
  // 화면에 "저장 중..."이 남았다.
  test('디바운스 안에 값을 되돌리면 저장 중 표시가 굳지 않는다', async () => {
    const { result } = await loadedHook();
    const original = result.current.activeParams.userProfile.currentAge;

    act(() => {
      result.current.handleUpdateActiveParams((prev) => ({
        ...prev,
        userProfile: { ...prev.userProfile, currentAge: 58 },
      }));
    });
    await waitFor(() => expect(result.current.isSaving).toBe(true));

    act(() => {
      result.current.handleUpdateActiveParams((prev) => ({
        ...prev,
        userProfile: { ...prev.userProfile, currentAge: original },
      }));
    });

    await waitFor(() => expect(result.current.isSaving).toBe(false));
    expect(putCalls()).toHaveLength(0);
  }, 10000);

  test('서버에 보내는 payload는 암호화된 형태다', async () => {
    const { result } = await loadedHook();

    act(() => {
      result.current.handleUpdateActiveParams((prev) => ({
        ...prev,
        userProfile: { ...prev.userProfile, currentAge: 54 },
      }));
    });

    await waitFor(() => expect(putCalls().length).toBeGreaterThan(0), { timeout: 4000 });

    // 평문이 그대로 나가면 E2EE가 무의미해진다.
    expect(encryptData).toHaveBeenCalled();
    const [, init] = putCalls()[0];
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.data).toEqual(encrypted);
  }, 10000);
});

// 분석 결과는 저장하지 않는다. 저장하는 것은 "이 시나리오에서 분석을 돌렸다"는 사실뿐이고,
// 화면이 저장된 params로 같은 계산을 다시 돌려 세운다. 이 표시가 남지 않으면 사용자는 다시
// 로그인할 때마다 「분석 시작」을 다시 눌러야 한다.
describe('useScenarios — 분석 표시', () => {
  // 이미 암호화된 상태로 시작한다. 평문으로 두면 로드 직후의 재암호화 PUT이 섞여
  // "분석 표시만으로는 데이터가 다시 나가지 않는다"를 검증할 수 없다.
  const twoScenarios = [
    { id: 's1', name: '기본', isDefault: true, data: encrypted, analyzedAt: null },
    { id: 's2', name: '분석함', isDefault: false, data: encrypted, analyzedAt: '2026-08-01T00:00:00.000Z' },
  ];

  async function loadedHook(routes: Record<string, unknown> = {}) {
    signedIn();
    localStorage.setItem(KEY_NAME, 'KEY123');
    encryptData.mockResolvedValue(encrypted);
    decryptData.mockResolvedValue(initialParams);
    vi.stubGlobal('fetch', mockFetch({
      '/api/scenarios': { data: twoScenarios, lastActiveScenarioId: 's1', e2eeEnabled: true },
      ...routes,
    }));
    const hook = renderHook(() => useScenarios());
    await waitFor(() => expect(hook.result.current.isLoaded).toBe(true));
    return hook;
  }

  test('서버가 알려 준 분석 시각을 시나리오에 싣는다', async () => {
    const { result } = await loadedHook();

    expect(result.current.scenarios[0].analyzedAt).toBeNull();
    expect(result.current.scenarios[1].analyzedAt).toBe('2026-08-01T00:00:00.000Z');
  });

  // 이 필드를 모르는 응답(롤아웃 중의 구버전 서버, 캐시된 응답)이 와도 undefined가 상태로
  // 흘러들면 안 된다 — 화면이 undefined를 "분석함"으로도 "안 함"으로도 읽을 수 있다.
  test('응답에 분석 시각이 없으면 null로 정규화한다', async () => {
    const { result } = await loadedHook({
      '/api/scenarios': {
        data: [{ id: 's1', name: '기본', isDefault: true, data: encrypted }],
        lastActiveScenarioId: 's1',
        e2eeEnabled: true,
      },
    });

    expect(result.current.scenarios[0].analyzedAt).toBeNull();
  });

  // 해시를 «모른다»는 것도 명시적으로 보낸다. 예전에는 값이 falsy면 키를 통째로 빼고 보냈는데,
  // 서버는 키가 없으면 기존 값을 유지하므로 analyzedAt만 새로 찍히고 옛 해시가 남았다.
  // 그 시나리오는 다음 접속부터 영원히 「재분석 필요」다.
  test('분석했다고 표시하면 화면과 서버 양쪽에 남는다', async () => {
    const { result } = await loadedHook();

    act(() => result.current.setScenarioAnalyzed('s1', true));

    expect(result.current.scenarios[0].analyzedAt).not.toBeNull();
    await waitFor(() => expect(analyzedPuts()).toEqual([
      ['/api/scenarios/s1', { analyzed: true, analyzedParamsHash: null }],
    ]));
  });

  test('params와 함께 표시하면 그 params의 해시를 서버에 남긴다', async () => {
    const { result } = await loadedHook();
    const params = result.current.activeParams;

    act(() => result.current.setScenarioAnalyzed('s1', true, params));

    expect(result.current.scenarios[0].analyzedParamsHash).toBe(scenarioAnalysisHash(params));
    await waitFor(() => expect(analyzedPuts()).toEqual([
      ['/api/scenarios/s1', { analyzed: true, analyzedParamsHash: scenarioAnalysisHash(params) }],
    ]));
  });

  test('표시를 지우면 화면과 서버 양쪽에서 사라진다', async () => {
    const { result } = await loadedHook();

    act(() => result.current.setScenarioAnalyzed('s2', false));

    expect(result.current.scenarios[1].analyzedAt).toBeNull();
    expect(result.current.scenarios[1].analyzedParamsHash).toBeNull();
    await waitFor(() => expect(analyzedPuts()).toEqual([
      ['/api/scenarios/s2', { analyzed: false, analyzedParamsHash: null }],
    ]));
  });

  // 화면의 대시보드가 살아 있으려면 activeParams의 «참조»가 그대로여야 한다(page.tsx의
  // analysisIsCurrent가 참조 비교다). 분석 표시를 세우면서 data까지 새 객체로 만들면,
  // 「분석 시작」을 누른 바로 그 순간 결과가 stale로 판정되어 대시보드가 사라진다.
  // 비교안 생성은 이 3인자 형태를 쓰는 유일한 경로다. 화면 테스트는 이 함수를 모킹하므로
  // 여기서 실제 구현을 한 번은 지나야 한다.
  test('복제는 만들어진 시나리오를 돌려주고, 원본과 상태를 공유하지 않는다', async () => {
    signedOut();
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));

    const source = result.current.scenarios[0];
    const preset: SimulationParams = {
      ...source.data,
      userProfile: { ...source.data.userProfile, currentAge: source.data.userProfile.currentAge + 1 },
    };

    let created: Awaited<ReturnType<typeof result.current.handleDuplicateScenario>> = null;
    await act(async () => {
      created = await result.current.handleDuplicateScenario(source.id, '빠른 은퇴 비교', preset);
    });

    expect(created).not.toBeNull();
    // 이름으로 되찾으면 같은 이름의 옛 시나리오를 붙잡는다. 돌려받은 id가 신원이다.
    expect(created!.id).not.toBe(source.id);
    expect(created!.name).toBe('빠른 은퇴 비교');
    expect(created!.data.userProfile.currentAge).toBe(preset.userProfile.currentAge);
    // 깊은 복사가 아니면 비교안을 고칠 때 원본의 상태 객체까지 함께 바뀐다.
    expect(created!.data).not.toBe(preset);
    expect(created!.data.userProfile).not.toBe(preset.userProfile);
    // 복제본은 아직 분석한 적이 없다.
    expect(created!.analyzedAt).toBeNull();
    expect(created!.analyzedParamsHash).toBeNull();
  });

  test('사라진 시나리오를 복제하려 하면 조용히 끝내지 않고 null을 돌려준다', async () => {
    signedOut();
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));

    let created: Awaited<ReturnType<typeof result.current.handleDuplicateScenario>> = null;
    await act(async () => {
      created = await result.current.handleDuplicateScenario('does-not-exist');
    });

    expect(created).toBeNull();
    expect(consoleError).toHaveBeenCalled();
  });

  test('분석 표시는 params 참조를 바꾸지 않는다', async () => {
    const { result } = await loadedHook();
    const before = result.current.activeParams;

    act(() => result.current.setScenarioAnalyzed('s1', true));

    expect(result.current.activeParams).toBe(before);
  });

  // 데이터가 바뀐 것이 아니므로 자동저장이 따라 나가면 안 된다. 나가면 편집하지 않은 시나리오가
  // 매 분석마다 서버에 다시 쓰인다.
  test('분석 표시만으로 시나리오 데이터를 다시 저장하지 않는다', async () => {
    const { result } = await loadedHook();

    act(() => result.current.setScenarioAnalyzed('s1', true));

    await new Promise((r) => setTimeout(r, 2000));
    const dataPuts = fetchCalls().filter(
      (call) => isScenarioPut(call) && JSON.parse(String(call[1]?.body)).data !== undefined
    );
    expect(dataPuts).toHaveLength(0);
  }, 10000);

  // 비로그인 세션에는 서버에 대응하는 행이 없다. 그래도 새로고침 한 번에 결과 화면이
  // 사라지면 안 되므로 브라우저 저장소가 그 자리를 대신한다.
  test('비로그인 세션은 분석 표시를 브라우저에 남기고 다시 읽는다', async () => {
    signedOut();
    const first = renderHook(() => useScenarios());
    await waitFor(() => expect(first.result.current.isLoaded).toBe(true));

    act(() => first.result.current.setScenarioAnalyzed('local-default', true));
    expect(localStorage.getItem(LOCAL_ANALYZED_AT_KEY)).not.toBeNull();
    first.unmount();

    const second = renderHook(() => useScenarios());
    await waitFor(() => expect(second.result.current.isLoaded).toBe(true));
    expect(second.result.current.scenarios[0].analyzedAt).not.toBeNull();
  });

  test('비로그인 세션에서 표시를 지우면 브라우저 저장소에서도 지운다', async () => {
    signedOut();
    localStorage.setItem(LOCAL_ANALYZED_AT_KEY, '2026-08-01T00:00:00.000Z');
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(result.current.scenarios[0].analyzedAt).toBe('2026-08-01T00:00:00.000Z');

    act(() => result.current.setScenarioAnalyzed('local-default', false));

    expect(localStorage.getItem(LOCAL_ANALYZED_AT_KEY)).toBeNull();
    expect(result.current.scenarios[0].analyzedAt).toBeNull();
  });
});

// 비교 대상은 결과 화면을 바꾸는 사용자 결정이다. 마지막 선택과 같은 이유로 계정에 붙인다.
describe('useScenarios — 비교 시나리오', () => {
  const threeScenarios = [
    { id: 's1', name: '기본', isDefault: true, data: initialParams, analyzedAt: null },
    { id: 's2', name: 'b', isDefault: false, data: initialParams, analyzedAt: null },
    { id: 's3', name: 'c', isDefault: false, data: initialParams, analyzedAt: null },
  ];

  async function loadedHook(response: Record<string, unknown>) {
    signedIn();
    localStorage.setItem(KEY_NAME, 'KEY123');
    decryptData.mockResolvedValue(initialParams);
    encryptData.mockResolvedValue(encrypted);
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': response }));
    const hook = renderHook(() => useScenarios());
    await waitFor(() => expect(hook.result.current.isLoaded).toBe(true));
    return hook;
  }

  test('계정에 기록된 비교 목록을 순서 그대로 복원한다', async () => {
    const { result } = await loadedHook({
      data: threeScenarios,
      lastActiveScenarioId: 's1',
      compareScenarioIds: ['s3', 's2'],
    });

    expect(result.current.compareScenarioIds).toEqual(['s3', 's2']);
    // 이미 서버 값과 같으므로 다시 올리지 않는다.
    expect(comparePuts()).toEqual([]);
  });

  // 다른 기기에서 지운 시나리오가 목록에 남아 있을 수 있다. 그대로 두면 비교 계산이 존재하지
  // 않는 시나리오를 찾아 조용히 건너뛴다.
  test('사라진 시나리오 id는 걸러 내고 정정된 목록을 올린다', async () => {
    const { result } = await loadedHook({
      data: threeScenarios,
      lastActiveScenarioId: 's1',
      compareScenarioIds: ['s2', 'deleted'],
    });

    expect(result.current.compareScenarioIds).toEqual(['s2']);
    await waitFor(() => expect(comparePuts()).toEqual([['s2']]));
  });

  test('비교 대상을 켜고 끄면 계정에 기록한다', async () => {
    const { result } = await loadedHook({ data: threeScenarios, lastActiveScenarioId: 's1' });

    act(() => result.current.toggleCompareScenario('s2'));
    expect(result.current.compareScenarioIds).toEqual(['s2']);
    await waitFor(() => expect(comparePuts()).toEqual([['s2']]));

    act(() => result.current.toggleCompareScenario('s2'));
    expect(result.current.compareScenarioIds).toEqual([]);
    await waitFor(() => expect(comparePuts()).toEqual([['s2'], []]));
  });

  // 한도에 걸린 토글은 아무것도 바꾸지 않았으므로 서버로도 나가면 안 된다.
  test('한도를 넘는 토글은 계정에 기록하지 않는다', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    const { result } = await loadedHook({
      data: [
        ...threeScenarios,
        { id: 's4', name: 'd', isDefault: false, data: initialParams, analyzedAt: null },
        { id: 's5', name: 'e', isDefault: false, data: initialParams, analyzedAt: null },
      ],
      lastActiveScenarioId: 's1',
      compareScenarioIds: ['s2', 's3', 's4'],
    });

    act(() => result.current.toggleCompareScenario('s5'));

    expect(result.current.compareScenarioIds).toEqual(['s2', 's3', 's4']);
    expect(alertSpy).toHaveBeenCalled();
    expect(comparePuts()).toEqual([]);
    alertSpy.mockRestore();
  });

  // 서버가 DELETE에서 함께 정리하지만, 그 요청이 실패해도 화면은 즉시 정상이어야 한다.
  test('비교 중인 시나리오를 지우면 목록에서 빠진다', async () => {
    const { result } = await loadedHook({
      data: threeScenarios,
      lastActiveScenarioId: 's1',
      compareScenarioIds: ['s2', 's3'],
    });

    await act(async () => { await result.current.handleDeleteScenario('s2'); });

    expect(result.current.compareScenarioIds).toEqual(['s3']);
  });
});

// isLoaded/loadError는 상태가 아니라 "이번에 불러올 대상(loadRequestKey)"과 "어디까지
// 불러왔는가"의 비교로 얻는다. 요청 조건이 바뀌면 저절로 false가 되어야 한다.
describe('useScenarios — 재적재', () => {
  test('401은 재시도하지 않고 세션을 정리한 뒤 로그인 화면으로 보낸다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'KEY123');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/scenarios') {
        return { ok: false, status: 401, json: async () => ({ error: 'Unauthorized' }) } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));

    const { result } = renderHook(() => useScenarios());

    await waitFor(() => expect(signOut).toHaveBeenCalledWith({
      callbackUrl: '/login?callbackUrl=/simulator',
    }));
    expect(fetchCalls().filter(([url]) => url === '/api/scenarios')).toHaveLength(1);
    expect(result.current.loadError).toBeNull();
  });

  test('재시도를 요청하면 다시 불러오고 이전 오류가 남지 않는다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'KEY123');
    let failing = true;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/scenarios' && failing) {
        return { ok: false, status: 500, json: async () => ({}) } as unknown as Response;
      }
      if (url === '/api/scenarios') {
        return {
          ok: true,
          json: async () => ({ data: [{ id: 's1', name: 'x', isDefault: true, data: initialParams }], securityKeyResetPending: false }),
        } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));

    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.loadError).not.toBeNull(), { timeout: 8000 });

    failing = false;
    act(() => { result.current.handleRetryLoad(); });

    // 재시도 키가 바뀌는 순간 오류와 로딩 완료 표시가 함께 풀린다.
    await waitFor(() => expect(result.current.loadError).toBeNull());
    await waitFor(() => expect(result.current.isLoaded).toBe(true), { timeout: 8000 });
    expect(result.current.scenarios).toHaveLength(1);
  }, 20000);

  test('키를 복구하면 다시 불러온다', async () => {
    signedIn();
    decryptData.mockResolvedValue(initialParams);
    vi.stubGlobal('fetch', mockFetch({
      '/api/scenarios': {
        data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }],
      },
    }));

    const { result } = renderHook(() => useScenarios());
    // 키가 없어 복구가 필요한 상태로 시작한다.
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));

    await act(async () => { await result.current.handleRestoreKey('ABC123'); });

    await waitFor(() => expect(result.current.needsKeyRestore).toBe(false));
    await waitFor(() => expect(result.current.isLoaded).toBe(true), { timeout: 8000 });
  }, 20000);
});

// 이 블록의 경로들은 실패하면 데이터가 영구히 사라진다.
describe('useScenarios — 데이터 유실 방어', () => {
  // 두 시나리오를 서로 다른 암호문으로 구분한다. 호출 순서(mockResolvedValueOnce)에 기대면
  // 복구 검증과 재적재가 각각 몇 번 복호화하는지에 따라 결과가 달라져 테스트가 깨진다.
  const good = { isEncrypted: true, ciphertext: 'GOOD', iv: 'y' };
  const corrupt = { isEncrypted: true, ciphertext: 'CORRUPT', iv: 'y' };

  async function loadedWithEncrypted(key: string | null) {
    signedIn();
    if (key) localStorage.setItem(KEY_NAME, key);
    vi.stubGlobal('fetch', mockFetch({
      '/api/scenarios': {
        data: [
          { id: 's1', name: 'a', isDefault: true, data: good },
          { id: 's2', name: 'b', isDefault: false, data: corrupt },
        ],
      },
    }));
    const hook = renderHook(() => useScenarios());
    await waitFor(() => expect(hook.result.current.isLoaded).toBe(true));
    return hook;
  }

  // 틀린 키를 받아들이면 자동저장이 그 키로 서버 데이터를 다시 암호화해 덮어쓴다.
  // 원래 키를 알아도 복구 불가능하다.
  test('어느 시나리오도 복호화하지 못하는 키는 거부하고 저장하지 않는다', async () => {
    decryptData.mockRejectedValue(new Error('bad key'));
    const { result } = await loadedWithEncrypted(null);
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));

    let accepted: boolean | undefined;
    await act(async () => { accepted = await result.current.handleRestoreKey('WRONG1'); });

    expect(accepted).toBe(false);
    expect(localStorage.getItem(KEY_NAME)).toBeNull();
    expect(result.current.needsKeyRestore).toBe(true);
  });

  // 하나만 복호화돼도 키는 맞는 것이다. 이때 키를 다시 요구하면 무한 복구 루프가 된다.
  test('일부만 복호화되면 키를 받아들이고 손상 시나리오를 기억한다', async () => {
    decryptData.mockRejectedValue(new Error('corrupt'));
    const { result } = await loadedWithEncrypted(null);
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));

    // s1은 언제나 복호화되고 s2는 언제나 실패한다 — 키는 맞고 s2 데이터만 손상된 상태.
    decryptData.mockReset();
    decryptData.mockImplementation(async (payload: { ciphertext: string }) => {
      if (payload.ciphertext === 'GOOD') return initialParams;
      throw new Error('corrupt');
    });

    let accepted: boolean | undefined;
    await act(async () => { accepted = await result.current.handleRestoreKey('RIGHT1'); });

    expect(accepted).toBe(true);
    expect(localStorage.getItem(KEY_NAME)).toBe('RIGHT1');
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(false));
  });

  // 키 없는 저장 한 번이 계정의 E2EE를 영구히 끈다. 서버에 평문이 남는 순간부터 그 계정은
  // 어느 브라우저에서든 키 없이 열리기 때문이다. 저장을 포기하는 쪽이 낫다.
  //
  // 저장 경로 셋 중 가져오기만 여기서 직접 본다. 자동저장과 생성은 needsKeyRestore 게이트와
  // 발급 모달이 먼저 막아 이 상태에 도달하지 않는다 — 세 경로를 결과로 함께 덮는 것은
  // 위 '서버로 나간 모든 쓰기는 예외 없이 암호문이다'다.
  test('키가 없으면 가져오기 저장을 서버로 보내지 않는다', async () => {
    signedIn();
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    vi.stubGlobal('fetch', mockFetch({
      '/api/scenarios': {
        data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }],
        e2eeEnabled: true,
      },
    }));

    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));

    await act(async () => {
      await result.current.handleUpdateScenarioData('s1', {
        ...initialParams,
        userProfile: { ...initialParams.userProfile, currentAge: 61 },
      });
    });

    expect(fetchCalls().some(isScenarioPut)).toBe(false);
    expect(result.current.saveStatus).toBe('error');
    expect(alertSpy).toHaveBeenCalled();
    alertSpy.mockRestore();
  });

  // 이 키로 암호문이 하나도 열리지 않았다면 그 키는 틀린 키다. 틀린 키로 평문 행을 암호화하면
  // 멀쩡히 읽히던 데이터가 아무도 못 여는 blob이 된다 — 사용자가 곧 맞는 키를 넣어도 늦다.
  test('키로 암호문이 하나도 안 열리면 평문 행을 재암호화하지 않는다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'WRONGK');
    decryptData.mockRejectedValue(new Error('bad key'));
    encryptData.mockResolvedValue(encrypted);
    vi.stubGlobal('fetch', mockFetch({
      '/api/scenarios': {
        data: [
          { id: 's1', name: 'a', isDefault: true, data: encrypted },
          { id: 's2', name: 'b', isDefault: false, data: initialParams },
        ],
        e2eeEnabled: true,
      },
    }));

    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));

    await new Promise((r) => setTimeout(r, 100));
    expect(fetchCalls().some(isScenarioPut)).toBe(false);
  });

  // 실패한 재암호화를 "저장됨"으로 남겨 두면 자동저장이 동일성 비교에서 영원히 건너뛴다.
  // 그러면 재암호화를 서두른 이유(다음 편집은 며칠 뒤일 수 있다)가 통째로 사라진다.
  test('재암호화가 실패하면 저장됨으로 기록하지 않고 오류를 표시한다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'KEY123');
    encryptData.mockResolvedValue(encrypted);
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        return { ok: false, status: 500, json: async () => ({}) } as unknown as Response;
      }
      if (url === '/api/scenarios') {
        return {
          ok: true,
          json: async () => ({ data: [{ id: 's1', name: 'x', isDefault: true, data: initialParams }], securityKeyResetPending: false }),
        } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));

    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.saveStatus).toBe('error'), { timeout: 5000 });
  }, 10000);

  // res.ok를 안 보면 500에도 "저장됨" 기록이 남는다. 그러면 자동저장은 건너뛰고 beforeunload
  // 경고도 뜨지 않아, 사용자는 가져온 시나리오가 사라진 것을 다음 접속에야 안다.
  test('가져오기 저장이 실패하면 저장됨으로 기록하지 않는다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'KEY123');
    encryptData.mockResolvedValue(encrypted);
    decryptData.mockResolvedValue(initialParams);
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        return { ok: false, status: 500, json: async () => ({}) } as unknown as Response;
      }
      if (url === '/api/scenarios') {
        return {
          ok: true,
          json: async () => ({
            data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }],
            e2eeEnabled: true,
            securityKeyResetPending: false,
          }),
        } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));

    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));

    const imported: SimulationParams = {
      ...initialParams,
      userProfile: { ...initialParams.userProfile, currentAge: 62 },
    };
    let saved: unknown;
    await act(async () => { saved = await result.current.handleUpdateScenarioData('s1', imported); });
    expect(saved).toBe(false);

    // 저장됨으로 기록하지 않았으므로 자동저장이 같은 데이터를 다시 시도하고, 그것도 500이라
    // 최종 상태는 오류다. 기록해 버렸다면 자동저장은 아예 돌지 않고 조용히 끝났을 것이다.
    await waitFor(() => expect(result.current.saveStatus).toBe('error'), { timeout: 5000 });
    expect(alertSpy).toHaveBeenCalled();
    // 저장되지 않았으므로 beforeunload가 아직 경고할 수 있어야 한다.
    expect(result.current.lastSaved).toBeNull();
    alertSpy.mockRestore();
  }, 10000);

  test('클라우드 저장이 실패하면 성공으로 표시하지 않는다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'KEY123');
    encryptData.mockResolvedValue(encrypted);
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        return { ok: false, status: 500, json: async () => ({}) } as unknown as Response;
      }
      if (url === '/api/scenarios') {
        return {
          ok: true,
          json: async () => ({ data: [{ id: 's1', name: 'x', isDefault: true, data: initialParams }], securityKeyResetPending: false }),
        } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));

    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));

    act(() => {
      result.current.handleUpdateActiveParams((prev) => ({
        ...prev,
        userProfile: { ...prev.userProfile, currentAge: 55 },
      }));
    });

    await waitFor(() => expect(result.current.saveStatus).toBe('error'), { timeout: 5000 });
    // 저장 실패인데 lastSaved가 갱신되면 beforeunload 경고까지 사라진다.
    expect(result.current.lastSaved).toBeNull();
  }, 10000);

  // 검증할 암호문이 없으면 이 키가 맞는지 확인할 방법이 없다. 예전에는 검증 블록을 통째로
  // 건너뛰고 아무 6자리 문자열이나 정답으로 저장했다 — 그 키로 이후 데이터가 암호화되면
  // 사용자는 자기 데이터를 영원히 열 수 없다.
  test('서버에 암호문이 없으면 어떤 키도 받아들이지 않는다', async () => {
    decryptData.mockRejectedValue(new Error('bad key'));
    const { result } = await loadedWithEncrypted(null);
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));

    // 복구를 시도하는 사이 서버 데이터가 사라졌다.
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': { data: [] } }));

    let accepted: boolean | undefined;
    await act(async () => { accepted = await result.current.handleRestoreKey('ANY123'); });

    expect(accepted).toBe(false);
    expect(localStorage.getItem(KEY_NAME)).toBeNull();
    expect(result.current.restoreError).toContain('일시적으로 이용할 수 없습니다');
    expect(result.current.restoreError).not.toContain('발급받을 수 있습니다');
  });

  // 잠겼다는데 대조할 암호문이 없으면 맞는 키도 검증할 수 없다. 그 사실을 모달에 알리지 않으면
  // 사용자는 맞는 키를 세 번 넣어 "틀렸다"는 거짓말을 세 번 듣고서야 탈출구를 본다.
  test('잠긴 계정에 암호문이 없으면 검증 불가 상태를 알린다', async () => {
    signedIn();
    vi.stubGlobal('fetch', mockFetch({
      '/api/scenarios': {
        data: [{ id: 's1', name: 'x', isDefault: true, data: initialParams }],
        e2eeEnabled: true,
      },
    }));

    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));

    expect(result.current.restoreUnverifiable).toBe(true);
  });

  // 그 상태의 탈출구가 곧 데이터 파괴이면 안 된다. 이 경로에 온 이유가 "읽히는 평문뿐이라
  // 키를 검증할 수 없다"인데, 예전에는 그 평문을 initialParams로 덮어 버렸다.
  test('일시 중단된 초기화는 키 생성, 저장과 네트워크 요청을 하지 않는다', async () => {
    signedIn();
    vi.stubGlobal('fetch', mockFetch({
      '/api/scenarios': { data: [{ id: 's1', name: 'x', isDefault: true, data: initialParams }], e2eeEnabled: true },
    }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));
    vi.mocked(fetch).mockClear();
    const write = vi.spyOn(Storage.prototype, 'setItem');
    const random = vi.spyOn(crypto, 'getRandomValues');
    const before = { ...localStorage };
    await act(async () => { await result.current.handleResetAndReissueKey(); });
    expect(fetch).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(random).not.toHaveBeenCalled();
    expect({ ...localStorage }).toEqual(before);
    expect(result.current.needsKeyRestore).toBe(true);
    write.mockRestore();
    random.mockRestore();
  });

  test.skip('초기화는 읽히는 평문 시나리오를 새 키로 살린다', async () => {
    signedIn();
    const mine: SimulationParams = {
      ...initialParams,
      userProfile: { ...initialParams.userProfile, currentAge: 49 },
    };
    encryptData.mockResolvedValue(encrypted);
    decryptData.mockResolvedValue(mine);
    vi.stubGlobal('fetch', mockFetch({
      '/api/scenarios': {
        data: [{ id: 's1', name: 'x', isDefault: true, data: mine }],
        e2eeEnabled: true,
      },
    }));

    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.restoreUnverifiable).toBe(true));
    encryptData.mockClear();

    await act(async () => { await result.current.handleResetAndReissueKey(); });

    // 지우지 않고, 사용자의 실제 값을 새 키로 암호화해 되돌려 놓는다.
    expect(fetchCalls().some(([, init]) => init?.method === 'DELETE')).toBe(false);
    const newKey = localStorage.getItem(KEY_NAME);
    expect(encryptData).toHaveBeenCalledWith(mine, newKey, USER_ID);
  }, 10000);

  test('평문 시나리오만 있으면 어떤 키도 받아들이지 않는다', async () => {
    decryptData.mockRejectedValue(new Error('bad key'));
    const { result } = await loadedWithEncrypted(null);
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));

    vi.stubGlobal('fetch', mockFetch({
      '/api/scenarios': { data: [{ id: 's1', name: 'x', isDefault: true, data: initialParams }] },
    }));

    let accepted: boolean | undefined;
    await act(async () => { accepted = await result.current.handleRestoreKey('ANY123'); });

    expect(accepted).toBe(false);
    expect(localStorage.getItem(KEY_NAME)).toBeNull();
  });

  // 보안키를 잊은 사용자의 마지막 탈출구. 여기서 실패하면 사용자는 계정에 영원히 갇힌다.
  test.skip('초기화하면 시나리오를 지우고 새 키를 발급해 진입시킨다', async () => {
    // 옛 키로는 아무것도 열리지 않지만(good/corrupt), 초기화가 새로 써 넣은 암호문은 열린다.
    decryptData.mockImplementation(async (payload: { ciphertext: string }) => {
      if (payload.ciphertext === 'x') return initialParams;
      throw new Error('bad key');
    });
    encryptData.mockResolvedValue(encrypted);

    // 서버 상태를 실제로 반영하는 대역. 초기화가 지우고 다시 쓴 결과를 그대로 되돌려 줘야
    // "초기화 후 재적재까지 이어지는지"를 검증할 수 있다.
    signedIn();
    let serverScenarios: Array<{ id: string; name: string; isDefault: boolean; data: unknown }> = [
      { id: 's1', name: 'a', isDefault: true, data: good },
      { id: 's2', name: 'b', isDefault: false, data: corrupt },
    ];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/scenarios' && (init?.method ?? 'GET') === 'GET') {
        return { ok: true, json: async () => ({ data: serverScenarios }) } as unknown as Response;
      }
      if (init?.method === 'DELETE') {
        const id = url.split('/').pop();
        serverScenarios = serverScenarios.filter(s => s.id !== id);
        return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
      }
      if (init?.method === 'PUT') {
        const id = url.split('/').pop();
        const body = JSON.parse(init.body as string);
        serverScenarios = serverScenarios.map(s => s.id === id ? { ...s, data: body.data } : s);
        return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));

    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));

    await act(async () => { await result.current.handleResetAndReissueKey(); });

    // 기본 시나리오(s1)만 남기고 나머지는 지운다.
    const deleteCalls = fetchCalls().filter(([, init]) => init?.method === 'DELETE');
    expect(deleteCalls.map(([url]) => url)).toEqual(['/api/scenarios/s2']);
    // 남긴 기본 시나리오는 새 키로 다시 암호화한다.
    const putCall = fetchCalls().find(([url, init]) => url === '/api/scenarios/s1' && init?.method === 'PUT');
    expect(putCall).toBeDefined();
    expect(JSON.parse(putCall![1]!.body as string).data).toEqual(encrypted);

    const newKey = localStorage.getItem(KEY_NAME);
    expect(newKey).toMatch(/^[23456789A-HJ-NP-Z]{6}$/);
    expect(result.current.keyNotice).toMatchObject({ status: 'sent', key: newKey });
    expect(sendKeyCalls()).toHaveLength(1);
    // 재적재까지 이어져야 한다. 전체 리로드 없이 복구 모달이 닫히는지가 핵심이다.
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(false));
    await waitFor(() => expect(result.current.isLoaded).toBe(true), { timeout: 8000 });
  }, 15000);
});
