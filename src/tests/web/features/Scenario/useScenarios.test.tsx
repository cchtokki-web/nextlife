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
vi.mock('@/core/utils/crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/core/utils/crypto')>();
  // 순환 입력 테스트 하나만 실제 encryptData의 JSON.stringify 실패를 검증해야 한다.
  // 나머지 테스트는 계속 encryptData 모의로 결정적으로 동작시킨다.
  (globalThis as Record<string, unknown>).__nextlifeActualEncryptData = actual.encryptData;
  return {
    ...actual,
    decryptData: (...args: unknown[]) => decryptData(...args),
    encryptData: (...args: unknown[]) => encryptData(...args),
  };
});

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
import type { RestoreKeyResult } from '@/web/features/Scenario/useScenarios';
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

describe('load isolation and duplicate defaults (nonpending)', () => {
  test('keeps original names for duplicate defaults without writes', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'ABCDEF');
    decryptData.mockResolvedValue({ ...initialParams, baseExchangeRate: 2222 });
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': {
      data: ['first', 'second'].map((name, i) => ({ id: `s${i}`, name, isDefault: true, data: encrypted })),
    } }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(result.current.scenarios.map(s => s.name)).toEqual(['first', 'second']);
    // 정상 선택 기록 PUT /api/user/active-scenario만 별도로 허용한다.
    // 시나리오/보안키 데이터 수정 호출은 여전히 금지한다.
    const nonGet = fetchCalls().filter(([, init]) => init?.method && init.method !== 'GET');
    expect(nonGet.every(([url, init]) => url === '/api/user/active-scenario' && init?.method === 'PUT')).toBe(true);
    expect(activeScenarioPuts()).toEqual(['s0']);
    expect(comparePuts()).toEqual([]);
    expect(fetchCalls().filter(isScenarioPut)).toHaveLength(0);
    expect(scenarioPostCalls()).toHaveLength(0);
    expect(sendKeyCalls()).toHaveLength(0);
  });

  test('an old decrypt cannot overwrite a later account, even after A to B to A', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'ABCDEF');
    localStorage.setItem('nextlife_e2ee_key_user-2', 'GHIJKL');
    let resolveOld!: (value: SimulationParams) => void;
    decryptData.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
      .mockResolvedValue({ ...initialParams, baseExchangeRate: 2222 });
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': {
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
    const selectionPutsBeforeStaleResolve = activeScenarioPuts();
    await act(async () => resolveOld({ ...initialParams, baseExchangeRate: 1111 }));
    expect(result.current.activeParams.baseExchangeRate).toBe(2222);
    // 낡은 복호화는 선택 기록을 새로 만들지 않고, 기록된 값도 전부 현재
    // 목록의 s1뿐이다(잘못된 계정 값이 기록되지 않음). 시나리오/보안키
    // 데이터 수정 호출은 여전히 금지한다.
    expect(activeScenarioPuts()).toEqual(selectionPutsBeforeStaleResolve);
    expect(activeScenarioPuts().every(id => id === 's1')).toBe(true);
    const nonGet = fetchCalls().filter(([, init]) => init?.method && init.method !== 'GET');
    expect(nonGet.every(([url, init]) => url === '/api/user/active-scenario' && init?.method === 'PUT')).toBe(true);
    expect(comparePuts()).toEqual([]);
    expect(fetchCalls().filter(isScenarioPut)).toHaveLength(0);
    expect(scenarioPostCalls()).toHaveLength(0);
    expect(sendKeyCalls()).toHaveLength(0);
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
    let restorePromise: Promise<RestoreKeyResult> | undefined;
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
    let restorePromise: Promise<RestoreKeyResult> | undefined;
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
    let restorePromise: Promise<RestoreKeyResult> | undefined;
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
    let restored: RestoreKeyResult | undefined;
    await act(async () => { resolveDecrypt(initialParams); restored = await restorePromise; });
    expect(restored).toBe('error');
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
    let restored: RestoreKeyResult | undefined;
    await act(async () => { rejectDecrypt(new Error('bad key')); restored = await restorePromise; });
    expect(restored).toBe('error');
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
    let restored: RestoreKeyResult | undefined;
    await act(async () => { resolveDecrypt(initialParams); restored = await restorePromise; });
    expect(restored).toBe('error');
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
    let restorePromise: Promise<RestoreKeyResult> | undefined;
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
    let restored: RestoreKeyResult | undefined;
    await act(async () => { resolveSecond(initialParams); restored = await restorePromise; });
    expect(restored).toBe('error');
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
    let restored: RestoreKeyResult | undefined;
    await act(async () => { settleFetch.resolve(okResponse()); restored = await restorePromise; });
    expect(restored).toBe('error');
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
    let restored: RestoreKeyResult | undefined;
    await act(async () => { settleFetch.reject(new Error('offline')); restored = await restorePromise; });
    expect(restored).toBe('error');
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
    let restored: RestoreKeyResult | undefined;
    await act(async () => { settleJson.resolve(encryptedBody()); restored = await restorePromise; });
    expect(restored).toBe('error');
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
    let restored: RestoreKeyResult | undefined;
    await act(async () => { settleJson.reject(new Error('bad json')); restored = await restorePromise; });
    expect(restored).toBe('error');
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
    let restored: RestoreKeyResult | undefined;
    await act(async () => { settleFetch.resolve(okResponse()); restored = await restorePromise; });
    expect(restored).toBe('error');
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
    let restored: RestoreKeyResult | undefined;
    await act(async () => { settleFetch.reject(new Error('offline')); restored = await restorePromise; });
    expect(restored).toBe('error');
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
    let restored: RestoreKeyResult | undefined;
    await act(async () => { resolveDecrypt(initialParams); restored = await restorePromise; });
    expect(restored).toBe('error');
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
    let restorePromise: Promise<RestoreKeyResult> | undefined;
    act(() => { restorePromise = result.current.handleRestoreKey('ABC123'); });
    await waitFor(() => expect(rejectDecrypt).toBeDefined());
    act(() => unmount());
    let restored: RestoreKeyResult | undefined;
    await act(async () => { rejectDecrypt(new Error('bad key')); restored = await restorePromise; });
    expect(restored).toBe('error');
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
    let restored: RestoreKeyResult | undefined;
    await act(async () => { resolveDecrypt(initialParams); restored = await restorePromise; });
    expect(restored).toBe('error');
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
    let restored: RestoreKeyResult | undefined;
    await act(async () => { rejectDecrypt(new Error('bad key')); restored = await restorePromise; });
    expect(restored).toBe('error');
    expect(result.current.restoreError).toBeNull();
    expect(localStorage.getItem(keyNameFor(USER_ID))).toBeNull();
  });

  test('a delayed restore on the same account still succeeds', async () => {
    signedIn();
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': { data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }], e2eeEnabled: true } }));
    const { result, rerender } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));
    const { restorePromise, resolveDecrypt } = await startDelayedRestore(result, rerender);
    let restored: RestoreKeyResult | undefined;
    await act(async () => { resolveDecrypt(initialParams); restored = await restorePromise; });
    expect(restored).toBe('restored');
    expect(localStorage.getItem(keyNameFor(USER_ID))).toBe('ABC123');
    expect(localStorage.getItem(backedUpNameFor(USER_ID))).toBe('true');
    expect(result.current.localKey).toBe('ABC123');
  });
});

describe('pending reset issuance safety', () => {
  test('encrypted pending legacy verifies existing key but stays blocked without writes', async () => {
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
    let restored: RestoreKeyResult = 'error';
    await act(async () => { restored = await result.current.handleRestoreKey('WRONG1'); });
    expect(restored).toBe('invalid');
    expect(result.current.restoreError).toBe('보안키가 올바르지 않습니다.');
    expect(result.current.scenarios).toHaveLength(0);
    expect(writes).not.toHaveBeenCalled();
    await act(async () => { restored = await result.current.handleRestoreKey('ABCDEF'); });
    expect(restored).toBe('verified-blocked');
    expect(result.current.restoreError).toContain('보안키는 확인할 수 있지만');
    expect(result.current.readOnly).toBe(true);
    expect(result.current.scenarios).toHaveLength(0);
    expect(result.current.activeScenarioId).toBeNull();
    expect(result.current.activeParams.baseExchangeRate).not.toBe(1234);
    expect(localStorage.getItem(KEY_NAME)).toBeNull();
    const original = result.current.activeParams;
    act(() => result.current.handleUpdateActiveParams({ ...original, baseExchangeRate: 9999 }));
    expect(result.current.activeParams.baseExchangeRate).toBe(original.baseExchangeRate);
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
    let restored: RestoreKeyResult = 'error';
    await act(async () => { restored = await result.current.handleRestoreKey('ABCDEF'); });
    expect(restored).toBe('verified-blocked');
    expect(result.current.needsKeyRestore).toBe(true);
    expect(result.current.scenarios).toHaveLength(0);
    expect(result.current.restoreError).toBeTruthy();
    expect(writes).not.toHaveBeenCalled();
    expect(fetchCalls().filter(([, init]) => init?.method && init.method !== 'GET')).toEqual([]);
  });
  test('pending plaintext is blocked without a key, without storage or server writes', async () => {
    signedIn();
    const params = { ...initialParams, baseExchangeRate: 1234 };
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': {
      data: [{ id: 's1', name: 'existing', isDefault: true, data: params }],
      e2eeEnabled: true, securityKeyResetPending: true,
    } }));
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(result.current.loadError).toBeTruthy();
    expect(result.current.needsKeyRestore).toBe(false);
    expect(result.current.readOnly).toBe(true);
    expect(result.current.scenarios).toHaveLength(0);
    expect(result.current.activeScenarioId).toBeNull();
    expect(result.current.activeParams.baseExchangeRate).not.toBe(1234);
    expect(writes).not.toHaveBeenCalled();
    expect(fetchCalls().filter(([, init]) => init?.method && init.method !== 'GET')).toEqual([]);
    expect(encryptData).not.toHaveBeenCalled();
  });
  test('separately returned pending legacy plaintext is blocked without creating a server scenario', async () => {
    signedIn();
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': {
      data: [], pendingLegacyData: { ...initialParams, baseExchangeRate: 1234 },
      securityKeyResetPending: true,
    } }));
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(result.current.loadError).toBeTruthy();
    expect(result.current.readOnly).toBe(true);
    expect(result.current.scenarios).toHaveLength(0);
    expect(result.current.activeScenarioId).toBeNull();
    expect(result.current.activeParams.baseExchangeRate).not.toBe(1234);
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
    // 틀린 키를 넣으면 검증 실패만 알리고 기존 키·백업 상태는 그대로 둔다.
    let restored: RestoreKeyResult = 'error';
    await act(async () => { restored = await result.current.handleRestoreKey('WRONG1'); });
    expect(restored).toBe('invalid');
    expect(result.current.restoreError).toBe('보안키가 올바르지 않습니다.');
    expect(result.current.scenarios).toHaveLength(0);
    expect(localStorage.getItem(KEY_NAME)).toBe('WRONG1');
    expect(localStorage.getItem(backupName)).toBe('false');
    expect(writes.mock.calls.filter(([key]) => key === KEY_NAME || key === backupName)).toEqual([]);
    writes.mockRestore();
    vi.unstubAllEnvs();
  });

  test('dev pending account without a key verifies restoration without creating or saving one', async () => {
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
    let restored: RestoreKeyResult = 'error';
    await act(async () => { restored = await result.current.handleRestoreKey('ABC123'); });
    expect(restored).toBe('verified-blocked');
    expect(result.current.restoreError).toContain('보안키는 확인할 수 있지만');
    expect(result.current.needsKeyRestore).toBe(true);
    expect(result.current.readOnly).toBe(true);
    expect(result.current.scenarios).toHaveLength(0);
    expect(result.current.activeScenarioId).toBeNull();
    expect(localStorage.getItem(KEY_NAME)).toBeNull();
    expect(result.current.localKey).toBeNull();
    expect(scenarioPostCalls()).toHaveLength(0);
    expect(fetchCalls().filter(isScenarioPut)).toHaveLength(0);
    expect(fetchCalls().filter(([, init]) => init?.method && init.method !== 'GET')).toEqual([]);
    expect(sendKeyCalls()).toHaveLength(0);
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

  test('pending account verifies its existing key without issuing or saving another', async () => {
    signedIn();
    decryptData.mockResolvedValue(initialParams);
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': { data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }], securityKeyResetPending: true } }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));
    let restored: RestoreKeyResult = 'error';
    await act(async () => { restored = await result.current.handleRestoreKey('ABC123'); });
    expect(restored).toBe('verified-blocked');
    expect(result.current.restoreError).toContain('보안키는 확인할 수 있지만');
    expect(result.current.readOnly).toBe(true);
    expect(result.current.scenarios).toHaveLength(0);
    expect(result.current.activeScenarioId).toBeNull();
    expect(localStorage.getItem(KEY_NAME)).toBeNull();
    expect(fetchCalls().filter(([, init]) => init?.method && init.method !== 'GET')).toEqual([]);
    expect(sendKeyCalls()).toHaveLength(0);
  });

  test('readOnly 세션에서 복호화 가능한 키를 받아도 nonpending 응답이면 저장하지 않고 verified-blocked', async () => {
    signedIn();
    decryptData.mockResolvedValue(initialParams);
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': {
      data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }],
      securityKeyResetPending: true,
    } }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));
    expect(result.current.readOnly).toBe(true);

    // 복구 호출 시점의 서버 응답은 명시적 nonpending이지만, 호출이 시작된 렌더는 readOnly라
    // 확인 전용으로 머물러야 한다.
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': {
      data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }],
      securityKeyResetPending: false,
    } }));
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    let restored: RestoreKeyResult = 'error';
    await act(async () => { restored = await result.current.handleRestoreKey('ABC123'); });
    expect(restored).toBe('verified-blocked');
    expect(result.current.restoreError).toContain('보안키는 확인할 수 있지만');
    expect(localStorage.getItem(KEY_NAME)).toBeNull();
    expect(localStorage.getItem(`nextlife_e2ee_backed_up_${USER_ID}`)).toBeNull();
    expect(result.current.localKey).toBeNull();
    expect(writes).not.toHaveBeenCalled();
    expect(fetchCalls().filter(([, init]) => init?.method && init.method !== 'GET')).toEqual([]);
    writes.mockRestore();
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
    expect(sendKeyCalls()[0][1]?.headers).toMatchObject({ 'X-Expected-User-Id': USER_ID });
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

  // readOnly가 된 뒤에는 남은 keyNotice가 있어도 POST·localStorage 쓰기 전에 중단한다.
  test('readOnly에서는 handleRetrySendKey가 POST나 저장을 하지 않는다', async () => {
    signedIn();
    let pendingPhase = false;
    vi.stubGlobal('fetch', vi.fn(async (url: string, _init?: RequestInit) => {
      if (url === '/api/user/send-backup-key') {
        return { ok: false, status: 429, json: async () => ({ error: '너무 많은 요청입니다.' }) } as unknown as Response;
      }
      if (url === '/api/scenarios') {
        return pendingPhase
          ? { ok: true, json: async () => ({ data: [{ id: 's1', name: 'x', isDefault: true, data: initialParams }], e2eeEnabled: true, securityKeyResetPending: true }) } as unknown as Response
          : { ok: true, json: async () => ({ data: [], securityKeyResetPending: false }) } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));
    const { result, rerender } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.keyNotice?.status).toBe('failed'));
    expect(sendKeyCalls()).toHaveLength(1);

    pendingPhase = true;
    sessionState.data = { user: { id: 'user-2' } };
    sessionState.status = 'authenticated';
    rerender();
    await waitFor(() => expect(result.current.readOnly).toBe(true));
    expect(result.current.needsKeyRestore).toBe(false);
    // 계정이 바뀌면 이전 계정의 발급 안내는 절대 남지 않는다.
    expect(result.current.keyNotice).toBeNull();

    const writes = vi.spyOn(Storage.prototype, 'setItem');
    let outcome: unknown;
    await act(async () => { outcome = await result.current.handleRetrySendKey(); });
    expect(outcome).toMatchObject({ success: false });
    expect(sendKeyCalls()).toHaveLength(1);
    expect(result.current.keyNotice).toBeNull();
    expect(localStorage.getItem(`nextlife_e2ee_backed_up_user-2`)).toBeNull();
    expect(writes).not.toHaveBeenCalled();
    writes.mockRestore();
  }, 10000);

  test('readOnly에서는 handleAcknowledgeKey가 localStorage 쓰기나 상태 전이를 하지 않는다', async () => {
    signedIn();
    let pendingPhase = false;
    vi.stubGlobal('fetch', vi.fn(async (url: string, _init?: RequestInit) => {
      if (url === '/api/user/send-backup-key') {
        return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
      }
      if (url === '/api/scenarios') {
        return pendingPhase
          ? { ok: true, json: async () => ({ data: [{ id: 's1', name: 'x', isDefault: true, data: initialParams }], e2eeEnabled: true, securityKeyResetPending: true }) } as unknown as Response
          : { ok: true, json: async () => ({ data: [], securityKeyResetPending: false }) } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));
    const { result, rerender } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.keyNotice?.status).toBe('sent'));

    pendingPhase = true;
    sessionState.data = { user: { id: 'user-2' } };
    sessionState.status = 'authenticated';
    rerender();
    await waitFor(() => expect(result.current.readOnly).toBe(true));
    expect(result.current.needsKeyRestore).toBe(false);
    // 계정이 바뀌면 이전 계정의 발급 안내는 절대 남지 않는다.
    expect(result.current.keyNotice).toBeNull();

    const writes = vi.spyOn(Storage.prototype, 'setItem');
    await act(async () => { result.current.handleAcknowledgeKey(); });
    expect(result.current.keyNotice).toBeNull();
    expect(result.current.localKey).toBeNull();
    expect(localStorage.getItem(`nextlife_e2ee_backed_up_user-2`)).toBeNull();
    expect(localStorage.getItem(`nextlife_e2ee_backed_up_${USER_ID}`)).toBe('false');
    expect(writes).not.toHaveBeenCalled();
    writes.mockRestore();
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
      // 정상(nonpending) 계정임을 서버 응답에 명시한다. mockFetch의 기본값에 기대지 않는다.
      '/api/scenarios': {
        data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }],
        securityKeyResetPending: false,
      },
    }));

    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.keyNotice?.status).toBe('unbacked'));
    expect(result.current.keyNotice!.key).toBe('KEY123');
    // 재발급이 아니라 이미 가진 키를 다시 안내하는 것이므로 새 발송이 나가면 안 된다.
    expect(sendKeyCalls()).toHaveLength(0);
    // unbacked 안내는 localKey만으로 렌더 중 나타나므로 서버 응답보다 먼저 뜰 수 있다.
    // 그 시점의 readOnly는 "상태 불명"이다. 확인은 계정 상태가 명시적으로 확인된
    // 뒤에만 누른다(확인 전 누름은 아래 별도 테스트에서 차단되는 것을 검증한다).
    await waitFor(() => {
      expect(result.current.isLoaded).toBe(true);
      expect(result.current.readOnly).toBe(false);
    });

    await act(async () => { result.current.handleAcknowledgeKey(); });
    await waitFor(() => expect(result.current.keyNotice).toBeNull());
    expect(localStorage.getItem(`nextlife_e2ee_backed_up_${USER_ID}`)).toBe('true');
  }, 10000);

  test('계정 상태 확인이 끝나기 전에 확인을 눌러도 백업 확인 쓰기를 하지 않는다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'KEY123');
    localStorage.setItem(`nextlife_e2ee_backed_up_${USER_ID}`, 'false');
    decryptData.mockResolvedValue(initialParams);
    let resolveScenarios!: (response: unknown) => void;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/scenarios') {
        // 서버 응답을 보류해 resetStatus가 아직 설정되지 않은 상태(상태 불명)를 만든다.
        return new Promise((resolve) => { resolveScenarios = resolve; }) as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));

    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.keyNotice?.status).toBe('unbacked'));
    expect(result.current.readOnly).toBe(true);
    expect(result.current.isLoaded).toBe(false);

    const writes = vi.spyOn(Storage.prototype, 'setItem');
    await act(async () => { result.current.handleAcknowledgeKey(); });
    expect(result.current.keyNotice).toMatchObject({ status: 'unbacked', key: 'KEY123' });
    expect(localStorage.getItem(`nextlife_e2ee_backed_up_${USER_ID}`)).toBe('false');
    expect(writes).not.toHaveBeenCalled();
    writes.mockRestore();

    // 응답이 명시적으로 nonpending으로 돌아온 뒤에는 같은 확인이 정상 동작한다.
    await act(async () => {
      resolveScenarios({
        ok: true,
        json: async () => ({
          data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }],
          securityKeyResetPending: false,
        }),
      } as unknown as Response);
    });
    await waitFor(() => {
      expect(result.current.isLoaded).toBe(true);
      expect(result.current.readOnly).toBe(false);
    });
    await act(async () => { result.current.handleAcknowledgeKey(); });
    await waitFor(() => expect(result.current.keyNotice).toBeNull());
    expect(localStorage.getItem(`nextlife_e2ee_backed_up_${USER_ID}`)).toBe('true');
  }, 10000);

  test('A→B→A 전환 중에는 이전 계정의 키 마커를 노출하지 않는다', async () => {
    const otherId = 'user-2';
    const otherKeyName = `nextlife_e2ee_key_${otherId}`;
    localStorage.setItem(KEY_NAME, 'AAAAAA');
    localStorage.setItem(`nextlife_e2ee_backed_up_${USER_ID}`, 'false');
    localStorage.setItem(otherKeyName, 'BBBBBB');
    localStorage.setItem(`nextlife_e2ee_backed_up_${otherId}`, 'false');
    decryptData.mockResolvedValue(initialParams);
    const resolvers: Array<(response: unknown) => void> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/scenarios') {
        return new Promise((resolve) => { resolvers.push(resolve); }) as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));

    signedIn();
    const { result, rerender } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.keyNotice).toMatchObject({ status: 'unbacked', key: 'AAAAAA' }));
    expect(result.current.isLoaded).toBe(false);

    // B로 전환: 서버 응답 전에는 A의 키·알림이 B 화면에 남지 않아야 한다.
    await act(async () => {
      sessionState.data = { user: { id: otherId, email: 'b@b.c' } };
      sessionState.status = 'authenticated';
      rerender();
    });
    await waitFor(() => {
      expect(result.current.keyNotice).toBeNull();
      expect(result.current.localKey).toBeNull();
      expect(result.current.needsKeyRestore).toBe(false);
      expect(result.current.restoreError).toBeNull();
      expect(result.current.isLoaded).toBe(false);
    });
    // B의 저장 키도 서버가 nonpending을 확인하기 전에는 채우지 않는다.
    expect(result.current.keyNotice).not.toMatchObject({ key: 'BBBBBB' });

    // A로 복귀해도 낡은 A 마커가 되살아나지 않고, 로드가 끝나야 다시 도출된다.
    await act(async () => {
      sessionState.data = { user: { id: USER_ID, email: 'a@b.c' } };
      sessionState.status = 'authenticated';
      rerender();
    });
    expect(result.current.keyNotice).toBeNull();
    expect(result.current.localKey).toBeNull();
    await act(async () => {
      for (const resolve of resolvers.splice(0)) {
        resolve({
          ok: true,
          json: async () => ({
            data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }],
            securityKeyResetPending: false,
          }),
        } as unknown as Response);
      }
    });
    await waitFor(() => expect(result.current.keyNotice).toMatchObject({ status: 'unbacked', key: 'AAAAAA' }));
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

    let accepted: RestoreKeyResult | undefined;
    await act(async () => { accepted = await result.current.handleRestoreKey('WRONG1'); });

    expect(accepted).toBe('invalid');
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

    let accepted: RestoreKeyResult | undefined;
    await act(async () => { accepted = await result.current.handleRestoreKey('RIGHT1'); });

    expect(accepted).toBe('restored');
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

    let accepted: RestoreKeyResult | undefined;
    await act(async () => { accepted = await result.current.handleRestoreKey('ANY123'); });

    expect(accepted).toBe('unverifiable');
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

    let accepted: RestoreKeyResult | undefined;
    await act(async () => { accepted = await result.current.handleRestoreKey('ANY123'); });

    expect(accepted).toBe('unverifiable');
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

describe('stale key callbacks and delayed retry responses', () => {
  const keyNameFor = (id: string) => `nextlife_e2ee_key_${id}`;
  const backedNameFor = (id: string) => `nextlife_e2ee_backed_up_${id}`;
  const body = () => ({ data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }], e2eeEnabled: true, securityKeyResetPending: false });
  const switchTo = (rerender: () => void, id: string) => {
    sessionState.data = { user: { id } }; sessionState.status = 'authenticated'; rerender();
  };
  const setupUnbackedA = async () => {
    localStorage.setItem(keyNameFor(USER_ID), 'ABCDEF');
    localStorage.setItem(keyNameFor('user-2'), 'GHIJKL');
    localStorage.setItem(backedNameFor('user-2'), 'true');
    decryptData.mockResolvedValue(initialParams);
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': body() }));
    signedIn();
    const hook = renderHook(() => useScenarios());
    await waitFor(() => expect(hook.result.current.isLoaded).toBe(true));
    expect(hook.result.current.keyNotice).toMatchObject({ status: 'unbacked', key: 'ABCDEF' });
    return hook;
  };
  const deferredSendFetch = () => {
    let settle!: { resolve: (v: Response) => void };
    const base = mockFetch({ '/api/scenarios': body() });
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (url === '/api/user/send-backup-key') return new Promise<Response>((resolve) => { settle = { resolve }; });
      return base(url, init);
    }));
    return { settleRef: () => settle };
  };
  const okSend = () => ({ ok: true, json: async () => ({ success: true }) } as unknown as Response);

  test('stored A callbacks do not POST or write after A to B', async () => {
    const { result, rerender } = await setupUnbackedA();
    const staleAck = result.current.handleAcknowledgeKey;
    const staleRetry = result.current.handleRetrySendKey;
    switchTo(rerender, 'user-2');
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(result.current.keyNotice).toBeNull();
    expect(result.current.localKey).toBe('GHIJKL');
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    act(() => staleAck());
    await act(async () => { await staleRetry(); });
    expect(writes).not.toHaveBeenCalled();
    expect(sendKeyCalls()).toHaveLength(0);
    expect(localStorage.getItem(backedNameFor(USER_ID))).not.toBe('true');
    expect(result.current.localKey).toBe('GHIJKL');
    expect(result.current.keyNotice).toBeNull();
  });

  test('stored A callbacks do not act after same user becomes readOnly (pending)', async () => {
    const { result, rerender } = await setupUnbackedA();
    const staleAck = result.current.handleAcknowledgeKey;
    const staleRetry = result.current.handleRetrySendKey;
    const staleRestore = result.current.handleRestoreKey;
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': { ...body(), securityKeyResetPending: true } }));
    act(() => result.current.handleRetryLoad());
    await waitFor(() => expect(result.current.readOnly).toBe(true));
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const fetchCount = fetchCalls().length;
    act(() => staleAck());
    await act(async () => { await staleRetry(); });
    let outcome: RestoreKeyResult | undefined;
    await act(async () => { outcome = await staleRestore('ABCDEF'); });
    expect(outcome).toBe('error');
    expect(writes).not.toHaveBeenCalled();
    expect(sendKeyCalls()).toHaveLength(0);
    expect(fetchCalls()).toHaveLength(fetchCount);
    expect(localStorage.getItem(backedNameFor(USER_ID))).not.toBe('true');
    expect(result.current.localKey).toBe('ABCDEF');
  });

  test('stored A restore does not fetch or write after A to B', async () => {
    signedIn();
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': { data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }], e2eeEnabled: true } }));
    const { result, rerender } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));
    const staleRestore = result.current.handleRestoreKey;
    switchTo(rerender, 'user-2');
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const fetchCount = fetchCalls().length;
    let outcome: RestoreKeyResult | undefined;
    await act(async () => { outcome = await staleRestore('ABCDEF'); });
    expect(outcome).toBe('error');
    expect(fetchCalls()).toHaveLength(fetchCount);
    expect(writes).not.toHaveBeenCalled();
  });

  test('delayed retry response after A to B writes nothing and changes no B UI', async () => {
    const { result, rerender } = await setupUnbackedA();
    const { settleRef } = deferredSendFetch();
    let retryPromise: Promise<unknown> | undefined;
    act(() => { retryPromise = result.current.handleRetrySendKey(); });
    await waitFor(() => expect(settleRef()).toBeDefined());
    switchTo(rerender, 'user-2');
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(result.current.keyNotice).toBeNull();
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    await act(async () => { settleRef().resolve(okSend()); await retryPromise; });
    expect(writes).not.toHaveBeenCalled();
    expect(localStorage.getItem(backedNameFor(USER_ID))).not.toBe('true');
    expect(result.current.localKey).toBe('GHIJKL');
    expect(result.current.keyNotice).toBeNull();
  });

  test('delayed retry keeps X-Expected-User-Id fixed to A after A to B', async () => {
    const { result, rerender } = await setupUnbackedA();
    const { settleRef } = deferredSendFetch();
    let retryPromise: Promise<unknown> | undefined;
    act(() => { retryPromise = result.current.handleRetrySendKey(); });
    await waitFor(() => expect(settleRef()).toBeDefined());
    // 지연 중에도 시작 시점의 A 헤더가 이미 전송된 호출에 고정돼 있어야 한다.
    expect(sendKeyCalls()).toHaveLength(1);
    expect(sendKeyCalls()[0][1]?.headers).toMatchObject({ 'X-Expected-User-Id': USER_ID });
    switchTo(rerender, 'user-2');
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    // B로 바뀐 뒤에도 이미 보낸 헤더는 A로 남는다(새 B 헤더로 바뀌지 않는다).
    expect(sendKeyCalls()).toHaveLength(1);
    expect(sendKeyCalls()[0][1]?.headers).toMatchObject({ 'X-Expected-User-Id': USER_ID });
    await act(async () => { settleRef().resolve(okSend()); await retryPromise; });
  });

  test('delayed retry response after A to B to A is still invalid', async () => {
    const { result, rerender } = await setupUnbackedA();
    const { settleRef } = deferredSendFetch();
    let retryPromise: Promise<unknown> | undefined;
    act(() => { retryPromise = result.current.handleRetrySendKey(); });
    await waitFor(() => expect(settleRef()).toBeDefined());
    switchTo(rerender, 'user-2');
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    switchTo(rerender, USER_ID);
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(result.current.keyNotice).toMatchObject({ status: 'unbacked', key: 'ABCDEF' });
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    await act(async () => { settleRef().resolve(okSend()); await retryPromise; });
    expect(writes).not.toHaveBeenCalled();
    expect(localStorage.getItem(backedNameFor(USER_ID))).not.toBe('true');
    expect(result.current.keyNotice).toMatchObject({ status: 'unbacked', key: 'ABCDEF' });
  });

  test('delayed retry response after unmount writes nothing', async () => {
    const { result, unmount } = await setupUnbackedA();
    const { settleRef } = deferredSendFetch();
    let retryPromise: Promise<unknown> | undefined;
    act(() => { retryPromise = result.current.handleRetrySendKey(); });
    await waitFor(() => expect(settleRef()).toBeDefined());
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    unmount();
    await act(async () => { settleRef().resolve(okSend()); await retryPromise; });
    expect(writes).not.toHaveBeenCalled();
    expect(localStorage.getItem(backedNameFor(USER_ID))).not.toBe('true');
  });

  test('delayed retry failure response is preserved as failed with server reason', async () => {
    const { result } = await setupUnbackedA();
    const { settleRef } = deferredSendFetch();
    let retryPromise: Promise<unknown> | undefined;
    act(() => { retryPromise = result.current.handleRetrySendKey(); });
    await waitFor(() => expect(settleRef()).toBeDefined());
    await waitFor(() => expect(result.current.keyNotice).toMatchObject({ status: 'sending', key: 'ABCDEF' }));
    const failedSend = { ok: false, status: 429, json: async () => ({ error: '너무 많은 요청입니다.' }) } as unknown as Response;
    let outcome: unknown;
    await act(async () => { settleRef().resolve(failedSend); outcome = await retryPromise; });
    expect(outcome).toMatchObject({ success: false, error: '너무 많은 요청입니다.' });
    expect(result.current.keyNotice).toMatchObject({ status: 'failed', key: 'ABCDEF', error: '너무 많은 요청입니다.' });
    expect(localStorage.getItem(backedNameFor(USER_ID))).not.toBe('true');
    expect(sendKeyCalls()).toHaveLength(1);
  });

  test('acknowledgement during in-flight retry invalidates the delayed retry response', async () => {
    const { result } = await setupUnbackedA();
    const { settleRef } = deferredSendFetch();
    let retryPromise: Promise<unknown> | undefined;
    act(() => { retryPromise = result.current.handleRetrySendKey(); });
    await waitFor(() => expect(settleRef()).toBeDefined());
    await waitFor(() => expect(result.current.keyNotice).toMatchObject({ status: 'sending', key: 'ABCDEF' }));
    await act(async () => { result.current.handleAcknowledgeKey(); });
    expect(result.current.keyNotice).toBeNull();
    expect(result.current.localKey).toBe('ABCDEF');
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    await act(async () => { settleRef().resolve(okSend()); await retryPromise; });
    expect(writes).not.toHaveBeenCalled();
    expect(result.current.keyNotice).toBeNull();
    expect(result.current.localKey).toBe('ABCDEF');
  });

  // 계약 변경: 이전에는 요청 중 두 번째 호출이 두 번째 POST를 만들었고 오래된 응답만
  // 토큰으로 무효화했다. 이제 동기 단일 진행 잠금으로 같은 계정/발급 시도에서는
  // 요청 중 두 번째 호출이 POST를 만들지 않는다(1회 POST). 대신 첫 응답이 정상
  // 적용되는지, 두 번째 호출이 상태를 깨지 않는지를 검증한다.
  test('a second retry while one is in flight does not POST again', async () => {
    const { result } = await setupUnbackedA();
    const resolvers: Array<(v: Response) => void> = [];
    const base = mockFetch({ '/api/scenarios': body() });
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (url === '/api/user/send-backup-key') return new Promise<Response>((resolve) => { resolvers.push(resolve); });
      return base(url, init);
    }));
    let first: Promise<unknown> | undefined;
    let second: Promise<unknown> | undefined;
    act(() => { first = result.current.handleRetrySendKey(); });
    await waitFor(() => expect(resolvers).toHaveLength(1));
    act(() => { second = result.current.handleRetrySendKey(); });
    // 두 번째 호출은 동기 잠금에 막혀 POST를 만들지 않는다.
    expect(resolvers).toHaveLength(1);
    expect(sendKeyCalls()).toHaveLength(1);
    let secondOutcome: unknown;
    await act(async () => { secondOutcome = await second; });
    expect(secondOutcome).toMatchObject({ success: false });
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    await act(async () => { resolvers[0]!(okSend()); await first; });
    expect(writes).toHaveBeenCalled();
    expect(result.current.keyNotice).toMatchObject({ status: 'sent', key: 'ABCDEF' });
    expect(localStorage.getItem(backedNameFor(USER_ID))).toBe('true');
    expect(sendKeyCalls()).toHaveLength(1);
  });

  test('two handleRetrySendKey calls in the same batch POST only once', async () => {
    const { result } = await setupUnbackedA();
    const resolvers: Array<(v: Response) => void> = [];
    const base = mockFetch({ '/api/scenarios': body() });
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (url === '/api/user/send-backup-key') return new Promise<Response>((resolve) => { resolvers.push(resolve); });
      return base(url, init);
    }));
    let first: Promise<unknown> | undefined;
    let second: Promise<unknown> | undefined;
    // 같은 act 배치 안에서 두 번 호출한다 — setKeyIssuance 커밋보다 먼저 두 번째
    // 호출이 들어와도 동기 잠금이 두 번째 POST를 막아야 한다.
    act(() => { first = result.current.handleRetrySendKey(); second = result.current.handleRetrySendKey(); });
    expect(resolvers).toHaveLength(1);
    expect(sendKeyCalls()).toHaveLength(1);
    let secondOutcome: unknown;
    await act(async () => { secondOutcome = await second; });
    expect(secondOutcome).toMatchObject({ success: false });
    await act(async () => { resolvers[0]!(okSend()); await first; });
    expect(result.current.keyNotice).toMatchObject({ status: 'sent', key: 'ABCDEF' });
    expect(localStorage.getItem(backedNameFor(USER_ID))).toBe('true');
    expect(sendKeyCalls()).toHaveLength(1);
  });

  test('manual retry works again after a rejected retry fetch', async () => {
    const { result } = await setupUnbackedA();
    const base = mockFetch({ '/api/scenarios': body() });
    let sendAttempts = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/user/send-backup-key') {
        sendAttempts += 1;
        if (sendAttempts === 1) throw new Error('network down');
        return okSend();
      }
      return base(url, init);
    }));
    await act(async () => { await result.current.handleRetrySendKey(); });
    expect(result.current.keyNotice).toMatchObject({ status: 'failed', key: 'ABCDEF' });
    expect(sendKeyCalls()).toHaveLength(1);
    await act(async () => { await result.current.handleRetrySendKey(); });
    expect(result.current.keyNotice).toMatchObject({ status: 'sent', key: 'ABCDEF' });
    expect(localStorage.getItem(backedNameFor(USER_ID))).toBe('true');
    expect(sendKeyCalls()).toHaveLength(2);
  });

  test('manual retry works after A to B to A and a late response', async () => {
    const { result, rerender } = await setupUnbackedA();
    const { settleRef } = deferredSendFetch();
    let retryPromise: Promise<unknown> | undefined;
    act(() => { retryPromise = result.current.handleRetrySendKey(); });
    await waitFor(() => expect(settleRef()).toBeDefined());
    switchTo(rerender, 'user-2');
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    switchTo(rerender, USER_ID);
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    await act(async () => { settleRef().resolve(okSend()); await retryPromise; });
    expect(result.current.keyNotice).toMatchObject({ status: 'unbacked', key: 'ABCDEF' });
    expect(localStorage.getItem(backedNameFor(USER_ID))).not.toBe('true');
    expect(sendKeyCalls()).toHaveLength(1);
    // 늦은 응답으로 무효화된 뒤에도 새 명시적 재시도는 막히지 않아야 한다.
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/user/send-backup-key') return okSend();
      return mockFetch({ '/api/scenarios': body() })(url, init);
    }));
    await act(async () => { await result.current.handleRetrySendKey(); });
    expect(result.current.keyNotice).toMatchObject({ status: 'sent', key: 'ABCDEF' });
    expect(localStorage.getItem(backedNameFor(USER_ID))).toBe('true');
    expect(sendKeyCalls()).toHaveLength(1);
  });

  test('retry after writable to readOnly to writable is not blocked by the old in-flight request', async () => {
    const { result } = await setupUnbackedA();
    let pendingPhase = false;
    const resolvers: Array<(v: Response) => void> = [];
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (url === '/api/user/send-backup-key') return new Promise<Response>((resolve) => { resolvers.push(resolve); });
      return mockFetch({ '/api/scenarios': { ...body(), securityKeyResetPending: pendingPhase } })(url, init);
    }));
    let first: Promise<unknown> | undefined;
    act(() => { first = result.current.handleRetrySendKey(); });
    await waitFor(() => expect(resolvers).toHaveLength(1));
    pendingPhase = true;
    act(() => { result.current.handleRetryLoad(); });
    await waitFor(() => expect(result.current.readOnly).toBe(true));
    pendingPhase = false;
    act(() => { result.current.handleRetryLoad(); });
    await waitFor(() => expect(result.current.readOnly).toBe(false));
    // 첫 요청이 아직 진행 중이어도, 상태 전환으로 무효화된 세대에서는 새 재시도가 가능하다.
    let second: Promise<unknown> | undefined;
    act(() => { second = result.current.handleRetrySendKey(); });
    expect(resolvers).toHaveLength(2);
    await act(async () => { resolvers[0]!(okSend()); await first; });
    expect(result.current.keyNotice).toMatchObject({ status: 'sending', key: 'ABCDEF' });
    expect(localStorage.getItem(backedNameFor(USER_ID))).not.toBe('true');
    await act(async () => { resolvers[1]!(okSend()); await second; });
    expect(result.current.keyNotice).toMatchObject({ status: 'sent', key: 'ABCDEF' });
    expect(localStorage.getItem(backedNameFor(USER_ID))).toBe('true');
    expect(sendKeyCalls()).toHaveLength(2);
  });

  test('retry response resolving before the sending commit still applies', async () => {
    const { result } = await setupUnbackedA();
    const base = mockFetch({ '/api/scenarios': body() });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/user/send-backup-key') return okSend();
      return base(url, init);
    }));
    // act으로 감싸지 않고 호출해 sending 커밋보다 먼저 microtask가 돌도록 한다.
    // (React가 동기 플러시하면 이 assert는 실패해 커밋 전 경합이 검증되지 않았음을 드러낸다.)
    const retryPromise = result.current.handleRetrySendKey();
    expect(result.current.keyNotice).toMatchObject({ status: 'unbacked', key: 'ABCDEF' });
    await act(async () => { await retryPromise; });
    expect(result.current.keyNotice).toMatchObject({ status: 'sent', key: 'ABCDEF' });
    expect(localStorage.getItem(backedNameFor(USER_ID))).toBe('true');
  });

  // 초기 발급 POST: 상태 확인 중 unknown->nonpending 전이는 정상 반영해야 한다.
  test('initial issuance response applies after unknown becomes nonpending', async () => {
    signedIn();
    let settleSend!: (v: Response) => void;
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/user/send-backup-key') return new Promise<Response>((resolve) => { settleSend = resolve; });
      if (url === '/api/scenarios') return Promise.resolve({ ok: true, json: async () => ({ data: [], securityKeyResetPending: false }) } as unknown as Response);
      return Promise.resolve({ ok: true, json: async () => ({ success: true }) } as unknown as Response);
    }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.keyNotice).toMatchObject({ status: 'sending' }));
    await waitFor(() => expect(result.current.readOnly).toBe(false));
    const issuedKey = result.current.keyNotice!.key;
    await act(async () => { settleSend(okSend()); });
    await waitFor(() => expect(result.current.keyNotice).toMatchObject({ status: 'sent', key: issuedKey }));
    expect(sendKeyCalls()).toHaveLength(1);
  });

  // 초기 발급 POST가 시작된 뒤 같은 계정이 readOnly(pending)가 되면 늦은 응답은 sent/failed로 전이하지 않는다.
  // POST 자체가 취소됐다는 뜻이 아니다 — 시작된 1건의 POST는 그대로 남는다.
  test('initial issuance response does not apply after same account becomes readOnly', async () => {
    signedIn();
    let pendingPhase = false;
    let settleSend!: (v: Response) => void;
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/user/send-backup-key') return new Promise<Response>((resolve) => { settleSend = resolve; });
      if (url === '/api/scenarios') return Promise.resolve({ ok: true, json: async () => pendingPhase
        ? { data: [], securityKeyResetPending: true }
        : { data: [], securityKeyResetPending: false } } as unknown as Response);
      return Promise.resolve({ ok: true, json: async () => ({ success: true }) } as unknown as Response);
    }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.keyNotice).toMatchObject({ status: 'sending' }));
    await waitFor(() => expect(result.current.readOnly).toBe(false));
    const issuedKey = result.current.keyNotice!.key;
    pendingPhase = true;
    act(() => { result.current.handleRetryLoad(); });
    await waitFor(() => expect(result.current.readOnly).toBe(true));
    expect(result.current.keyNotice).toMatchObject({ status: 'sending', key: issuedKey });
    await act(async () => { settleSend(okSend()); });
    // 늦은 성공 응답이 sent로 바꾸지 않아야 한다.
    expect(result.current.keyNotice).toMatchObject({ status: 'sending', key: issuedKey });
    expect(sendKeyCalls()).toHaveLength(1);
    expect(localStorage.getItem(backedNameFor(USER_ID))).toBe('false');
  });

  // notice 세대: sending 시절 콜백을 sent 이후에 호출해도 백업 완료로 표시하지 않는다.
  test('acknowledge captured during sending does not mark backed up after notice becomes sent', async () => {
    signedIn();
    let settleSend!: (v: Response) => void;
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/user/send-backup-key') return new Promise<Response>((resolve) => { settleSend = resolve; });
      if (url === '/api/scenarios') return Promise.resolve({ ok: true, json: async () => ({ data: [], securityKeyResetPending: false }) } as unknown as Response);
      return Promise.resolve({ ok: true, json: async () => ({ success: true }) } as unknown as Response);
    }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.keyNotice).toMatchObject({ status: 'sending' }));
    const staleAck = result.current.handleAcknowledgeKey;
    const issuedKey = result.current.keyNotice!.key;
    await act(async () => { settleSend(okSend()); });
    await waitFor(() => expect(result.current.keyNotice).toMatchObject({ status: 'sent', key: issuedKey }));
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    act(() => { staleAck(); });
    expect(writes).not.toHaveBeenCalled();
    expect(localStorage.getItem(backedNameFor(USER_ID))).toBe('false');
    expect(result.current.localKey).toBeNull();
    // 현재 notice의 콜백은 정상 동작한다.
    await act(async () => { result.current.handleAcknowledgeKey(); });
    expect(localStorage.getItem(backedNameFor(USER_ID))).toBe('true');
    expect(result.current.localKey).toBe(issuedKey);
  });

  // notice 세대: 확인된 뒤 보관한 ack/retry가 새로 저장된 다른 키를 백업 완료로 표시하거나 재전송하지 않는다.
  test('callbacks captured before acknowledgement do not act on a later stored key', async () => {
    const { result } = await setupUnbackedA();
    const staleAck = result.current.handleAcknowledgeKey;
    const staleRetry = result.current.handleRetrySendKey;
    await act(async () => { result.current.handleAcknowledgeKey(); });
    expect(localStorage.getItem(backedNameFor(USER_ID))).toBe('true');
    // 이후 다른 키가 저장되고 백업 미확인 상태가 됐다고 가정한다.
    localStorage.setItem(keyNameFor(USER_ID), 'ZZZZZZ');
    localStorage.setItem(backedNameFor(USER_ID), 'false');
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    act(() => { staleAck(); });
    await act(async () => { await staleRetry(); });
    expect(writes).not.toHaveBeenCalled();
    expect(sendKeyCalls()).toHaveLength(0);
    expect(localStorage.getItem(backedNameFor(USER_ID))).toBe('false');
    expect(result.current.localKey).toBe('ABCDEF');
  });

  // notice 세대: failed 시절 retry를 sent 이후에 호출해도 이전 키를 다시 보내지 않는다.
  test('retry captured during failed does not resend after notice becomes sent', async () => {
    signedIn();
    let sendShouldFail = true;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/user/send-backup-key') {
        return sendShouldFail
          ? { ok: false, status: 429, json: async () => ({ error: '너무 많은 요청입니다.' }) } as unknown as Response
          : { ok: true, json: async () => ({ success: true }) } as unknown as Response;
      }
      if (url === '/api/scenarios') return { ok: true, json: async () => ({ data: [], securityKeyResetPending: false }) } as unknown as Response;
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.keyNotice?.status).toBe('failed'));
    const staleRetry = result.current.handleRetrySendKey;
    const issuedKey = result.current.keyNotice!.key;
    sendShouldFail = false;
    await act(async () => { await result.current.handleRetrySendKey(); });
    await waitFor(() => expect(result.current.keyNotice).toMatchObject({ status: 'sent', key: issuedKey }));
    expect(sendKeyCalls()).toHaveLength(2);
    await act(async () => { await staleRetry(); });
    expect(sendKeyCalls()).toHaveLength(2);
  });

  // StrictMode replay: 초기 발급은 한 번만 보내고 늦은 응답도 정상 적용한다.
  test('initial issuance under StrictMode sends once and applies', async () => {
    const { StrictMode } = await import('react');
    const wrapper = ({ children }: { children: React.ReactNode }) => <StrictMode>{children}</StrictMode>;
    signedIn();
    let settleSend!: (v: Response) => void;
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/user/send-backup-key') return new Promise<Response>((resolve) => { settleSend = resolve; });
      if (url === '/api/scenarios') return Promise.resolve({ ok: true, json: async () => ({ data: [], securityKeyResetPending: false }) } as unknown as Response);
      return Promise.resolve({ ok: true, json: async () => ({ success: true }) } as unknown as Response);
    }));
    const { result } = renderHook(() => useScenarios(), { wrapper });
    await waitFor(() => expect(result.current.keyNotice).toMatchObject({ status: 'sending' }));
    const issuedKey = result.current.keyNotice!.key;
    await act(async () => { settleSend(okSend()); });
    await waitFor(() => expect(result.current.keyNotice).toMatchObject({ status: 'sent', key: issuedKey }));
    expect(sendKeyCalls()).toHaveLength(1);
  });

  // unmount: 초기 발급 POST의 늦은 응답이 백업 표시를 바꾸지 않는다.
  test('initial issuance response after unmount writes nothing', async () => {
    signedIn();
    let settleSend!: (v: Response) => void;
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/user/send-backup-key') return new Promise<Response>((resolve) => { settleSend = resolve; });
      if (url === '/api/scenarios') return Promise.resolve({ ok: true, json: async () => ({ data: [], securityKeyResetPending: false }) } as unknown as Response);
      return Promise.resolve({ ok: true, json: async () => ({ success: true }) } as unknown as Response);
    }));
    const { result, unmount } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.keyNotice).toMatchObject({ status: 'sending' }));
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    unmount();
    await act(async () => { settleSend(okSend()); });
    expect(writes).not.toHaveBeenCalled();
    expect(sendKeyCalls()).toHaveLength(1);
    expect(localStorage.getItem(backedNameFor(USER_ID))).toBe('false');
  });

  // A→B→A: 초기 발급 POST의 늦은 응답은 돌아온 A에도 적용되지 않는다.
  test('initial issuance response after A to B to A does not apply', async () => {
    signedIn();
    localStorage.setItem('nextlife_e2ee_key_user-2', 'GHIJKL');
    localStorage.setItem('nextlife_e2ee_backed_up_user-2', 'true');
    let settleSend!: (v: Response) => void;
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/user/send-backup-key') return new Promise<Response>((resolve) => { settleSend = resolve; });
      if (url === '/api/scenarios') return Promise.resolve({ ok: true, json: async () => ({ data: [], securityKeyResetPending: false }) } as unknown as Response);
      return Promise.resolve({ ok: true, json: async () => ({ success: true }) } as unknown as Response);
    }));
    const { result, rerender } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.keyNotice).toMatchObject({ status: 'sending' }));
    const issuedKey = result.current.keyNotice!.key;
    sessionState.data = { user: { id: 'user-2' } }; sessionState.status = 'authenticated'; rerender();
    await waitFor(() => expect(result.current.localKey).toBeNull());
    signedIn(); rerender();
    // A로 돌아오면 세션 동기화가 발급 안내는 지우고 저장된 키의 unbacked 안내로 바뀐다.
    await waitFor(() => expect(result.current.keyNotice).toMatchObject({ status: 'unbacked', key: issuedKey }));
    await act(async () => { settleSend(okSend()); });
    expect(result.current.keyNotice).toMatchObject({ status: 'unbacked', key: issuedKey });
    expect(sendKeyCalls()).toHaveLength(1);
  });

  // writable→readOnly→writable 왕복 뒤 늦은 초기 발급 응답은 sent/백업 완료로 적용되지 않고,
  // writable 복귀 시 sending에 갇히지 않고 재시도 가능한 failed를 보인다. 자동 재발송 없음.
  test('initial issuance response after writable to readOnly to writable does not apply and becomes retryable', async () => {
    signedIn();
    let pendingPhase = false;
    let settleSend!: (v: Response) => void;
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/user/send-backup-key') return new Promise<Response>((resolve) => { settleSend = resolve; });
      if (url === '/api/scenarios') return Promise.resolve({ ok: true, json: async () => pendingPhase
        ? { data: [], securityKeyResetPending: true }
        : { data: [], securityKeyResetPending: false } } as unknown as Response);
      return Promise.resolve({ ok: true, json: async () => ({ success: true }) } as unknown as Response);
    }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.keyNotice).toMatchObject({ status: 'sending' }));
    await waitFor(() => expect(result.current.readOnly).toBe(false));
    const issuedKey = result.current.keyNotice!.key;
    pendingPhase = true;
    act(() => { result.current.handleRetryLoad(); });
    await waitFor(() => expect(result.current.readOnly).toBe(true));
    await act(async () => { settleSend(okSend()); });
    expect(result.current.keyNotice).toMatchObject({ status: 'sending', key: issuedKey });
    pendingPhase = false;
    act(() => { result.current.handleRetryLoad(); });
    await waitFor(() => expect(result.current.readOnly).toBe(false));
    await waitFor(() => expect(result.current.keyNotice).toMatchObject({ status: 'failed', key: issuedKey }));
    expect(localStorage.getItem(backedNameFor(USER_ID))).toBe('false');
    expect(sendKeyCalls()).toHaveLength(1);
    // 사용자가 직접 재시도하면 같은 키로 한 번 더 보내고 sent가 된다.
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/user/send-backup-key') return okSend();
      if (url === '/api/scenarios') return { ok: true, json: async () => ({ data: [], securityKeyResetPending: false }) } as unknown as Response;
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));
    await act(async () => { await result.current.handleRetrySendKey(); });
    expect(result.current.keyNotice).toMatchObject({ status: 'sent', key: issuedKey });
    // fetch 대역 교체 후의 mock 기준: 사용자가 직접 한 재시도가 1건이다.
    expect(sendKeyCalls()).toHaveLength(1);
    expect(localStorage.getItem(backedNameFor(USER_ID))).toBe('true');
  });

  // 재전송도 writable→readOnly→writable 왕복 뒤 늦은 성공 응답이 sent/백업 완료로 적용되지
  // 않고, writable 복귀 시 failed(재시도 가능)를 보인다. 자동 중복 POST 없음.
  test('retry response after writable to readOnly to writable does not apply and becomes retryable', async () => {
    const { result } = await setupUnbackedA();
    let pendingPhase = false;
    let settleSend!: (v: Response) => void;
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (url === '/api/user/send-backup-key') return new Promise<Response>((resolve) => { settleSend = resolve; });
      const base = mockFetch({ '/api/scenarios': { ...body(), securityKeyResetPending: pendingPhase } });
      return base(url, init);
    }));
    let retryPromise: Promise<unknown> | undefined;
    act(() => { retryPromise = result.current.handleRetrySendKey(); });
    await waitFor(() => expect(settleSend).toBeDefined());
    await waitFor(() => expect(result.current.keyNotice).toMatchObject({ status: 'sending', key: 'ABCDEF' }));
    pendingPhase = true;
    act(() => { result.current.handleRetryLoad(); });
    await waitFor(() => expect(result.current.readOnly).toBe(true));
    await act(async () => { settleSend(okSend()); await retryPromise; });
    // readOnly(pending) 로드에서는 복구 요구가 notice를 가린다. 늦은 성공이 백업 완료로
    // 적용되지 않았는지는 백업 표시와 POST 횟수로 확인한다.
    expect(localStorage.getItem(backedNameFor(USER_ID))).not.toBe('true');
    expect(sendKeyCalls()).toHaveLength(1);
    pendingPhase = false;
    act(() => { result.current.handleRetryLoad(); });
    await waitFor(() => expect(result.current.readOnly).toBe(false));
    await waitFor(() => expect(result.current.keyNotice).toMatchObject({ status: 'failed', key: 'ABCDEF' }));
    expect(sendKeyCalls()).toHaveLength(1);
    expect(localStorage.getItem(backedNameFor(USER_ID))).not.toBe('true');
    // 사용자가 직접 재시도하면 같은 키로 한 번 더 보내고 sent가 된다.
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/user/send-backup-key') return okSend();
      const base = mockFetch({ '/api/scenarios': body() });
      return base(url);
    }));
    await act(async () => { await result.current.handleRetrySendKey(); });
    expect(result.current.keyNotice).toMatchObject({ status: 'sent', key: 'ABCDEF' });
    // fetch 대역 교체 후의 mock 기준: 사용자가 직접 한 재시도가 1건이다.
    expect(sendKeyCalls()).toHaveLength(1);
    expect(localStorage.getItem(backedNameFor(USER_ID))).toBe('true');
  });
});

// X-Expected-User-Id: 작업 시작 시 캡처한 session.user.id를 모든 /api/scenarios
// GET·POST와 fetchWithRetry 재시도에 고정해 보낸다. (mock fetch 테스트 — 실제 쿠키
// 경계 E2E가 아니다.)
describe('useScenarios — X-Expected-User-Id 헤더', () => {
  const getScenarioCalls = () => fetchCalls().filter(([url, init]) => url === '/api/scenarios' && !init?.method);
  const headerOf = (init: RequestInit | undefined) =>
    (init?.headers as Record<string, string> | undefined)?.['X-Expected-User-Id'];

  test('초기 GET은 캡처한 session.user.id를 헤더로 보낸다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'ABCDEF');
    decryptData.mockResolvedValue(initialParams);
    vi.stubGlobal('fetch', mockFetch({
      '/api/scenarios': { data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }], e2eeEnabled: true },
    }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(getScenarioCalls().length).toBeGreaterThan(0);
    for (const [, init] of getScenarioCalls()) expect(headerOf(init)).toBe(USER_ID);
  });

  test('시나리오가 없으면 기본 시나리오 초기 POST도 헤더를 보낸다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'ABCDEF');
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': { data: [] } }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(scenarioPostCalls().length).toBeGreaterThan(0), { timeout: 8000 });
    for (const [, init] of scenarioPostCalls()) expect(headerOf(init)).toBe(USER_ID);
    expect(result.current.isLoaded).toBe(true);
  }, 15000);

  test('일반 시나리오 생성 POST도 헤더를 보낸다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'ABCDEF');
    decryptData.mockResolvedValue(initialParams);
    vi.stubGlobal('fetch', mockFetch({
      '/api/scenarios': { data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }], e2eeEnabled: true },
    }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    await act(async () => { await result.current.handleCreateScenario('추가', initialParams); });
    expect(scenarioPostCalls().length).toBeGreaterThan(0);
    for (const [, init] of scenarioPostCalls()) expect(headerOf(init)).toBe(USER_ID);
  }, 15000);

  test('fetchWithRetry 내부 재시도도 같은 캡처 헤더로 보낸다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'KEY123');
    let attempts = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/scenarios') {
        attempts += 1;
        if (attempts === 1) return { ok: false, status: 500, json: async () => ({}) } as unknown as Response;
        return { ok: true, json: async () => ({ data: [{ id: 's1', name: 'x', isDefault: true, data: initialParams }], securityKeyResetPending: false }) } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true), { timeout: 8000 });
    expect(getScenarioCalls().length).toBe(2);
    for (const [, init] of getScenarioCalls()) expect(headerOf(init)).toBe(USER_ID);
  }, 15000);

});

describe('handleCreateScenario async response isolation', () => {
  const USER_B = 'user-2';
  const keyNameFor = (id: string) => `nextlife_e2ee_key_${id}`;
  const switchTo = (rerender: () => void, id: string) => {
    sessionState.data = { user: { id } };
    sessionState.status = 'authenticated';
    rerender();
  };
  const deferredPost = () => {
    let settle!: { resolve: (v: Response) => void; reject: (e?: unknown) => void };
    const promise = new Promise<Response>((resolve, reject) => { settle = { resolve, reject }; });
    return { promise, settle };
  };
  const createdResponse = (id = 'created-1') => ({ ok: true, json: async () => ({ data: { id, name: '새 시나리오', isDefault: false, data: initialParams } }) } as unknown as Response);
  // GET by X-Expected-User-Id header; POST deferred via `post`.
  const accountFetch = (post: { promise: Promise<Response> }, bBody?: unknown) => vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/scenarios' && init?.method === 'POST') return post.promise;
    if (url === '/api/scenarios' && !init?.method) {
      const id = (init?.headers as Record<string, string> | undefined)?.['X-Expected-User-Id'];
      if (id === USER_B && bBody) return { ok: true, json: async () => bBody } as unknown as Response;
      return { ok: true, json: async () => ({ data: [{ id: 's1', name: 'A원본', isDefault: true, data: encrypted }], e2eeEnabled: true, securityKeyResetPending: false }) } as unknown as Response;
    }
    return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
  });
  const setupA = async (post: { promise: Promise<Response> }, bBody?: unknown) => {
    signedIn();
    localStorage.setItem(keyNameFor(USER_ID), 'ABCDEF');
    localStorage.setItem(keyNameFor(USER_B), 'GHIJKL');
    encryptData.mockResolvedValue(encrypted);
    decryptData.mockResolvedValue(initialParams);
    vi.stubGlobal('fetch', accountFetch(post, bBody));
    const hook = renderHook(() => useScenarios());
    await waitFor(() => expect(hook.result.current.isLoaded).toBe(true));
    await waitFor(() => expect(hook.result.current.activeScenarioId).toBe('s1'));
    return hook;
  };

  test('A to B while POST is delayed: accepted POST is not applied to B', async () => {
    const post = deferredPost();
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    const { result, rerender } = await setupA(post, { data: [{ id: 'sb1', name: 'B원본', isDefault: true, data: initialParams }], securityKeyResetPending: false });
    let createPromise!: Promise<unknown>;
    act(() => { createPromise = result.current.handleCreateScenario('새 시나리오', initialParams); });
    await waitFor(() => expect(scenarioPostCalls()).toHaveLength(1));
    expect((scenarioPostCalls()[0][1]?.headers as Record<string, string>)['X-Expected-User-Id']).toBe(USER_ID);
    switchTo(rerender, USER_B);
    await waitFor(() => expect(result.current.activeScenarioId).toBe('sb1'));
    await act(async () => { post.settle.resolve(createdResponse()); await createPromise; });
    expect(await createPromise).toBeNull();
    expect(result.current.scenarios.map(s => s.id)).toEqual(['sb1']);
    expect(result.current.activeScenarioId).toBe('sb1');
    expect(localStorage.getItem(activeScenarioKeyName(USER_B))).not.toBe('created-1');
    expect(activeScenarioPuts()).not.toContain('created-1');
    expect(scenarioPostCalls()).toHaveLength(1);
    expect(alertSpy).not.toHaveBeenCalled();
  });

  test('A to B to A while POST is delayed: stale response is not applied after returning to A', async () => {
    const post = deferredPost();
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    const { result, rerender } = await setupA(post, { data: [{ id: 'sb1', name: 'B원본', isDefault: true, data: initialParams }], securityKeyResetPending: false });
    let createPromise!: Promise<unknown>;
    act(() => { createPromise = result.current.handleCreateScenario('새 시나리오', initialParams); });
    await waitFor(() => expect(scenarioPostCalls()).toHaveLength(1));
    switchTo(rerender, USER_B);
    await waitFor(() => expect(result.current.activeScenarioId).toBe('sb1'));
    switchTo(rerender, USER_ID);
    await waitFor(() => expect(result.current.activeScenarioId).toBe('s1'));
    await act(async () => { post.settle.resolve(createdResponse()); await createPromise; });
    expect(await createPromise).toBeNull();
    expect(result.current.scenarios.map(s => s.id)).toEqual(['s1']);
    expect(result.current.activeScenarioId).toBe('s1');
    expect(localStorage.getItem(activeScenarioKeyName(USER_ID))).not.toBe('created-1');
    expect(activeScenarioPuts()).not.toContain('created-1');
    expect(scenarioPostCalls()).toHaveLength(1);
    expect(alertSpy).not.toHaveBeenCalled();
  });

  test('unmount while POST is delayed: response applies nothing and does not alert', async () => {
    const post = deferredPost();
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    const { result, unmount } = await setupA(post);
    let createPromise!: Promise<unknown>;
    act(() => { createPromise = result.current.handleCreateScenario('새 시나리오', initialParams); });
    await waitFor(() => expect(scenarioPostCalls()).toHaveLength(1));
    unmount();
    await act(async () => { post.settle.resolve(createdResponse()); await createPromise; });
    expect(await createPromise).toBeNull();
    expect(activeScenarioPuts()).not.toContain('created-1');
    expect(alertSpy).not.toHaveBeenCalled();
    expect(scenarioPostCalls()).toHaveLength(1);
  });

  test('pending transition while POST is delayed: response is not applied to the pending account', async () => {
    const post = deferredPost();
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    const { result, rerender } = await setupA(post, { data: [], securityKeyResetPending: true, e2eeEnabled: true });
    let createPromise!: Promise<unknown>;
    act(() => { createPromise = result.current.handleCreateScenario('새 시나리오', initialParams); });
    await waitFor(() => expect(scenarioPostCalls()).toHaveLength(1));
    switchTo(rerender, USER_B);
    await waitFor(() => expect(result.current.readOnly).toBe(true));
    // pending 로드 자체가 이전 계정(A)의 기존 s1을 비운다 — 지연 POST 응답과 무관하게
    // pending 계정에서 A 데이터가 노출되지 않아야 한다. B 서버 목록은 data: [] 이다.
    await waitFor(() => expect(result.current.scenarios).toEqual([]));
    await act(async () => { post.settle.resolve(createdResponse()); await createPromise; });
    expect(await createPromise).toBeNull();
    // 지연 응답 created-1은 상태·선택·저장 어디에도 반영되지 않고, readOnly 차단은 유지된다.
    expect(result.current.readOnly).toBe(true);
    expect(result.current.scenarios).toEqual([]);
    expect(result.current.scenarios.map(s => s.id)).not.toContain('created-1');
    expect(result.current.activeScenarioId).not.toBe('created-1');
    expect(localStorage.getItem(activeScenarioKeyName(USER_B))).not.toBe('created-1');
    expect(activeScenarioPuts()).not.toContain('created-1');
    expect(scenarioPostCalls()).toHaveLength(1);
    expect(alertSpy).not.toHaveBeenCalled();
  });

  test('account switch during encrypt await: POST is not sent at all', async () => {
    const post = deferredPost();
    const { result, rerender } = await setupA(post, { data: [{ id: 'sb1', name: 'B원본', isDefault: true, data: initialParams }], securityKeyResetPending: false });
    let resolveEncrypt!: (v: unknown) => void;
    encryptData.mockImplementationOnce(() => new Promise((resolve) => { resolveEncrypt = resolve; }));
    let createPromise!: Promise<unknown>;
    act(() => { createPromise = result.current.handleCreateScenario('새 시나리오', initialParams); });
    await waitFor(() => expect(resolveEncrypt).toBeDefined());
    switchTo(rerender, USER_B);
    await waitFor(() => expect(result.current.activeScenarioId).toBe('sb1'));
    await act(async () => { resolveEncrypt(encrypted); await createPromise; });
    expect(await createPromise).toBeNull();
    expect(scenarioPostCalls()).toHaveLength(0);
  });

  test('normal nonpending creation still succeeds and records the active scenario', async () => {
    signedIn();
    localStorage.setItem(keyNameFor(USER_ID), 'ABCDEF');
    encryptData.mockResolvedValue(encrypted);
    decryptData.mockResolvedValue(initialParams);
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/scenarios' && init?.method === 'POST') return createdResponse();
      if (url === '/api/scenarios') return { ok: true, json: async () => ({ data: [{ id: 's1', name: '원본', isDefault: true, data: encrypted }], e2eeEnabled: true, securityKeyResetPending: false }) } as unknown as Response;
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    let created: unknown;
    await act(async () => { created = await result.current.handleCreateScenario('새 시나리오', initialParams); });
    expect((created as { id: string } | null)?.id).toBe('created-1');
    expect(result.current.scenarios.map(s => s.id)).toContain('created-1');
    expect(result.current.activeScenarioId).toBe('created-1');
    expect(localStorage.getItem(activeScenarioKeyName(USER_ID))).toBe('created-1');
    expect(activeScenarioPuts()).toContain('created-1');
  });

  const delayedInitial = async (mode: 'resolve' | 'reject') => {
    signedIn();
    localStorage.setItem(keyNameFor(USER_ID), 'ABCDEF');
    localStorage.setItem(keyNameFor(USER_B), 'GHIJKL');
    encryptData.mockResolvedValue(encrypted);
    decryptData.mockResolvedValue(initialParams);
    let settleExternal!: { resolve: (v: Response) => void; reject: (e?: unknown) => void };
    const external = new Promise<Response>((resolve, reject) => { settleExternal = { resolve, reject }; });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === 'https://open.er-api.com/v6/latest/USD') return external;
      if (String(url).startsWith('/api/stock-price')) return { ok: true, json: async () => ({ price: 100, currency: 'USD' }) } as unknown as Response;
      if (String(url).startsWith('/api/stock-info')) return { ok: true, json: async () => ({}) } as unknown as Response;
      if (url === '/api/scenarios' && !init?.method) {
        const id = (init?.headers as Record<string, string> | undefined)?.['X-Expected-User-Id'];
        if (id === USER_B) return { ok: true, json: async () => ({ data: [{ id: 'sb1', name: 'B원본', isDefault: true, data: initialParams }], securityKeyResetPending: false }) } as unknown as Response;
        return { ok: true, json: async () => ({ data: [], securityKeyResetPending: false }) } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));
    const hook = renderHook(() => useScenarios());
    await waitFor(() => expect(settleExternal).toBeDefined());
    switchTo(hook.rerender, USER_B);
    await waitFor(() => expect(hook.result.current.activeScenarioId).toBe('sb1'));
    await act(async () => {
      if (mode === 'resolve') settleExternal.resolve({ ok: true, json: async () => ({ rates: { KRW: 1300 } }) } as unknown as Response);
      else settleExternal.reject(new Error('exchange down'));
      await new Promise((r) => setTimeout(r, 0));
    });
    return hook;
  };

  test('delayed initial fetchLatestParamsInfo success after A to B does not create A default', async () => {
    const hook = await delayedInitial('resolve');
    // fetchLatest completion is async; give the stock fetches + create a chance to (wrongly) run.
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(scenarioPostCalls()).toHaveLength(0);
    expect(hook.result.current.scenarios.map(s => s.id)).toEqual(['sb1']);
    expect(hook.result.current.activeScenarioId).toBe('sb1');
  });

  test('delayed initial fetchLatestParamsInfo failure fallback after A to B does not create A default', async () => {
    const hook = await delayedInitial('reject');
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(scenarioPostCalls()).toHaveLength(0);
    expect(hook.result.current.scenarios.map(s => s.id)).toEqual(['sb1']);
    expect(hook.result.current.activeScenarioId).toBe('sb1');
  });

  test('delayed fetchLatestParamsInfo resolving after isLoaded still creates the default scenario', async () => {
    signedIn();
    // localKey를 미리 심어 setLocalKey가 no-op이 되게 한다. 그러면 isLoaded 전파만으로
    // 로딩 이펙트의 cleanup이 도는 순수한 경우가 된다.
    localStorage.setItem(KEY_NAME, 'ABCDEF');
    encryptData.mockResolvedValue(encrypted);
    decryptData.mockResolvedValue(initialParams);
    let resolveExchange!: (value: Response) => void;
    const exchange = new Promise<Response>((resolve) => { resolveExchange = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === 'https://open.er-api.com/v6/latest/USD') return exchange;
      if (String(url).startsWith('/api/stock-price')) return { ok: true, json: async () => ({ price: 100, currency: 'USD' }) } as unknown as Response;
      if (String(url).startsWith('/api/stock-info')) return { ok: true, json: async () => ({}) } as unknown as Response;
      if (url === '/api/scenarios' && init?.method === 'POST') {
        return { ok: true, json: async () => ({ data: { id: 'created-1', name: '기본 시나리오', isDefault: true, data: initialParams } }) } as unknown as Response;
      }
      if (url === '/api/scenarios') return { ok: true, json: async () => ({ data: [], securityKeyResetPending: false }) } as unknown as Response;
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));
    const { result } = renderHook(() => useScenarios());
    // 환율 응답이 보류 중인 동안 빈 목록 처리가 setLoadedRequestKey를 커밋한다.
    await waitFor(() => expect(resolveExchange).toBeDefined());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(scenarioPostCalls()).toHaveLength(0);
    await act(async () => {
      resolveExchange({ ok: true, json: async () => ({ rates: { KRW: 1300 } }) } as unknown as Response);
    });
    await waitFor(() => expect(scenarioPostCalls()).toHaveLength(1));
    const postBody = JSON.parse(String(scenarioPostCalls()[0][1]?.body)) as { name: string; data: unknown; isDefault: boolean };
    expect(postBody).toEqual({ name: '기본 시나리오', data: encrypted, isDefault: true });
    await waitFor(() => expect(result.current.scenarios.map(s => s.id)).toContain('created-1'));
    expect(result.current.activeScenarioId).toBe('created-1');
  });
});

describe('useScenarios — X-Expected-User-Id 헤더', () => {
  // 위 describe와 별도 스코프라 같은 helper를 로컬에 둔다.
  const getScenarioCalls = () => fetchCalls().filter(([url, init]) => url === '/api/scenarios' && !init?.method);
  const headerOf = (init: RequestInit | undefined) =>
    (init?.headers as Record<string, string> | undefined)?.['X-Expected-User-Id'];

  test('handleRetryLoad로 다시 불러와도 헤더를 보낸다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'KEY123');
    let failing = true;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/scenarios' && failing) {
        return { ok: false, status: 500, json: async () => ({}) } as unknown as Response;
      }
      if (url === '/api/scenarios') {
        return { ok: true, json: async () => ({ data: [{ id: 's1', name: 'x', isDefault: true, data: initialParams }], securityKeyResetPending: false }) } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));
    const { result } = renderHook(() => useScenarios());
    // 내부 재시도가 4회 모두 실패할 때까지 기다린다.
    await waitFor(() => expect(result.current.loadError).not.toBeNull(), { timeout: 15000 });
    failing = false;
    act(() => { result.current.handleRetryLoad(); });
    await waitFor(() => expect(result.current.isLoaded).toBe(true), { timeout: 8000 });
    expect(getScenarioCalls().length).toBeGreaterThan(4);
    for (const [, init] of getScenarioCalls()) expect(headerOf(init)).toBe(USER_ID);
  }, 30000);
});

describe('기본 시나리오 생성 충돌 (409 DEFAULT_SCENARIO_EXISTS)', () => {
  const getCalls = () => fetchCalls().filter(([url, init]) => url === '/api/scenarios' && !init?.method);

  test('초기 로드: 기본 생성 충돌 시 자동 reload 없이 오류만 표시하고 payload를 보존한다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'ABCDEF');
    encryptData.mockResolvedValue(encrypted);
    decryptData.mockResolvedValue(initialParams);
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    let gets = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === 'https://open.er-api.com/v6/latest/USD') return { ok: true, json: async () => ({ rates: { KRW: 1300 } }) } as unknown as Response;
      if (String(url).startsWith('/api/stock-')) return { ok: true, json: async () => ({}) } as unknown as Response;
      if (url === '/api/scenarios' && init?.method === 'POST') {
        return { ok: false, status: 409, json: async () => ({ error: '기본 시나리오가 이미 있습니다.', code: 'DEFAULT_SCENARIO_EXISTS' }) } as unknown as Response;
      }
      if (url === '/api/scenarios') {
        gets += 1;
        return { ok: true, json: async () => gets === 1
          ? { data: [], securityKeyResetPending: false }
          : { data: [{ id: 'existing-default', name: '기존 기본', isDefault: true, data: encrypted }], e2eeEnabled: true, securityKeyResetPending: false } } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));
    const { result } = renderHook(() => useScenarios());
    // 충돌은 POST 1회 + 초기 GET 1회로 끝나야 한다. 자동 reload가 있으면
    // 두 번째 GET이 돌아와 existing-default가 로드된다.
    await waitFor(() => expect(scenarioPostCalls()).toHaveLength(1), { timeout: 15000 });
    await waitFor(() => expect(result.current.saveStatus).toBe('error'));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 100)); });
    expect(getCalls()).toHaveLength(1);
    expect(scenarioPostCalls()).toHaveLength(1);
    // 서버로 보낸 payload(암호화된 시도 데이터)는 사라지지 않고 POST 1건에 남아 있다.
    const postBody = JSON.parse(String(scenarioPostCalls()[0][1]?.body)) as { name: string; data: unknown; isDefault: boolean };
    expect(postBody).toEqual({ name: '기본 시나리오', data: encrypted, isDefault: true });
    expect(encryptData).toHaveBeenCalledTimes(1);
    expect(result.current.saveStatus).toBe('error');
    expect(result.current.scenarios).toEqual([]);
    expect(result.current.activeScenarioId).toBeNull();
    expect(alertSpy).toHaveBeenCalledWith(expect.stringContaining('기본 시나리오가 이미 있습니다'));
    expect(alertSpy).toHaveBeenCalledWith(expect.stringContaining('이 탭의 메모리에만 임시 보관했습니다'));
    expect(alertSpy).toHaveBeenCalledWith(expect.stringContaining('새로고침하거나 계정을 바꾸면 사라질 수 있습니다'));
    expect(alertSpy).toHaveBeenCalledWith(expect.stringContaining('다시 불러오기 전에 초안을 폐기할지 확인합니다'));
    // 사용자 명시 행동(handleRetryLoad) 전에는 GET이 다시 나가지 않는다.
    expect(getCalls()).toHaveLength(1);
    const confirmedDraft = result.current.conflictDraft;
    expect(confirmedDraft).not.toBeNull();
    const getsBeforeConfirmation = getCalls().length;
    act(() => { result.current.handleRetryLoadWithConfirmation(true, confirmedDraft!); });
    await waitFor(() => expect(result.current.scenarios.map(s => s.id)).toContain('existing-default'), { timeout: 15000 });
    expect(scenarioPostCalls()).toHaveLength(1);
    expect(result.current.activeScenarioId).toBe('existing-default');
    expect(result.current.conflictDraft).toBeNull();
    expect(getCalls().length).toBeGreaterThan(getsBeforeConfirmation);
    expect(result.current.scenarios.map(s => s.id)).not.toContain('local-default');
  }, 20000);

  test('기존 시나리오가 있는 상태에서 기본 생성 충돌 시 기존 상태를 덮어쓰지 않는다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'ABCDEF');
    encryptData.mockResolvedValue(encrypted);
    decryptData.mockResolvedValue(initialParams);
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/scenarios' && init?.method === 'POST') {
        return { ok: false, status: 409, json: async () => ({ error: '기본 시나리오가 이미 있습니다.', code: 'DEFAULT_SCENARIO_EXISTS' }) } as unknown as Response;
      }
      if (url === '/api/scenarios') {
        return { ok: true, json: async () => ({ data: [{ id: 's1', name: '원본', isDefault: true, data: encrypted }], e2eeEnabled: true, securityKeyResetPending: false }) } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    const getsBefore = getCalls().length;
    const scenariosBefore = structuredClone(result.current.scenarios);
    let created: unknown;
    await act(async () => { created = await result.current.handleCreateScenario('기본 시나리오', initialParams, true); });
    expect(created).toBeNull();
    // 기존 행 데이터 불변, 서버 재쓰기 없음(POST 1회), 사용자 액션 전 GET 재호출 없음.
    expect(result.current.scenarios).toEqual(scenariosBefore);
    expect(result.current.scenarios.map(s => s.id)).toEqual(['s1']);
    expect(result.current.activeScenarioId).toBe('s1');
    expect(result.current.saveStatus).toBe('error');
    expect(scenarioPostCalls()).toHaveLength(1);
    const postBody = JSON.parse(String(scenarioPostCalls()[0][1]?.body)) as { data: unknown; isDefault: boolean };
    expect(postBody).toEqual({ name: '기본 시나리오', data: encrypted, isDefault: true });
    expect(getCalls().length).toBe(getsBefore);
    expect(alertSpy).toHaveBeenCalledWith(expect.stringContaining('기본 시나리오가 이미 있습니다'));
    expect(alertSpy).toHaveBeenCalledWith(expect.stringContaining('이 탭의 메모리에만 임시 보관했습니다'));
    expect(alertSpy).toHaveBeenCalledWith(expect.stringContaining('새로고침하거나 계정을 바꾸면 사라질 수 있습니다'));
    expect(alertSpy).toHaveBeenCalledWith(expect.stringContaining('다시 불러오기 전에 초안을 폐기할지 확인합니다'));
    // 충돌이 미저장 경고를 끄지 않는다: 로컬 입력 변경 후 이탈 시 beforeunload가 막는다.
    act(() => {
      result.current.handleUpdateActiveParams((prev) => ({
        ...prev,
        userProfile: { ...prev.userProfile, currentAge: 55 },
      }));
    });
    expect(result.current.scenarios[0].data.userProfile.currentAge).toBe(55);
    const unload = new Event('beforeunload', { cancelable: true });
    act(() => { window.dispatchEvent(unload); });
    expect(unload.defaultPrevented).toBe(true);
  }, 15000);
});

describe('409 conflictDraft (탭 메모리 전용 별도 초안)', () => {
  const getCalls = () => fetchCalls().filter(([url, init]) => url === '/api/scenarios' && !init?.method);
  const distinctiveParams = (): SimulationParams => {
    const p = structuredClone(initialParams);
    p.userProfile.currentAge = 44;
    p.baseExchangeRate = 9876.5;
    p.assets[0].quantity = 777;
    return p;
  };
  // GET empty → initial default creation → POST 409 DEFAULT_SCENARIO_EXISTS.
  // 두 번째 GET부터는 기존 기본 시나리오가 있다고 답한다.
  function stubConflictFetch() {
    let gets = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === 'https://open.er-api.com/v6/latest/USD') return { ok: true, json: async () => ({ rates: { KRW: 1300 } }) } as unknown as Response;
      if (String(url).startsWith('/api/stock-')) return { ok: true, json: async () => ({}) } as unknown as Response;
      if (url === '/api/scenarios' && init?.method === 'POST') {
        return { ok: false, status: 409, json: async () => ({ error: '기본 시나리오가 이미 있습니다.', code: 'DEFAULT_SCENARIO_EXISTS' }) } as unknown as Response;
      }
      if (url === '/api/scenarios') {
        gets += 1;
        return { ok: true, json: async () => gets === 1
          ? { data: [], securityKeyResetPending: false }
          : { data: [{ id: 'existing-default', name: '기존 기본', isDefault: true, data: encrypted }], e2eeEnabled: true, securityKeyResetPending: false } } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));
  }
  async function renderConflict() {
    signedIn();
    localStorage.setItem(KEY_NAME, 'ABCDEF');
    localStorage.setItem('nextlife_e2ee_key_user-2', 'GHIJKL');
    loadParams.mockReturnValue(distinctiveParams());
    encryptData.mockResolvedValue(encrypted);
    decryptData.mockResolvedValue(initialParams);
    vi.spyOn(window, 'alert').mockImplementation(() => {});
    stubConflictFetch();
    const hook = renderHook(() => useScenarios());
    await waitFor(() => expect(scenarioPostCalls()).toHaveLength(1), { timeout: 15000 });
    await waitFor(() => expect(hook.result.current.saveStatus).toBe('error'));
    return hook;
  }

  test('초기 GET empty→충돌 시 암호화 직전 입력의 깊은 복사만 별도 conflictDraft에 담는다', async () => {
    const { result } = await renderConflict();
    const encryptedInput = encryptData.mock.calls[0][0] as SimulationParams;
    expect(result.current.conflictDraft).not.toBeNull();
    expect(result.current.conflictDraft?.userId).toBe(USER_ID);
    expect(result.current.conflictDraft?.params).toEqual(encryptedInput);
    // 초안은 암호화에 보낸 스냅샷 자체이며, 호출자 원본과는 독립된 깊은 복사다.
    // (원본 변경 방지는 지연 암호화 회귀 테스트가 검증한다.)
    expect(result.current.conflictDraft?.params).toBe(encryptedInput);
    expect(result.current.conflictDraft?.params.assets).toBe(encryptedInput.assets);
    expect(result.current.conflictDraft?.params.assets[0]).toBe(encryptedInput.assets[0]);
    expect(result.current.conflictDraft?.params.userProfile.currentAge).toBe(44);
    expect(result.current.conflictDraft?.params.assets[0].quantity).toBe(777);
    // 시나리오/활성 상태에는 들어가지 않는다.
    expect(result.current.scenarios).toEqual([]);
    expect(result.current.activeScenarioId).toBeNull();
    expect(result.current.activeParams).toBe(initialParams);
    // 서버 자동 재호출 없음.
    expect(getCalls()).toHaveLength(1);
    expect(scenarioPostCalls()).toHaveLength(1);
  }, 20000);

  test('활성 시나리오가 없어도 conflictDraft가 있으면 beforeunload가 경고한다', async () => {
    const { result } = await renderConflict();
    expect(result.current.activeScenarioId).toBeNull();
    const unload = new Event('beforeunload', { cancelable: true });
    act(() => { window.dispatchEvent(unload); });
    expect(unload.defaultPrevented).toBe(true);
  }, 20000);

  test('handleRetryLoad는 확인 없이 차단하고, handleRetryLoadWithConfirmation(true)만 폐기 후 다시 로드한다', async () => {
    const { result } = await renderConflict();
    const capturedDraft = result.current.conflictDraft;
    expect(capturedDraft).not.toBeNull();
    const getsBefore = getCalls().length;
    // 확인 없음(취소 상당) → GET·폐기 모두 없음.
    act(() => { result.current.handleRetryLoad(); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(getCalls()).toHaveLength(getsBefore);
    expect(result.current.conflictDraft).not.toBeNull();
    // 명시 확인 → 초안 폐기 후 GET 재호출, 기존 시나리오 로드.
    act(() => { result.current.handleRetryLoadWithConfirmation(true, capturedDraft!); });
    await waitFor(() => expect(result.current.scenarios.map(s => s.id)).toContain('existing-default'), { timeout: 15000 });
    expect(result.current.conflictDraft).toBeNull();
    expect(getCalls().length).toBeGreaterThan(getsBefore);
    expect(scenarioPostCalls()).toHaveLength(1);
  }, 20000);

  test('handleRetryLoadWithConfirmation(false)는 차단하고 (true)는 폐기 후 로드한다', async () => {
    const { result } = await renderConflict();
    const capturedDraft = result.current.conflictDraft;
    expect(capturedDraft).not.toBeNull();
    const getsBefore = getCalls().length;
    act(() => { result.current.handleRetryLoadWithConfirmation(false); });
    // 명시적 boolean true가 아니면 truthy 값도 확인으로 취급하지 않는다.
    act(() => { result.current.handleRetryLoadWithConfirmation(1 as unknown as boolean); });
    act(() => { result.current.handleRetryLoadWithConfirmation('true' as unknown as boolean); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(getCalls()).toHaveLength(getsBefore);
    expect(result.current.conflictDraft).not.toBeNull();
    act(() => { result.current.handleRetryLoadWithConfirmation(true, capturedDraft!); });
    await waitFor(() => expect(result.current.scenarios.map(s => s.id)).toContain('existing-default'), { timeout: 15000 });
    expect(result.current.conflictDraft).toBeNull();
  }, 20000);

  test('두 번째 충돌은 기존 초안을 덮어쓰지 않는다', async () => {
    const { result } = await renderConflict();
    const first = result.current.conflictDraft?.params;
    expect(first).toBeDefined();
    const second = distinctiveParams();
    second.userProfile.currentAge = 33;
    await act(async () => { await result.current.handleCreateScenario('기본 시나리오', second, true); });
    expect(scenarioPostCalls()).toHaveLength(2);
    expect(result.current.conflictDraft?.params).toBe(first);
    expect(result.current.conflictDraft?.params.userProfile.currentAge).toBe(44);
  }, 20000);

  test('계정 전환(A→B→A)과 unmount에서 초안은 타 계정에 보이지 않는다', async () => {
    const { result, rerender, unmount } = await renderConflict();
    expect(result.current.conflictDraft).not.toBeNull();
    sessionState.data = { user: { id: 'user-2' } };
    rerender();
    expect(result.current.conflictDraft).toBeNull();
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(result.current.conflictDraft).toBeNull();
    signedIn();
    rerender();
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(result.current.conflictDraft).toBeNull();
    unmount();
    // unmount 후에도 저장소로 새지 않는다.
    expect(localStorage.getItem('nextlife_conflict_draft')).toBeNull();
  }, 20000);

  test('보관한 오래된 retry/discard 콜백은 계정 변경 후 무효하다', async () => {
    const { result, rerender } = await renderConflict();
    const staleDraft = result.current.conflictDraft;
    expect(staleDraft).not.toBeNull();
    const staleRetry = result.current.handleRetryLoad;
    const staleRetryConfirmed = result.current.handleRetryLoadWithConfirmation;
    const staleDiscard = result.current.handleDiscardConflictDraft;
    sessionState.data = { user: { id: 'user-2' } };
    rerender();
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    const getsBefore = getCalls().length;
    act(() => { staleDiscard(); });
    act(() => { staleRetry(); });
    act(() => { staleRetryConfirmed(true, staleDraft!); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(getCalls()).toHaveLength(getsBefore);
    expect(scenarioPostCalls()).toHaveLength(1);
  }, 20000);

  test('같은 사용자·세션 에폭에서 readOnly가 여러 번 바뀌어도 지연 409 초안은 보이고 beforeunload가 경고하며 확인 없이 버려지지 않는다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'ABCDEF');
    encryptData.mockResolvedValue(encrypted);
    decryptData.mockResolvedValue(initialParams);
    vi.spyOn(window, 'alert').mockImplementation(() => {});
    let pendingPhase = false;
    let resolvePost!: (value: Response) => void;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/scenarios' && init?.method === 'POST') {
        return new Promise<Response>(resolve => { resolvePost = resolve; });
      }
      if (url === '/api/scenarios') {
        return { ok: true, json: async () => ({ data: [{ id: 'existing-default', name: '기존 기본', isDefault: true, data: encrypted }], e2eeEnabled: true, securityKeyResetPending: pendingPhase }) } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    await waitFor(() => expect(result.current.readOnly).toBe(false));
    let pending: Promise<unknown> = Promise.resolve();
    act(() => { pending = result.current.handleCreateScenario('기본 시나리오', distinctiveParams(), true); });
    await waitFor(() => expect(resolvePost).toBeDefined());
    // POST가 지연되는 동안 같은 계정·세션 에폭에서 readOnly를 두 번 전이한다.
    pendingPhase = true;
    act(() => { result.current.handleRetryLoad(); });
    await waitFor(() => expect(result.current.readOnly).toBe(true));
    pendingPhase = false;
    act(() => { result.current.handleRetryLoad(); });
    await waitFor(() => expect(result.current.readOnly).toBe(false));
    await act(async () => {
      resolvePost({ ok: false, status: 409, json: async () => ({ error: '기본 시나리오가 이미 있습니다.', code: 'DEFAULT_SCENARIO_EXISTS' }) } as unknown as Response);
      await pending;
    });
    expect(result.current.conflictDraft).not.toBeNull();
    expect(result.current.conflictDraft?.userId).toBe(USER_ID);
    expect(result.current.conflictDraft?.params.userProfile.currentAge).toBe(44);
    expect(result.current.conflictDraft?.params.assets[0].quantity).toBe(777);
    const capturedDraft = result.current.conflictDraft;
    expect(capturedDraft).not.toBeNull();
    const unload = new Event('beforeunload', { cancelable: true });
    act(() => { window.dispatchEvent(unload); });
    expect(unload.defaultPrevented).toBe(true);
    // 확인 없이 버려지지 않는다.
    const getsBefore = getCalls().length;
    act(() => { result.current.handleRetryLoad(); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(getCalls()).toHaveLength(getsBefore);
    expect(result.current.conflictDraft).not.toBeNull();
    // 세대 변동 뒤에도 최신 핸들러의 명시 확인은 폐기 후 로드한다.
    act(() => { result.current.handleRetryLoadWithConfirmation(true, capturedDraft!); });
    await waitFor(() => expect(result.current.scenarios.map(s => s.id)).toContain('existing-default'), { timeout: 15000 });
    expect(result.current.conflictDraft).toBeNull();
  }, 20000);

  test('초안 생성 후 같은 계정에서 readOnly를 반복 전이해도 초안·beforeunload·핸들러 게이트가 유지된다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'ABCDEF');
    loadParams.mockReturnValue(distinctiveParams());
    encryptData.mockResolvedValue(encrypted);
    decryptData.mockResolvedValue(initialParams);
    vi.spyOn(window, 'alert').mockImplementation(() => {});
    let gets = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === 'https://open.er-api.com/v6/latest/USD') return { ok: true, json: async () => ({ rates: { KRW: 1300 } }) } as unknown as Response;
      if (String(url).startsWith('/api/stock-')) return { ok: true, json: async () => ({}) } as unknown as Response;
      if (url === '/api/scenarios' && init?.method === 'POST') {
        return { ok: false, status: 409, json: async () => ({ error: '기본 시나리오가 이미 있습니다.', code: 'DEFAULT_SCENARIO_EXISTS' }) } as unknown as Response;
      }
      if (url === '/api/scenarios') {
        gets += 1;
        return { ok: true, json: async () => gets === 1
          ? { data: [], securityKeyResetPending: false }
          : { data: [{ id: 'existing-default', name: '기존 기본', isDefault: true, data: encrypted }], e2eeEnabled: true, securityKeyResetPending: false } } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(scenarioPostCalls()).toHaveLength(1), { timeout: 15000 });
    await waitFor(() => expect(result.current.conflictDraft).not.toBeNull());
    expect(result.current.readOnly).toBe(false);
    expect(result.current.conflictDraft?.params.userProfile.currentAge).toBe(44);
    expect(result.current.conflictDraft?.params.assets[0].quantity).toBe(777);
    // 초안 생성 시점의 핸들러를 보관한다. 이후 readOnly 전이로 세대가 바뀌면 무효여야 한다.
    const staleDraft = result.current.conflictDraft;
    expect(staleDraft).not.toBeNull();
    const staleRetry = result.current.handleRetryLoad;
    const staleRetryConfirmed = result.current.handleRetryLoadWithConfirmation;
    const staleDiscard = result.current.handleDiscardConflictDraft;
    // 초안 생성 이후: 다른 키로 복원해 localKey/loadRequestKey를 바꿀 때마다
    // resetStatus 키 불일치로 readOnly가 켜졌다가 로드 완료로 꺼진다(세대 +2/회).
    // 같은 계정·세션 에폭이므로 초안은 살아 있어야 한다.
    for (const nextKey of ['GHIJKL', 'ABCDEF', 'GHIJKL', 'ABCDEF']) {
      await act(async () => { await result.current.handleRestoreKey(nextKey); });
      await waitFor(() => expect(result.current.isLoaded).toBe(true), { timeout: 15000 });
      await waitFor(() => expect(result.current.readOnly).toBe(false));
      expect(result.current.conflictDraft).not.toBeNull();
      expect(result.current.conflictDraft?.userId).toBe(USER_ID);
      expect(result.current.conflictDraft?.params.userProfile.currentAge).toBe(44);
      expect(result.current.conflictDraft?.params.assets[0].quantity).toBe(777);
      const unload = new Event('beforeunload', { cancelable: true });
      act(() => { window.dispatchEvent(unload); });
      expect(unload.defaultPrevented).toBe(true);
    }
    // 보관한 이전 세대 핸들러는 GET 증가·초안 폐기 없이 무효다.
    const getsBefore = getCalls().length;
    act(() => { staleDiscard(); });
    act(() => { staleRetry(); });
    act(() => { staleRetryConfirmed(true, staleDraft!); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(getCalls()).toHaveLength(getsBefore);
    expect(result.current.conflictDraft).not.toBeNull();
    // 현재 핸들러의 확인 없는 retry도 차단한다.
    act(() => { result.current.handleRetryLoad(); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(getCalls()).toHaveLength(getsBefore);
    expect(result.current.conflictDraft).not.toBeNull();
    // 명시 확인 retry는 GET 호출 수가 증가하고 초안이 폐기된다.
    const capturedDraft = result.current.conflictDraft;
    expect(capturedDraft).not.toBeNull();
    act(() => { result.current.handleRetryLoadWithConfirmation(true, capturedDraft!); });
    await waitFor(() => expect(result.current.scenarios.map(s => s.id)).toContain('existing-default'), { timeout: 15000 });
    expect(result.current.conflictDraft).toBeNull();
    expect(getCalls().length).toBeGreaterThan(getsBefore);
    expect(scenarioPostCalls()).toHaveLength(1);
  }, 30000);

  test('오래된 확인 콜백과 신원 없이 호출하면 새 초안을 폐기·GET하지 않고, 새 초안 신원만 폐기한다', async () => {
    const { result } = await renderConflict();
    const firstDraft = result.current.conflictDraft;
    const staleConfirmed = result.current.handleRetryLoadWithConfirmation;
    expect(firstDraft).not.toBeNull();
    // 첫 초안을 현재 핸들러+정확한 신원으로 폐기하고 다시 로드한다.
    act(() => { result.current.handleRetryLoadWithConfirmation(true, firstDraft!); });
    await waitFor(() => expect(result.current.scenarios.map(s => s.id)).toContain('existing-default'), { timeout: 15000 });
    expect(result.current.conflictDraft).toBeNull();
    // 새 충돌로 새 초안이 생긴다.
    const secondParams = distinctiveParams();
    secondParams.userProfile.currentAge = 33;
    await act(async () => { await result.current.handleCreateScenario('기본 시나리오', secondParams, true); });
    const secondDraft = result.current.conflictDraft;
    expect(secondDraft).not.toBeNull();
    expect(secondDraft?.params.userProfile.currentAge).toBe(33);
    const getsBefore = getCalls().length;
    // 오래된 콜백+오래된 신원, 현재 핸들러+오래된 신원, 신원 없는 확인: 전부 아무 작업도 하지 않는다.
    act(() => { staleConfirmed(true, firstDraft!); });
    act(() => { result.current.handleRetryLoadWithConfirmation(true, firstDraft!); });
    act(() => { result.current.handleRetryLoadWithConfirmation(true); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(getCalls()).toHaveLength(getsBefore);
    expect(result.current.conflictDraft?.params).toBe(secondDraft?.params);
    // 새 초안의 정확한 신원만 폐기 후 GET한다.
    act(() => { result.current.handleRetryLoadWithConfirmation(true, secondDraft!); });
    await waitFor(() => expect(result.current.conflictDraft).toBeNull(), { timeout: 15000 });
    expect(getCalls().length).toBeGreaterThan(getsBefore);
  }, 30000);

  test('직렬화 불가능한 입력은 conflictDraft에 넣지 않는다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'ABCDEF');
    encryptData.mockResolvedValue(encrypted);
    decryptData.mockResolvedValue(initialParams);
    vi.spyOn(window, 'alert').mockImplementation(() => {});
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': {
      data: [{ id: 's1', name: '원본', isDefault: true, data: encrypted }],
    } }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    const circular: SimulationParams = structuredClone(initialParams);
    (circular as unknown as Record<string, unknown>).self = circular;
    await act(async () => { await result.current.handleCreateScenario('기본 시나리오', circular, true); });
    expect(scenarioPostCalls()).toHaveLength(1);
    expect(result.current.conflictDraft).toBeNull();
  }, 15000);

  test('다른 409와 정상 생성은 conflictDraft를 만들지 않는다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'ABCDEF');
    encryptData.mockResolvedValue(encrypted);
    decryptData.mockResolvedValue(initialParams);
    vi.spyOn(window, 'alert').mockImplementation(() => {});
    let posts = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/scenarios' && init?.method === 'POST') {
        posts += 1;
        if (posts === 1) return { ok: false, status: 409, json: async () => ({ error: '다른 충돌', code: 'OTHER_CONFLICT' }) } as unknown as Response;
        const body = JSON.parse(String(init.body));
        return { ok: true, json: async () => ({ data: { id: 'created-1', name: body.name, isDefault: body.isDefault, data: encrypted, createdAt: 'x', updatedAt: 'x' } }) } as unknown as Response;
      }
      if (url === '/api/scenarios') return { ok: true, json: async () => ({ data: [{ id: 's1', name: '원본', isDefault: true, data: encrypted }], e2eeEnabled: true, securityKeyResetPending: false }) } as unknown as Response;
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    await act(async () => { await result.current.handleCreateScenario('기본 시나리오', initialParams, true); });
    expect(result.current.conflictDraft).toBeNull();
    const created = await act(async () => result.current.handleCreateScenario('새 시나리오', initialParams));
    expect(created?.id).toBe('created-1');
    expect(result.current.conflictDraft).toBeNull();
  }, 15000);

  test('지연된 409는 계정 변경 뒤 초안을 만들지 않는다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'ABCDEF');
    localStorage.setItem('nextlife_e2ee_key_user-2', 'GHIJKL');
    encryptData.mockResolvedValue(encrypted);
    decryptData.mockResolvedValue(initialParams);
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    let resolvePost!: (value: Response) => void;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/scenarios' && init?.method === 'POST') {
        return new Promise<Response>(resolve => { resolvePost = resolve; });
      }
      if (url === '/api/scenarios') return { ok: true, json: async () => ({ data: [{ id: 'existing-default', name: '기존 기본', isDefault: true, data: encrypted }], e2eeEnabled: true, securityKeyResetPending: false }) } as unknown as Response;
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));
    const { result, rerender } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    let pending: Promise<unknown> = Promise.resolve();
    act(() => { pending = result.current.handleCreateScenario('기본 시나리오', distinctiveParams(), true); });
    await waitFor(() => expect(resolvePost).toBeDefined());
    sessionState.data = { user: { id: 'user-2' } };
    rerender();
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    await act(async () => {
      resolvePost({ ok: false, status: 409, json: async () => ({ error: '기본 시나리오가 이미 있습니다.', code: 'DEFAULT_SCENARIO_EXISTS' }) } as unknown as Response);
      await pending;
    });
    expect(result.current.conflictDraft).toBeNull();
    expect(alertSpy).not.toHaveBeenCalledWith(expect.stringContaining('기본 시나리오가 이미 있습니다'));
  }, 15000);

  test('암호화 대기 중 원본을 변경해도 전송 입력과 409 초안은 같은 스냅샷이다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'ABCDEF');
    decryptData.mockResolvedValue(initialParams);
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    let resolveEncrypt!: (value: unknown) => void;
    encryptData.mockImplementationOnce(() => new Promise(resolve => { resolveEncrypt = resolve as (value: unknown) => void; }));
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/scenarios' && init?.method === 'POST') {
        return { ok: false, status: 409, json: async () => ({ error: '기본 시나리오가 이미 있습니다.', code: 'DEFAULT_SCENARIO_EXISTS' }) } as unknown as Response;
      }
      if (url === '/api/scenarios') return { ok: true, json: async () => ({ data: [{ id: 's1', name: '원본', isDefault: true, data: encrypted }], e2eeEnabled: true, securityKeyResetPending: false }) } as unknown as Response;
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    const input = distinctiveParams();
    let pending: Promise<unknown> = Promise.resolve();
    act(() => { pending = result.current.handleCreateScenario('기본 시나리오', input, true); });
    await waitFor(() => expect(encryptData).toHaveBeenCalledTimes(1));
    // 암호화 직렬화 대기 중 호출자 원본을 바꾼다.
    input.userProfile.currentAge = 99;
    input.assets[0].quantity = 1;
    await act(async () => {
      resolveEncrypt(encrypted);
      await pending;
    });
    const encryptedInput = encryptData.mock.calls[0][0] as SimulationParams;
    expect(encryptedInput.userProfile.currentAge).toBe(44);
    expect(encryptedInput.assets[0].quantity).toBe(777);
    expect(result.current.conflictDraft).not.toBeNull();
    expect(result.current.conflictDraft?.params.userProfile.currentAge).toBe(44);
    expect(result.current.conflictDraft?.params.assets[0].quantity).toBe(777);
    expect(result.current.conflictDraft?.params).toBe(encryptedInput);
    expect(result.current.conflictDraft?.params).not.toBe(input);
    expect(result.current.saveStatus).toBe('error');
    expect(scenarioPostCalls()).toHaveLength(1);
    expect(alertSpy).toHaveBeenCalledWith(expect.stringContaining('이 탭의 메모리에만 임시 보관했습니다'));
  }, 15000);

  test('성공 후 복호화 실패 fallback은 암호화에 보낸 스냅샷과 일치한다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'ABCDEF');
    decryptData.mockResolvedValueOnce(initialParams).mockRejectedValueOnce(new Error('decrypt failed'));
    vi.spyOn(window, 'alert').mockImplementation(() => {});
    let resolveEncrypt!: (value: unknown) => void;
    encryptData.mockImplementationOnce(() => new Promise(resolve => { resolveEncrypt = resolve as (value: unknown) => void; }));
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/scenarios' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { name: string; isDefault: boolean };
        return { ok: true, json: async () => ({ data: { id: 'created-1', name: body.name, isDefault: body.isDefault, data: encrypted, createdAt: 'x', updatedAt: 'x' } }) } as unknown as Response;
      }
      if (url === '/api/scenarios') return { ok: true, json: async () => ({ data: [{ id: 's1', name: '원본', isDefault: true, data: encrypted }], e2eeEnabled: true, securityKeyResetPending: false }) } as unknown as Response;
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    const input = distinctiveParams();
    let pending: Promise<unknown> = Promise.resolve();
    act(() => { pending = result.current.handleCreateScenario('새 시나리오', input); });
    await waitFor(() => expect(encryptData).toHaveBeenCalledTimes(1));
    input.userProfile.currentAge = 99;
    input.assets[0].quantity = 1;
    let created: { data: SimulationParams } | null = null;
    await act(async () => {
      resolveEncrypt(encrypted);
      created = await pending as { data: SimulationParams } | null;
    });
    const createdScenario = created as { data: SimulationParams } | null;
    const encryptedInput = encryptData.mock.calls[0][0] as SimulationParams;
    expect(createdScenario).not.toBeNull();
    expect(createdScenario?.data.userProfile.currentAge).toBe(44);
    expect(createdScenario?.data.assets[0].quantity).toBe(777);
    expect(createdScenario?.data).toBe(encryptedInput);
    expect(createdScenario?.data).not.toBe(input);
    expect(result.current.needsKeyRestore).toBe(true);
  }, 15000);

  test('직렬화 불가능한 입력의 409는 초안을 만들지 않고 기존 안내를 유지한다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'ABCDEF');
    encryptData.mockResolvedValue(encrypted);
    decryptData.mockResolvedValue(initialParams);
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/scenarios' && init?.method === 'POST') {
        return { ok: false, status: 409, json: async () => ({ error: '기본 시나리오가 이미 있습니다.', code: 'DEFAULT_SCENARIO_EXISTS' }) } as unknown as Response;
      }
      if (url === '/api/scenarios') return { ok: true, json: async () => ({ data: [{ id: 's1', name: '원본', isDefault: true, data: encrypted }], e2eeEnabled: true, securityKeyResetPending: false }) } as unknown as Response;
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    const circular: SimulationParams = structuredClone(initialParams);
    (circular as unknown as Record<string, unknown>).self = circular;
    await act(async () => { await result.current.handleCreateScenario('기본 시나리오', circular, true); });
    expect(scenarioPostCalls()).toHaveLength(1);
    expect(encryptData).toHaveBeenCalledWith(circular, 'ABCDEF', USER_ID);
    expect(result.current.conflictDraft).toBeNull();
    expect(result.current.saveStatus).toBe('error');
    expect(alertSpy).toHaveBeenCalledWith(expect.stringContaining('입력은 저장하거나 보관하지 못했습니다'));
  }, 15000);

  test('실제 encryptData의 순환 직렬화 실패는 POST·conflictDraft 전에 거부된다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'ABCDEF');
    decryptData.mockResolvedValue(initialParams);
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    const actualEncryptData = (globalThis as Record<string, unknown>).__nextlifeActualEncryptData as
      ((data: unknown, code: string, userId: string) => Promise<unknown>) | undefined;
    expect(actualEncryptData).toBeTypeOf('function');
    // 다른 테스트와 달리 이 테스트만 실제 encryptData를 그대로 호출한다.
    // 실제 구현은 PBKDF2 키 유도 뒤 JSON.stringify(data)를 하므로 순환 입력은
    // 여기서 TypeError로 거부돼야 하며, 모의 성공이 409 경로까지 갈 수 없다.
    let encryptError: unknown = null;
    encryptData.mockImplementation(async (...args: unknown[]) => {
      try {
        return await actualEncryptData!(args[0], args[1] as string, args[2] as string);
      } catch (err) {
        encryptError = err;
        throw err;
      }
    });
    vi.stubGlobal('fetch', vi.fn(async (url: string, _init?: RequestInit) => {
      if (url === '/api/scenarios') return { ok: true, json: async () => ({ data: [{ id: 's1', name: '원본', isDefault: true, data: encrypted }], e2eeEnabled: true, securityKeyResetPending: false }) } as unknown as Response;
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    const SECRET = 'SECRET-CIRCULAR-VALUE-DO-NOT-LEAK-7f3a';
    const circular: SimulationParams = structuredClone(initialParams);
    (circular as unknown as Record<string, unknown>).secretMarker = SECRET;
    (circular as unknown as Record<string, unknown>).self = circular;
    const created = await act(async () => result.current.handleCreateScenario('기본 시나리오', circular, true));
    expect(created).toBeNull();
    expect(encryptData).toHaveBeenCalledTimes(1);
    expect(encryptData).toHaveBeenCalledWith(circular, 'ABCDEF', USER_ID);
    expect(encryptError).toBeInstanceOf(TypeError);
    expect((encryptError as TypeError).message).toMatch(/circular structure/i);
    expect(scenarioPostCalls()).toHaveLength(0);
    expect(result.current.conflictDraft).toBeNull();
    expect(result.current.saveStatus).toBe('error');
    expect(alertSpy).toHaveBeenCalledTimes(1);
    expect(alertSpy).toHaveBeenCalledWith('시나리오를 만들지 못했습니다. 잠시 후 다시 시도해 주세요.');
    // 오류 안내·콘솔·네트워크 호출 어디에도 입력 비밀값이나 보안키가 새지 않아야 한다.
    const observable = JSON.stringify({
      alerts: alertSpy.mock.calls,
      consoleErrors: consoleError.mock.calls.map((args: unknown[]) => args.map(String)),
      fetches: fetchCalls(),
    });
    expect(observable).not.toContain(SECRET);
    expect(observable).not.toContain('ABCDEF');
    // 순환 속성 이름 'self' 자체는 엔진 TypeError 메시지에 포함될 수 있으나,
    // 그 속성 값(비밀 마커)과 보안키가 드러나면 안 된다(위 두 단언).
  }, 30000);

  test('지연 409 도착 전 재조회로 로드한 시나리오를 미저장 편집한 뒤에는 폐기·재조회가 차단되고 초안·편집이 유지된다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'ABCDEF');
    encryptData.mockResolvedValue(encrypted);
    decryptData.mockResolvedValue(initialParams);
    vi.spyOn(window, 'alert').mockImplementation(() => {});
    let resolvePost!: (value: Response) => void;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/scenarios' && init?.method === 'POST') {
        return new Promise<Response>(resolve => { resolvePost = resolve; });
      }
      if (url === '/api/scenarios') {
        return { ok: true, json: async () => ({ data: [{ id: 'existing-default', name: '기존 기본', isDefault: true, data: encrypted }], e2eeEnabled: true, securityKeyResetPending: false }) } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));
    const { result } = renderHook(() => useScenarios());
    // 재조회(GET)가 기존 시나리오를 먼저 로드한다.
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    await waitFor(() => expect(result.current.scenarios.map(s => s.id)).toContain('existing-default'));
    expect(result.current.activeScenarioId).toBe('existing-default');
    // 초기 POST는 결정적으로 지연시킨다.
    let pending: Promise<unknown> = Promise.resolve();
    act(() => { pending = result.current.handleCreateScenario('기본 시나리오', distinctiveParams(), true); });
    await waitFor(() => expect(resolvePost).toBeDefined());
    expect(scenarioPostCalls()).toHaveLength(1);
    // 409 도착 전 사용자가 로드된 시나리오를 편집한다. 자동저장 디바운스(1.5s)보다
    // 훨씬 먼저 409를 도착시키므로 저장 완료를 가정할 수 없다.
    act(() => { result.current.handleUpdateActiveParams(prev => ({ ...prev, userProfile: { ...prev.userProfile, currentAge: 99 } })); });
    expect(result.current.scenarios.find(s => s.id === 'existing-default')?.data.userProfile.currentAge).toBe(99);
    const getsBefore409 = getCalls().length;
    await act(async () => {
      resolvePost({ ok: false, status: 409, json: async () => ({ error: '기본 시나리오가 이미 있습니다.', code: 'DEFAULT_SCENARIO_EXISTS' }) } as unknown as Response);
      await pending;
    });
    const capturedDraft = result.current.conflictDraft;
    expect(capturedDraft).not.toBeNull();
    expect(capturedDraft?.params.userProfile.currentAge).toBe(44);
    // 오래된 409 초안의 명시 폐기·재조회 시도를 해도 미저장 편집이 있으므로 차단된다.
    act(() => { result.current.handleRetryLoadWithConfirmation(true, capturedDraft!); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(result.current.conflictDraft).not.toBeNull();
    expect(result.current.conflictDraft?.params).toBe(capturedDraft?.params);
    expect(result.current.scenarios.find(s => s.id === 'existing-default')?.data.userProfile.currentAge).toBe(99);
    expect(getCalls()).toHaveLength(getsBefore409);
    expect(scenarioPostCalls()).toHaveLength(1);
    expect(fetchCalls().filter(isScenarioPut)).toHaveLength(0);
    const unload = new Event('beforeunload', { cancelable: true });
    act(() => { window.dispatchEvent(unload); });
    expect(unload.defaultPrevented).toBe(true);
    // 직접 폐기 경로도 같은 미저장 편집을 지키며 초안을 유지한다.
    act(() => { result.current.handleDiscardConflictDraft(); });
    expect(result.current.conflictDraft).not.toBeNull();
    expect(result.current.scenarios.find(s => s.id === 'existing-default')?.data.userProfile.currentAge).toBe(99);
  }, 20000);

  test('보관한 clean 핸들러는 이벤트 시점의 새 미저장 편집을 보고 폐기·재조회 없이 초안과 편집을 유지한다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'ABCDEF');
    encryptData.mockResolvedValue(encrypted);
    decryptData.mockResolvedValue(initialParams);
    vi.spyOn(window, 'alert').mockImplementation(() => {});
    let resolvePost!: (value: Response) => void;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/scenarios' && init?.method === 'POST') {
        return new Promise<Response>(resolve => { resolvePost = resolve; });
      }
      if (url === '/api/scenarios') {
        return { ok: true, json: async () => ({ data: [{ id: 'existing-default', name: '기존 기본', isDefault: true, data: encrypted }], e2eeEnabled: true, securityKeyResetPending: false }) } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    await waitFor(() => expect(result.current.scenarios.map(s => s.id)).toContain('existing-default'));
    expect(result.current.activeScenarioId).toBe('existing-default');
    let pending: Promise<unknown> = Promise.resolve();
    act(() => { pending = result.current.handleCreateScenario('기본 시나리오', distinctiveParams(), true); });
    await waitFor(() => expect(resolvePost).toBeDefined());
    await act(async () => {
      resolvePost({ ok: false, status: 409, json: async () => ({ error: '기본 시나리오가 이미 있습니다.', code: 'DEFAULT_SCENARIO_EXISTS' }) } as unknown as Response);
      await pending;
    });
    const capturedDraft = result.current.conflictDraft;
    expect(capturedDraft).not.toBeNull();
    // 편집이 없는 clean 렌더의 핸들러를 보관한다.
    const cleanDiscard = result.current.handleDiscardConflictDraft;
    const cleanConfirmed = result.current.handleRetryLoadWithConfirmation;
    expect(result.current.conflictReloadBlockedByUnsavedEdits).toBe(false);
    // 보관 후 로드된 시나리오를 편집한다(자동저장 디바운스보다 먼저 호출한다).
    act(() => { result.current.handleUpdateActiveParams(prev => ({ ...prev, userProfile: { ...prev.userProfile, currentAge: 99 } })); });
    expect(result.current.scenarios.find(s => s.id === 'existing-default')?.data.userProfile.currentAge).toBe(99);
    expect(result.current.conflictReloadBlockedByUnsavedEdits).toBe(true);
    const getsBefore = getCalls().length;
    act(() => { cleanDiscard(); });
    act(() => { cleanConfirmed(true, capturedDraft!); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(result.current.conflictDraft).not.toBeNull();
    expect(result.current.conflictDraft?.params).toBe(capturedDraft?.params);
    expect(result.current.scenarios.find(s => s.id === 'existing-default')?.data.userProfile.currentAge).toBe(99);
    expect(getCalls()).toHaveLength(getsBefore);
    expect(scenarioPostCalls()).toHaveLength(1);
  }, 20000);

  test('미저장 편집으로 차단된 UI는 저장 완료 후 추가 상호작용 없이 reactive하게 해제된다', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'ABCDEF');
    encryptData.mockResolvedValue(encrypted);
    decryptData.mockResolvedValue(initialParams);
    vi.spyOn(window, 'alert').mockImplementation(() => {});
    let resolvePost!: (value: Response) => void;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/scenarios' && init?.method === 'POST') {
        return new Promise<Response>(resolve => { resolvePost = resolve; });
      }
      if (url === '/api/scenarios') {
        return { ok: true, json: async () => ({ data: [{ id: 'existing-default', name: '기존 기본', isDefault: true, data: encrypted }], e2eeEnabled: true, securityKeyResetPending: false }) } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    await waitFor(() => expect(result.current.scenarios.map(s => s.id)).toContain('existing-default'));
    let pending: Promise<unknown> = Promise.resolve();
    act(() => { pending = result.current.handleCreateScenario('기본 시나리오', distinctiveParams(), true); });
    await waitFor(() => expect(resolvePost).toBeDefined());
    act(() => { result.current.handleUpdateActiveParams(prev => ({ ...prev, userProfile: { ...prev.userProfile, currentAge: 99 } })); });
    await act(async () => {
      resolvePost({ ok: false, status: 409, json: async () => ({ error: '기본 시나리오가 이미 있습니다.', code: 'DEFAULT_SCENARIO_EXISTS' }) } as unknown as Response);
      await pending;
    });
    expect(result.current.conflictDraft).not.toBeNull();
    expect(result.current.conflictReloadBlockedByUnsavedEdits).toBe(true);
    // 자동저장 디바운스(1.5s) 후 PUT이 성공하면 차단이 스스로 해제되어야 한다.
    await waitFor(() => expect(result.current.conflictReloadBlockedByUnsavedEdits).toBe(false), { timeout: 10000 });
    expect(result.current.conflictDraft).not.toBeNull();
    expect(result.current.scenarios.find(s => s.id === 'existing-default')?.data.userProfile.currentAge).toBe(99);
    expect(fetchCalls().filter(isScenarioPut).length).toBeGreaterThanOrEqual(1);
  }, 20000);
});

describe('409 conflictDraft × 진행 중 시나리오 data PUT (deferred)', () => {
  const getCalls = () => fetchCalls().filter(([url, init]) => url === '/api/scenarios' && !init?.method);
  const distinctiveParams = (): SimulationParams => {
    const p = structuredClone(initialParams);
    p.userProfile.currentAge = 44;
    p.baseExchangeRate = 9876.5;
    p.assets[0].quantity = 777;
    return p;
  };
  type PutSettle = { resolve: (v: Response) => void; reject: (e?: unknown) => void };
  const okPut = () => ({ ok: true, json: async () => ({ success: true }) } as unknown as Response);

  // 로드된 기존 시나리오 + 지연 409 POST로 conflictDraft를 만든다. 이후 data PUT은
  // 모두 deferred 큐에 쌓아 테스트가 직접 완료/실패시킨다.
  async function setupConflictWithLoaded() {
    signedIn();
    localStorage.setItem(KEY_NAME, 'ABCDEF');
    localStorage.setItem('nextlife_e2ee_key_user-2', 'GHIJKL');
    encryptData.mockResolvedValue(encrypted);
    decryptData.mockResolvedValue(initialParams);
    vi.spyOn(window, 'alert').mockImplementation(() => {});
    let resolvePost!: (value: Response) => void;
    const putSettles: PutSettle[] = [];
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (url === '/api/scenarios' && init?.method === 'POST') {
        return new Promise<Response>(resolve => { resolvePost = resolve; });
      }
      if (url === '/api/scenarios') {
        return Promise.resolve({ ok: true, json: async () => ({ data: [{ id: 'existing-default', name: '기존 기본', isDefault: true, data: encrypted }], e2eeEnabled: true, securityKeyResetPending: false }) } as unknown as Response);
      }
      if (String(url).startsWith('/api/scenarios/') && init?.method === 'PUT') {
        return new Promise<Response>((resolve, reject) => { putSettles.push({ resolve, reject }); });
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true }) } as unknown as Response);
    }));
    const hook = renderHook(() => useScenarios());
    await waitFor(() => expect(hook.result.current.isLoaded).toBe(true));
    await waitFor(() => expect(hook.result.current.scenarios.map(s => s.id)).toContain('existing-default'));
    let pending: Promise<unknown> = Promise.resolve();
    act(() => { pending = hook.result.current.handleCreateScenario('기본 시나리오', distinctiveParams(), true); });
    await waitFor(() => expect(resolvePost).toBeDefined());
    await act(async () => {
      resolvePost({ ok: false, status: 409, json: async () => ({ error: '기본 시나리오가 이미 있습니다.', code: 'DEFAULT_SCENARIO_EXISTS' }) } as unknown as Response);
      await pending;
    });
    expect(hook.result.current.conflictDraft).not.toBeNull();
    return { ...hook, putSettles };
  }

  test('되돌린 뒤에도 B PUT이 in-flight면 폐기·GET이 금지되고 현재 시나리오와 차단 표시가 유지된다', async () => {
    const { result, putSettles } = await setupConflictWithLoaded();
    const capturedDraft = result.current.conflictDraft!;
    const savedA = structuredClone(result.current.scenarios.find(s => s.id === 'existing-default')!.data);
    act(() => { result.current.handleUpdateActiveParams(prev => ({ ...prev, userProfile: { ...prev.userProfile, currentAge: 99 } })); });
    await waitFor(() => expect(putSettles).toHaveLength(1), { timeout: 10000 });
    // 현재 입력만 A로 되돌린다. lastSaved와 같아지지만 B PUT은 아직 in-flight다.
    act(() => { result.current.handleUpdateActiveParams(() => structuredClone(savedA)); });
    expect(result.current.scenarios.find(s => s.id === 'existing-default')?.data).toEqual(savedA);
    expect(result.current.conflictReloadBlockedByInFlightSave).toBe(true);
    const getsBefore = getCalls().length;
    act(() => { result.current.handleDiscardConflictDraft(); });
    act(() => { result.current.handleRetryLoadWithConfirmation(true, capturedDraft); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(getCalls()).toHaveLength(getsBefore);
    expect(result.current.conflictDraft?.params).toBe(capturedDraft.params);
    expect(result.current.scenarios.find(s => s.id === 'existing-default')?.data).toEqual(savedA);
    // B PUT이 성공하면 A로 되돌린 후속 PUT이 큐에서 발송된다. 잠금은
    // 후속 PUT까지 확정돼야 풀린다(1회 종료 직후 해제는 기대하지 않는다).
    await act(async () => { putSettles[0].resolve(okPut()); });
    await waitFor(() => expect(putSettles).toHaveLength(2), { timeout: 10000 });
    expect(result.current.conflictReloadBlockedByInFlightSave).toBe(true);
    await act(async () => { putSettles[1].resolve(okPut()); });
    await waitFor(() => expect(result.current.conflictReloadBlockedByInFlightSave).toBe(false));
    expect(result.current.conflictReloadBlockedByUnsavedEdits).toBe(false);
    expect(result.current.conflictDraft?.params).toBe(capturedDraft.params);
    expect(result.current.scenarios.find(s => s.id === 'existing-default')?.data).toEqual(savedA);
  }, 30000);

  test('연속 저장 중 이전 PUT 완료가 새 PUT의 잠금을 해제하지 않는다', async () => {
    const { result, putSettles } = await setupConflictWithLoaded();
    act(() => { result.current.handleUpdateActiveParams(prev => ({ ...prev, userProfile: { ...prev.userProfile, currentAge: 99 } })); });
    await waitFor(() => expect(putSettles).toHaveLength(1), { timeout: 10000 });
    act(() => { result.current.handleUpdateActiveParams(prev => ({ ...prev, userProfile: { ...prev.userProfile, currentAge: 88 } })); });
    // 직렬 큐: 선행 PUT 완료 전에는 후행 PUT을 발송하지 않는다.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(putSettles).toHaveLength(1);
    expect(result.current.conflictReloadBlockedByInFlightSave).toBe(true);
    await act(async () => { putSettles[0].resolve(okPut()); });
    await waitFor(() => expect(putSettles).toHaveLength(2), { timeout: 10000 });
    expect(result.current.conflictReloadBlockedByInFlightSave).toBe(true);
    const getsBefore = getCalls().length;
    act(() => { result.current.handleRetryLoadWithConfirmation(true, result.current.conflictDraft!); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(getCalls()).toHaveLength(getsBefore);
    expect(result.current.conflictDraft).not.toBeNull();
    await act(async () => { putSettles[1].resolve(okPut()); });
    await waitFor(() => expect(result.current.conflictReloadBlockedByInFlightSave).toBe(false));
    expect(result.current.conflictReloadBlockedByUnsavedEdits).toBe(false);
    expect(result.current.scenarios.find(s => s.id === 'existing-default')?.data.userProfile.currentAge).toBe(88);
  }, 30000);

  test('PUT 네트워크 예외(서버 저장 미확정) 후에는 보수적으로 차단이 유지된다', async () => {
    const { result, putSettles } = await setupConflictWithLoaded();
    const savedA = structuredClone(result.current.scenarios.find(s => s.id === 'existing-default')!.data);
    act(() => { result.current.handleUpdateActiveParams(prev => ({ ...prev, userProfile: { ...prev.userProfile, currentAge: 99 } })); });
    await waitFor(() => expect(putSettles).toHaveLength(1), { timeout: 10000 });
    act(() => { result.current.handleUpdateActiveParams(() => structuredClone(savedA)); });
    await act(async () => { putSettles[0].reject(new Error('network down')); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(result.current.conflictReloadBlockedByInFlightSave).toBe(true);
    const getsBefore = getCalls().length;
    act(() => { result.current.handleDiscardConflictDraft(); });
    act(() => { result.current.handleRetryLoadWithConfirmation(true, result.current.conflictDraft!); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(getCalls()).toHaveLength(getsBefore);
    expect(result.current.conflictDraft).not.toBeNull();
    expect(result.current.scenarios.find(s => s.id === 'existing-default')?.data).toEqual(savedA);
    // 미확정 후에는 후속 쓰기를 fail-closed로 발송하지 않는다. 디바운스를
    // 지나도 두 번째 PUT이 없어야 하며, 그 부재가 아니라 미확정 자체가
    // 잠금을 영구 유지한다(다른 요청의 성공으로 해제될 기회 자체가 없다).
    act(() => { result.current.handleUpdateActiveParams(prev => ({ ...prev, userProfile: { ...prev.userProfile, currentAge: 77 } })); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 1700)); });
    expect(putSettles).toHaveLength(1);
    expect(result.current.conflictReloadBlockedByInFlightSave).toBe(true);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(getCalls()).toHaveLength(getsBefore);
    expect(result.current.conflictDraft).not.toBeNull();
    // 미저장 값(77)은 화면에 보존된다.
    expect(result.current.scenarios.find(s => s.id === 'existing-default')?.data.userProfile.currentAge).toBe(77);
  }, 30000);

  // 과거 단언("HTTP 오류 응답은 확정적 거부라 잠금을 푼다")은 500에 대해 틀린 가정이었다.
  // 500은 commit 이후 실패일 수 있어 결과 미확정이므로, 잠금을 풀지 않고 폐기·GET을
  // 차단해야 한다. 4xx만 확정적 거부다.
  test('PUT HTTP 500은 미확정이라 잠금을 유지하고 폐기·GET을 차단한다', async () => {
    const { result, putSettles } = await setupConflictWithLoaded();
    const savedA = structuredClone(result.current.scenarios.find(s => s.id === 'existing-default')!.data);
    act(() => { result.current.handleUpdateActiveParams(prev => ({ ...prev, userProfile: { ...prev.userProfile, currentAge: 99 } })); });
    await waitFor(() => expect(putSettles).toHaveLength(1), { timeout: 10000 });
    act(() => { result.current.handleUpdateActiveParams(() => structuredClone(savedA)); });
    await act(async () => { putSettles[0].resolve({ ok: false, status: 500, json: async () => ({}) } as unknown as Response); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(result.current.conflictReloadBlockedByInFlightSave).toBe(true);
    expect(result.current.conflictReloadBlockedByUnsavedEdits).toBe(false);
    const getsBefore = getCalls().length;
    act(() => { result.current.handleDiscardConflictDraft(); });
    act(() => { result.current.handleRetryLoadWithConfirmation(true, result.current.conflictDraft!); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(getCalls()).toHaveLength(getsBefore);
    expect(result.current.conflictDraft).not.toBeNull();
    expect(result.current.scenarios.find(s => s.id === 'existing-default')?.data).toEqual(savedA);
  }, 30000);

  test('PUT HTTP 4xx는 확정적 거부라 잠금을 풀고 현재 A를 보존한다', async () => {
    const { result, putSettles } = await setupConflictWithLoaded();
    const savedA = structuredClone(result.current.scenarios.find(s => s.id === 'existing-default')!.data);
    act(() => { result.current.handleUpdateActiveParams(prev => ({ ...prev, userProfile: { ...prev.userProfile, currentAge: 99 } })); });
    await waitFor(() => expect(putSettles).toHaveLength(1), { timeout: 10000 });
    act(() => { result.current.handleUpdateActiveParams(() => structuredClone(savedA)); });
    await act(async () => { putSettles[0].resolve({ ok: false, status: 409, json: async () => ({}) } as unknown as Response); });
    // 4xx는 확정 거부다. 되돌림 후속 예약은 디바운스 뒤 큐에서
    // lastSaved와 같아 skipped로 확정되므로 PUT을 보내지 않고 잠금이 풀린다.
    // 디바운스(1.5초)보다 짧은 기본 waitFor로는 충분하지 않다.
    await waitFor(() => expect(result.current.conflictReloadBlockedByInFlightSave).toBe(false), { timeout: 10000 });
    expect(putSettles).toHaveLength(1);
    expect(result.current.conflictReloadBlockedByUnsavedEdits).toBe(false);
    expect(result.current.scenarios.find(s => s.id === 'existing-default')?.data).toEqual(savedA);
  }, 30000);

  test('계정 전환 뒤 늦은 PUT 완료가 새 계정의 잠금을 만들거나 상태를 오염시키지 않는다', async () => {
    const { result, rerender, putSettles } = await setupConflictWithLoaded();
    act(() => { result.current.handleUpdateActiveParams(prev => ({ ...prev, userProfile: { ...prev.userProfile, currentAge: 99 } })); });
    await waitFor(() => expect(putSettles).toHaveLength(1), { timeout: 10000 });
    sessionState.data = { user: { id: 'user-2' } };
    rerender();
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    await act(async () => { putSettles[0].resolve(okPut()); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(result.current.conflictReloadBlockedByInFlightSave).toBe(false);
    expect(result.current.conflictDraft).toBeNull();
    expect(result.current.saveStatus).not.toBe('success');
  }, 30000);

  test('unmount 뒤 늦은 PUT 완료도 예외 없이 버려진다', async () => {
    const { result, unmount, putSettles } = await setupConflictWithLoaded();
    act(() => { result.current.handleUpdateActiveParams(prev => ({ ...prev, userProfile: { ...prev.userProfile, currentAge: 99 } })); });
    await waitFor(() => expect(putSettles).toHaveLength(1), { timeout: 10000 });
    unmount();
    await act(async () => { putSettles[0].resolve(okPut()); });
    expect(putSettles).toHaveLength(1);
  }, 30000);
});
