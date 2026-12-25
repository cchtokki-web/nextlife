import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';

const sessionState = { data: null as unknown, status: 'loading' as string };
const signOut = vi.fn();
vi.mock('next-auth/react', () => ({
  useSession: () => sessionState,
  signOut: (...args: unknown[]) => signOut(...args),
}));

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
  return { ...actual, loadParams: () => loadParams(), saveParams: (p: unknown) => saveParams(p) };
});

import { useScenarios } from '@/web/features/Scenario/useScenarios';
import type { RestoreKeyResult } from '@/web/features/Scenario/useScenarios';
import { initialParams } from '@/infrastructure/storage/localStore';

const USER_ID = 'user-1';
const KEY_NAME = `nextlife_e2ee_key_${USER_ID}`;
const encrypted = { isEncrypted: true, ciphertext: 'x', iv: 'y' };

function signedIn() {
  sessionState.data = { user: { id: USER_ID, email: 'a@b.c' } };
  sessionState.status = 'authenticated';
}

function mockFetch(routes: Record<string, unknown>) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    const body = routes[`${init?.method ?? 'GET'} ${url}`] ?? routes[url] ?? { success: true };
    return { ok: true, json: async () => body } as unknown as Response;
  });
}
const fetchCalls = () => (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls as Array<[string, RequestInit | undefined]>;
const nonGetCalls = () => fetchCalls().filter(([, init]) => init?.method && init.method !== 'GET');

const complete = () => structuredClone(initialParams);
const explicitZeros = () => {
  const p = complete();
  p.userProfile.targetMonthlySpending = 0;
  p.userProfile.targetBequest = 0;
  p.nationalPension.expectedMonthlyAmount = 0;
  p.assets = [];
  p.privatePensions = [];
  p.otherIncomes = [];
  p.retirementGoals = [];
  return p;
};
const { assets: _omitAssets, ...withoutAssets } = complete();
const { privatePensions: _omitPensions, ...withoutPensions } = complete();
const { nationalPension: _omitNp, ...withoutNationalPension } = complete();
void _omitAssets; void _omitPensions; void _omitNp;

let consoleError: ReturnType<typeof vi.spyOn>;
let consoleWarn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  localStorage.clear();
  loadParams.mockReturnValue(null);
  saveParams.mockReset();
  decryptData.mockReset();
  encryptData.mockReset();
  signOut.mockReset(); signOut.mockResolvedValue(undefined);
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('fetch', mockFetch({}));
});
afterEach(() => {
  consoleError.mockRestore(); consoleWarn.mockRestore();
  vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks();
});

describe('pending reset: plaintext pendingLegacyData strict validation', () => {
  test.each([
    ['empty userProfile', { userProfile: {} }],
    ['age only', { userProfile: { currentAge: 40 } }],
    ['assets missing', withoutAssets],
    ['privatePensions missing', withoutPensions],
    ['nationalPension missing', withoutNationalPension],
    ['string age', { ...complete(), userProfile: { ...complete().userProfile, currentAge: '40' } }],
    ['zero age', { ...complete(), userProfile: { ...complete().userProfile, currentAge: 0 } }],
    ['zero exchange rate', { ...complete(), baseExchangeRate: 0 }],
    ['negative spending', { ...complete(), userProfile: { ...complete().userProfile, targetMonthlySpending: -1 } }],
  ])('%s is blocked with loadError, no scenario, no writes', async (_label, payload) => {
    signedIn();
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': { data: [], pendingLegacyData: payload, securityKeyResetPending: true } }));
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(result.current.loadError).toBeTruthy();
    expect(result.current.scenarios).toHaveLength(0);
    expect(result.current.activeScenarioId).toBeNull();
    expect(result.current.readOnly).toBe(true);
    expect(writes).not.toHaveBeenCalled();
    expect(nonGetCalls()).toEqual([]);
  });

  // 선임 결정으로 계약이 바뀌었다: 검증이 통과하는 완전한 원본도 pending에서는 표시하지
  // 않는다(정규화·나이 갱신이 값을 바꿀 수 있음). 예전 "완전하면 읽기 전용 표시" 기대를
  // 차단 기대(값 비노출·쓰기 없음)로 교체하되, 0과 빈 배열이 누락으로 오판되지 않았던
  // 검증 강도는 loadError·시나리오 0·활성 없음으로 유지한다.
  test('complete original with explicit 0 and empty arrays still blocks display', async () => {
    signedIn();
    const payload = { ...explicitZeros(), baseExchangeRate: 1234 };
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': { data: [], pendingLegacyData: payload, securityKeyResetPending: true } }));
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(result.current.loadError).toBeTruthy();
    expect(result.current.readOnly).toBe(true);
    expect(result.current.scenarios).toHaveLength(0);
    expect(result.current.activeScenarioId).toBeNull();
    // 폴백 initialParams가 아닌 payload 값이 새지 않는다.
    expect(result.current.activeParams.baseExchangeRate).not.toBe(1234);
    expect(writes).not.toHaveBeenCalled();
    expect(nonGetCalls()).toEqual([]);
  });
});

describe('pending reset: conservative block — no pending data is ever displayed or analysed', () => {
  const { isaAccounts: _omitIsa, ...withoutIsa } = complete();
  void _omitIsa;
  test.each([
    ['complete original', complete()],
    ['explicit targetBequest=0', explicitZeros()],
    ['ISA settings missing', withoutIsa],
    ['future birthYear that would rewrite currentAge', { ...complete(), birthYear: 2099 }],
    ['corrupt asset type', { ...complete(), assets: [{ ...complete().assets[0], type: 'crypto' }] }],
    ['future expectancy beyond range', { ...complete(), userProfile: { ...complete().userProfile, expectancy: 999 } }],
  ])('%s blocks with no scenario, no active params, no writes', async (_label, payload) => {
    signedIn();
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': { data: [], pendingLegacyData: payload, securityKeyResetPending: true } }));
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(result.current.readOnly).toBe(true);
    expect(result.current.scenarios).toHaveLength(0);
    expect(result.current.activeScenarioId).toBeNull();
    expect(writes).not.toHaveBeenCalled();
    expect(nonGetCalls()).toEqual([]);
  });

  test('pending list with a compare snapshot blocks every row, not just the active one', async () => {
    signedIn();
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': {
      data: [
        { id: 's1', name: 'ok', isDefault: true, data: complete() },
        { id: 's2', name: 'compare', data: complete() },
      ],
      compareScenarioIds: ['s2'],
      securityKeyResetPending: true,
    } }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(result.current.scenarios).toHaveLength(0);
    expect(result.current.compareScenarioIds).toEqual([]);
    expect(result.current.activeScenarioId).toBeNull();
  });
});

describe('pending reset: plaintext scenario list without a key', () => {
  test('invalid plaintext row blocks the whole load instead of normalizing it', async () => {
    signedIn();
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': {
      data: [{ id: 's1', name: 'x', isDefault: true, data: { userProfile: {} } }],
      securityKeyResetPending: true,
    } }));
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(result.current.loadError).toBeTruthy();
    expect(result.current.scenarios).toHaveLength(0);
    expect(writes).not.toHaveBeenCalled();
    expect(nonGetCalls()).toEqual([]);
  });

  test('one valid and one invalid row blocks both (no partial defaults)', async () => {
    signedIn();
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': {
      data: [
        { id: 's1', name: 'ok', isDefault: true, data: complete() },
        { id: 's2', name: 'bad', data: { userProfile: { currentAge: 40 } } },
      ],
      securityKeyResetPending: true,
    } }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(result.current.loadError).toBeTruthy();
    expect(result.current.scenarios).toHaveLength(0);
  });
});

describe('pending reset: load with an existing key (decryptAll)', () => {
  test('decrypted invalid payload blocks instead of showing normalized defaults', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'ABCDEF');
    decryptData.mockResolvedValue({ userProfile: {} });
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': {
      data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }],
      securityKeyResetPending: true,
    } }));
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(result.current.loadError).toBeTruthy();
    expect(result.current.scenarios).toHaveLength(0);
    expect(writes).not.toHaveBeenCalled();
    expect(nonGetCalls()).toEqual([]);
  });

  test('plaintext row with a stored key is strictly validated too', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'ABCDEF');
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': {
      data: [{ id: 's1', name: 'x', isDefault: true, data: { userProfile: { currentAge: 40 } } }],
      securityKeyResetPending: true,
    } }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(result.current.loadError).toBeTruthy();
    expect(result.current.scenarios).toHaveLength(0);
    expect(nonGetCalls()).toEqual([]);
  });

  test('decrypted complete original is blocked, not shown read-only', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'ABCDEF');
    decryptData.mockResolvedValue({ ...complete(), baseExchangeRate: 1234 });
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': {
      data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }],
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
    expect(decryptData).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    expect(nonGetCalls()).toEqual([]);
  });
});

describe('unknown reset status: handleRestoreKey must not store a key', () => {
  // 정책 변경(선임 리뷰): securityKeyResetPending이 true가 아닌 경우에도 누락·유효하지 않은
  // 값(상태 불명)은 정상 nonpending(false)으로 취급하지 않는다. 복호화 성공은 확인만 하고
  // localStorage 키/백업 marker 저장은 하지 않으며, 결과는 'verified-blocked'로 구분한다.
  test.each([
    ['missing', undefined],
    ['invalid string', 'yes'],
    ['invalid number', 0],
  ])('%s status verifies a decryptable key without storing it', async (_label, pending) => {
    signedIn();
    decryptData.mockResolvedValue(initialParams);
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': {
      data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }],
      e2eeEnabled: true,
      ...(pending === undefined ? {} : { securityKeyResetPending: pending }),
    } }));
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));
    expect(result.current.readOnly).toBe(true);
    let outcome: unknown;
    await act(async () => { outcome = await result.current.handleRestoreKey('ABCDEF'); });
    expect(outcome).toBe('verified-blocked');
    expect(result.current.restoreError).toContain('보안키는 확인할 수 있지만');
    expect(localStorage.getItem(KEY_NAME)).toBeNull();
    expect(localStorage.getItem(`nextlife_e2ee_backed_up_${USER_ID}`)).toBeNull();
    expect(result.current.localKey).toBeNull();
    expect(result.current.needsKeyRestore).toBe(true);
    expect(writes).not.toHaveBeenCalled();
    expect(nonGetCalls()).toEqual([]);
  });

  test('unknown status with a wrong key is invalid, not verified', async () => {
    signedIn();
    decryptData.mockRejectedValue(new Error('bad key'));
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': {
      data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }], e2eeEnabled: true,
    } }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));
    let outcome: unknown;
    await act(async () => { outcome = await result.current.handleRestoreKey('WRONG1'); });
    expect(outcome).toBe('invalid');
    expect(result.current.restoreError).toBe('보안키가 올바르지 않습니다.');
    expect(localStorage.getItem(KEY_NAME)).toBeNull();
  });

  test('confirmed nonpending status keeps the existing successful save', async () => {
    signedIn();
    decryptData.mockResolvedValue(initialParams);
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': {
      data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }],
      e2eeEnabled: true, securityKeyResetPending: false,
    } }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));
    let outcome: unknown;
    await act(async () => { outcome = await result.current.handleRestoreKey('ABCDEF'); });
    expect(outcome).toBe('restored');
    expect(localStorage.getItem(KEY_NAME)).toBe('ABCDEF');
    expect(localStorage.getItem(`nextlife_e2ee_backed_up_${USER_ID}`)).toBe('true');
  });
});

describe('pending reset: handleRestoreKey encrypted pendingLegacyData', () => {
  const setupRealCrypto = async (payload: unknown) => {
    const { webcrypto } = await import('node:crypto');
    Object.defineProperty(window.crypto, 'subtle', { configurable: true, value: webcrypto.subtle });
    const crypto = await vi.importActual<typeof import('@/core/utils/crypto')>('@/core/utils/crypto');
    const encryptedPayload = await crypto.encryptData(payload, 'ABCDEF', USER_ID);
    decryptData.mockImplementation(crypto.decryptData);
    signedIn();
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': {
      data: [], pendingLegacyData: encryptedPayload, e2eeEnabled: true, securityKeyResetPending: true,
    } }));
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.needsKeyRestore).toBe(true));
    return { result, writes };
  };

  test('decrypted empty userProfile does not unlock or write', async () => {
    const { result, writes } = await setupRealCrypto({ userProfile: {} });
    let restored: RestoreKeyResult = 'error';
    await act(async () => { restored = await result.current.handleRestoreKey('ABCDEF'); });
    expect(restored).toBe('verified-blocked');
    expect(result.current.scenarios).toHaveLength(0);
    expect(result.current.restoreError).toBeTruthy();
    expect(writes).not.toHaveBeenCalled();
    expect(nonGetCalls()).toEqual([]);
  });

  test('decrypted age-only payload does not unlock', async () => {
    const { result, writes } = await setupRealCrypto({ userProfile: { currentAge: 40 } });
    let restored: RestoreKeyResult = 'error';
    await act(async () => { restored = await result.current.handleRestoreKey('ABCDEF'); });
    expect(restored).toBe('verified-blocked');
    expect(result.current.scenarios).toHaveLength(0);
    expect(writes).not.toHaveBeenCalled();
  });

  test('decrypted complete original with explicit zeros is verified but not unlocked, saved, or shown', async () => {
    const { result, writes } = await setupRealCrypto({ ...explicitZeros(), baseExchangeRate: 1234 });
    let restored: RestoreKeyResult = 'error';
    await act(async () => { restored = await result.current.handleRestoreKey('ABCDEF'); });
    expect(restored).toBe('verified-blocked');
    expect(result.current.restoreError).toContain('보안키는 확인할 수 있지만');
    expect(result.current.scenarios).toHaveLength(0);
    expect(result.current.activeScenarioId).toBeNull();
    expect(result.current.activeParams.baseExchangeRate).not.toBe(1234);
    expect(localStorage.getItem(KEY_NAME)).toBeNull();
    expect(writes).not.toHaveBeenCalled();
    expect(nonGetCalls()).toEqual([]);
  });
});
