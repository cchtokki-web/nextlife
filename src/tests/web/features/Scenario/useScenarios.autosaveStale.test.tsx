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

async function setupLoadedOnly() {
  signedIn();
  localStorage.setItem(KEY_NAME, 'ABCDEF');
  localStorage.setItem('nextlife_e2ee_key_user-2', 'GHIJKL');
  encryptData.mockResolvedValue(encrypted);
  decryptData.mockResolvedValue(initialParams);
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

const editAge = (h: Awaited<ReturnType<typeof setupLoadedOnly>>, age: number) => {
  act(() => { h.result.current.handleUpdateActiveParams(prev => ({ ...prev, userProfile: { ...prev.userProfile, currentAge: age } })); });
};

describe('자동저장 stale 경계: encrypt 대기·발송 후 세션 전환', () => {
  test('암호화 대기 중 A→B→A 뒤에는 PUT도 저장 스냅샷 변경도 없다 (편집은 로컬에 보존)', async () => {
    const h = await setupLoadedOnly();
    const lastSavedBefore = h.result.current.lastSaved;
    h.deferEncrypt();
    editAge(h, 99);
    await waitFor(() => expect(h.encryptSettles).toHaveLength(1), { timeout: 10000 });
    signedIn('user-2'); h.rerender();
    await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
    signedIn('user-1'); h.rerender();
    await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
    await act(async () => { h.encryptSettles[0].resolve(encrypted); });
    await act(async () => { await new Promise(r => setTimeout(r, 50)); });
    expect(putCalls()).toHaveLength(0);
    expect(h.result.current.saveStatus).not.toBe('success');
    expect(h.result.current.lastSaved).toBe(lastSavedBefore);
    // 낡은 저장이 새 세션 데이터를 덮지 않는다. (A 재로드는 서버 값으로 되돌리는
    // 기존 로드 동작이며, 자동저장이 그 위에 99를 쓰지 않음을 검증한다.)
    expect(h.result.current.scenarios.find(s => s.id === 'existing-default')?.data.userProfile.currentAge).toBe(initialParams.userProfile.currentAge);
    expect(h.result.current.conflictReloadBlockedByInFlightSave).toBe(false);
  }, 30000);

  test('암호화 대기 중 readOnly(pending) 전이 뒤에는 PUT도 저장 스냅샷 변경도 없다', async () => {
    const h = await setupLoadedOnly();
    const lastSavedBefore = h.result.current.lastSaved;
    h.deferEncrypt();
    editAge(h, 99);
    await waitFor(() => expect(h.encryptSettles).toHaveLength(1), { timeout: 10000 });
    h.setPending(true);
    act(() => { h.result.current.handleRetryLoadWithConfirmation(true); });
    await waitFor(() => expect(h.result.current.readOnly).toBe(true));
    await act(async () => { h.encryptSettles[0].resolve(encrypted); });
    await act(async () => { await new Promise(r => setTimeout(r, 50)); });
    expect(putCalls()).toHaveLength(0);
    expect(h.result.current.saveStatus).not.toBe('success');
    expect(h.result.current.lastSaved).toBe(lastSavedBefore);
  }, 30000);

  test('암호화 대기 중 언마운트 뒤에는 PUT이 나가지 않는다', async () => {
    const h = await setupLoadedOnly();
    h.deferEncrypt();
    editAge(h, 99);
    await waitFor(() => expect(h.encryptSettles).toHaveLength(1), { timeout: 10000 });
    h.unmount();
    await act(async () => { h.encryptSettles[0].resolve(encrypted); });
    await act(async () => { await new Promise(r => setTimeout(r, 50)); });
    expect(putCalls()).toHaveLength(0);
  }, 30000);

  test('PUT 발송 후 readOnly 전이 뒤에는 성공 응답이 다른 세션 UI에 적용되지 않는다', async () => {
    const h = await setupLoadedOnly();
    const lastSavedBefore = h.result.current.lastSaved;
    editAge(h, 99);
    await waitFor(() => expect(putCalls()).toHaveLength(1), { timeout: 10000 });
    h.setPending(true);
    act(() => { h.result.current.handleRetryLoadWithConfirmation(true); });
    await waitFor(() => expect(h.result.current.readOnly).toBe(true));
    await act(async () => { h.putSettles[0].resolve(okPut()); });
    await act(async () => { await new Promise(r => setTimeout(r, 50)); });
    // 서버 side effect 자체는 이미 발송됐으므로 취소 불가 — UI 적용만 막는다.
    expect(h.result.current.saveStatus).not.toBe('success');
    expect(h.result.current.lastSaved).toBe(lastSavedBefore);
  }, 30000);

  test('정상 자동저장: 암호화·PUT 성공 시에만 success와 lastSaved가 갱신된다', async () => {
    const h = await setupLoadedOnly();
    editAge(h, 99);
    await waitFor(() => expect(putCalls()).toHaveLength(1), { timeout: 10000 });
    await act(async () => { h.putSettles[0].resolve(okPut()); });
    await waitFor(() => expect(h.result.current.saveStatus).toBe('success'));
    expect(h.result.current.lastSaved).not.toBeNull();
  }, 30000);
});
