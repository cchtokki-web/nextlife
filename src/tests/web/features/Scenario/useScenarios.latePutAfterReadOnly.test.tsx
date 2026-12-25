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
  const store = await importOriginal<typeof import('@/infrastructure/storage/localStore')>();
  return { ...store, loadParams: () => loadParams(), saveParams: (p: SimulationParams) => saveParams(p) };
});

import { useScenarios } from '@/web/features/Scenario/useScenarios';
import { initialParams } from '@/infrastructure/storage/localStore';

const USER_ID = 'user-1';
const KEY_NAME = `nextlife_e2ee_key_${USER_ID}`;
const encrypted = { isEncrypted: true, ciphertext: 'x', iv: 'y' };
function signedIn(id = USER_ID) { sessionState.data = { user: { id, email: 'a@b.c' } }; sessionState.status = 'authenticated'; }
const fetchCalls = () => (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls as Array<[string, RequestInit | undefined]>;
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
const listResponse = (pending: boolean) => ({
  ok: true,
  json: async () => ({
    data: [{ id: 'existing-default', name: '기존 기본', isDefault: true, data: encrypted }],
    e2eeEnabled: true,
    securityKeyResetPending: pending,
  }),
} as unknown as Response);

// 첫 GET은 즉시 writable로 응답해 로드한다. 그 뒤의 GET은 지연시켜,
// readOnly 전이(retryCount로 loadRequestKey 변경 → resetStatus 불일치) 직후
// scenarios가 아직 비워지기 전(재조회 미완료)에 PUT을 늦게 끝낼 수 있게 한다.
async function setupLoadedOnly() {
  signedIn();
  localStorage.setItem(KEY_NAME, 'ABCDEF');
  encryptData.mockResolvedValue(encrypted);
  decryptData.mockResolvedValue(initialParams);
  const putSettles: Array<Settle<Response>> = [];
  const getSettles: Array<Settle<Response>> = [];
  let firstGet = true;
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    if (url === '/api/scenarios') {
      if (firstGet) { firstGet = false; return Promise.resolve(listResponse(false)); }
      return new Promise<Response>((resolve, reject) => { getSettles.push({ resolve, reject }); });
    }
    if (String(url).startsWith('/api/scenarios/') && init?.method === 'PUT') {
      return new Promise<Response>((resolve, reject) => { putSettles.push({ resolve, reject }); });
    }
    return Promise.resolve({ ok: true, json: async () => ({ success: true }) } as unknown as Response);
  }));
  const hook = renderHook(() => useScenarios());
  await waitFor(() => expect(hook.result.current.isLoaded).toBe(true));
  await waitFor(() => expect(hook.result.current.scenarios.map(s => s.id)).toContain('existing-default'));
  return { ...hook, putSettles, getSettles };
}

const editAge = (h: Awaited<ReturnType<typeof setupLoadedOnly>>, age: number) => {
  act(() => { h.result.current.handleUpdateActiveParams(prev => ({ ...prev, userProfile: { ...prev.userProfile, currentAge: age } })); });
};

// PUT Y 발송 → 재조회 트리거로 readOnly/generation 전이 (GET은 아직 지연 중).
async function sendPutThenTransitionToReadOnly(h: Awaited<ReturnType<typeof setupLoadedOnly>>) {
  // writable 로드 완료 상태에서 편집 수락을 먼저 증명한다.
  expect(h.result.current.isLoaded).toBe(true);
  expect(h.result.current.readOnly).toBe(false);
  editAge(h, 99);
  expect(h.result.current.scenarios.find(s => s.id === 'existing-default')?.data.userProfile.currentAge).toBe(99);
  await waitFor(() => expect(putCalls()).toHaveLength(1), { timeout: 10000 });
  act(() => { h.result.current.handleRetryLoadWithConfirmation(true); });
  await waitFor(() => expect(h.result.current.readOnly).toBe(true));
  // 로딩 중(isLoaded=false)에는 목록이 숨겨지고 편집은 거부된다.
  expect(h.result.current.isLoaded).toBe(false);
  expect(h.result.current.scenarios).toEqual([]);
  expect(h.result.current.activeScenarioId).toBeNull();
  editAge(h, 55);
  expect(h.result.current.scenarios).toEqual([]);
  expect(putCalls()).toHaveLength(1);
  return { statusAfterTransition: h.result.current.saveStatus, lastSavedBefore: h.result.current.lastSaved };
}

describe('발송된 PUT Y가 readOnly/context generation 전환 뒤 늦게 도착', () => {
  test('늦은 성공: readOnly 세션의 saveStatus/lastSaved를 바꾸지 않고 재조회도 로컬 편집을 보존한다', async () => {
    const h = await setupLoadedOnly();
    const { statusAfterTransition, lastSavedBefore } = await sendPutThenTransitionToReadOnly(h);
    await act(async () => { h.putSettles[0].resolve(okPut()); });
    await act(async () => { await new Promise(r => setTimeout(r, 50)); });
    expect(h.result.current.saveStatus).toBe(statusAfterTransition);
    expect(h.result.current.saveStatus).not.toBe('success');
    expect(h.result.current.lastSaved).toBe(lastSavedBefore);
    // 이후 writable 재조회(서버는 X를 돌려준다고 가정)도 낡은 성공 기록으로
    // dirty 판정을 잃어 로컬 Y를 버리지 않는다.
    await act(async () => { h.getSettles[0].resolve(listResponse(false)); });
    await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
    expect(h.result.current.scenarios.find(s => s.id === 'existing-default')?.data.userProfile.currentAge).toBe(99);
    expect(h.result.current.saveStatus).not.toBe('success');
    expect(h.result.current.lastSaved).toBe(lastSavedBefore);
  }, 30000);

  test('늦은 HTTP 500: UI를 error로 바꾸지 않고 같은 세션 미확정 sticky로 재조회가 로컬 편집을 보존한다', async () => {
    const h = await setupLoadedOnly();
    const { statusAfterTransition, lastSavedBefore } = await sendPutThenTransitionToReadOnly(h);
    await act(async () => { h.putSettles[0].resolve(errPut(500)); });
    await act(async () => { await new Promise(r => setTimeout(r, 50)); });
    expect(h.result.current.saveStatus).toBe(statusAfterTransition);
    expect(h.result.current.saveStatus).not.toBe('error');
    expect(h.result.current.lastSaved).toBe(lastSavedBefore);
    await act(async () => { h.getSettles[0].resolve(listResponse(false)); });
    await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
    expect(h.result.current.scenarios.find(s => s.id === 'existing-default')?.data.userProfile.currentAge).toBe(99);
    expect(h.result.current.reloadPreservedScenarioIds).toContain('existing-default');
    expect(h.result.current.saveStatus).not.toBe('success');
  }, 30000);

  test('늦은 네트워크 예외: UI를 error로 바꾸지 않고 같은 세션 미확정 sticky로 재조회가 로컬 편집을 보존한다', async () => {
    const h = await setupLoadedOnly();
    const { statusAfterTransition, lastSavedBefore } = await sendPutThenTransitionToReadOnly(h);
    await act(async () => { h.putSettles[0].reject(new Error('network down')); });
    await act(async () => { await new Promise(r => setTimeout(r, 50)); });
    expect(h.result.current.saveStatus).toBe(statusAfterTransition);
    expect(h.result.current.saveStatus).not.toBe('error');
    expect(h.result.current.lastSaved).toBe(lastSavedBefore);
    await act(async () => { h.getSettles[0].resolve(listResponse(false)); });
    await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
    expect(h.result.current.scenarios.find(s => s.id === 'existing-default')?.data.userProfile.currentAge).toBe(99);
    expect(h.result.current.reloadPreservedScenarioIds).toContain('existing-default');
    expect(h.result.current.saveStatus).not.toBe('success');
  }, 30000);
});
