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

  test('complete original is read-only and keeps explicit 0 and empty arrays', async () => {
    signedIn();
    const payload = { ...explicitZeros(), baseExchangeRate: 1234 };
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': { data: [], pendingLegacyData: payload, securityKeyResetPending: true } }));
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(result.current.loadError).toBeNull();
    expect(result.current.readOnly).toBe(true);
    expect(result.current.activeParams.baseExchangeRate).toBe(1234);
    expect(result.current.activeParams.userProfile.targetMonthlySpending).toBe(0);
    expect(result.current.activeParams.userProfile.targetBequest).toBe(0);
    expect(result.current.activeParams.nationalPension.expectedMonthlyAmount).toBe(0);
    expect(result.current.activeParams.assets).toEqual([]);
    expect(result.current.activeParams.privatePensions).toEqual([]);
    expect(writes).not.toHaveBeenCalled();
    expect(nonGetCalls()).toEqual([]);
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

  test('decrypted complete original stays readable read-only', async () => {
    signedIn();
    localStorage.setItem(KEY_NAME, 'ABCDEF');
    decryptData.mockResolvedValue({ ...complete(), baseExchangeRate: 1234 });
    vi.stubGlobal('fetch', mockFetch({ '/api/scenarios': {
      data: [{ id: 's1', name: 'x', isDefault: true, data: encrypted }],
      securityKeyResetPending: true,
    } }));
    const { result } = renderHook(() => useScenarios());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(result.current.loadError).toBeNull();
    expect(result.current.readOnly).toBe(true);
    expect(result.current.activeParams.baseExchangeRate).toBe(1234);
    expect(nonGetCalls()).toEqual([]);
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
    let restored = true;
    await act(async () => { restored = await result.current.handleRestoreKey('ABCDEF'); });
    expect(restored).toBe(false);
    expect(result.current.scenarios).toHaveLength(0);
    expect(result.current.restoreError).toBeTruthy();
    expect(writes).not.toHaveBeenCalled();
    expect(nonGetCalls()).toEqual([]);
  });

  test('decrypted age-only payload does not unlock', async () => {
    const { result, writes } = await setupRealCrypto({ userProfile: { currentAge: 40 } });
    let restored = true;
    await act(async () => { restored = await result.current.handleRestoreKey('ABCDEF'); });
    expect(restored).toBe(false);
    expect(result.current.scenarios).toHaveLength(0);
    expect(writes).not.toHaveBeenCalled();
  });

  test('decrypted complete original with explicit zeros unlocks read-only', async () => {
    const { result, writes } = await setupRealCrypto({ ...explicitZeros(), baseExchangeRate: 1234 });
    let restored = false;
    await act(async () => { restored = await result.current.handleRestoreKey('ABCDEF'); });
    expect(restored).toBe(true);
    expect(result.current.readOnly).toBe(true);
    expect(result.current.activeParams.baseExchangeRate).toBe(1234);
    expect(result.current.activeParams.userProfile.targetMonthlySpending).toBe(0);
    expect(result.current.activeParams.assets).toEqual([]);
    expect(writes).not.toHaveBeenCalled();
    expect(nonGetCalls()).toEqual([]);
  });
});
