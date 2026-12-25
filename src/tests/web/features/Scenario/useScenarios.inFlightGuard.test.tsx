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
function signedIn() { sessionState.data = { user: { id: USER_ID, email: 'a@b.c' } }; sessionState.status = 'authenticated'; }
const fetchCalls = () => (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls as Array<[string, RequestInit | undefined]>;
const getCalls = () => fetchCalls().filter(([url, init]) => url === '/api/scenarios' && !init?.method);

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

type PutSettle = { resolve: (v: Response) => void; reject: (e?: unknown) => void };
const okPut = () => ({ ok: true, json: async () => ({ success: true }) } as unknown as Response);
const errPut = (status: number) => ({ ok: false, status, json: async () => ({}) } as unknown as Response);

// 기존 시나리오 로드 + 지연 409 POST로 conflictDraft를 만들고, 이후 모든 data PUT을 deferred로 둔다.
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
    if (url === '/api/scenarios' && init?.method === 'POST') return new Promise<Response>(resolve => { resolvePost = resolve; });
    if (url === '/api/scenarios') return Promise.resolve({ ok: true, json: async () => ({ data: [{ id: 'existing-default', name: '기존 기본', isDefault: true, data: encrypted }], e2eeEnabled: true, securityKeyResetPending: false }) } as unknown as Response);
    if (String(url).startsWith('/api/scenarios/') && init?.method === 'PUT') return new Promise<Response>((resolve, reject) => { putSettles.push({ resolve, reject }); });
    return Promise.resolve({ ok: true, json: async () => ({ success: true }) } as unknown as Response);
  }));
  const hook = renderHook(() => useScenarios());
  await waitFor(() => expect(hook.result.current.isLoaded).toBe(true));
  await waitFor(() => expect(hook.result.current.scenarios.map(s => s.id)).toContain('existing-default'));
  const distinctive: SimulationParams = structuredClone(initialParams);
  distinctive.userProfile.currentAge = 44;
  let pending: Promise<unknown> = Promise.resolve();
  act(() => { pending = hook.result.current.handleCreateScenario('기본 시나리오', distinctive, true); });
  await waitFor(() => expect(resolvePost).toBeDefined());
  await act(async () => {
    resolvePost({ ok: false, status: 409, json: async () => ({ error: '기본 시나리오가 이미 있습니다.', code: 'DEFAULT_SCENARIO_EXISTS' }) } as unknown as Response);
    await pending;
  });
  expect(hook.result.current.conflictDraft).not.toBeNull();
  return { ...hook, putSettles };
}

async function expectDiscardBlocked(result: ReturnType<typeof useScenarios>) {
  const draft = result.conflictDraft!;
  const getsBefore = getCalls().length;
  act(() => { result.handleDiscardConflictDraft(); });
  act(() => { result.handleRetryLoadWithConfirmation(true, draft); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
  expect(getCalls()).toHaveLength(getsBefore);
  expect(result.conflictDraft?.params).toBe(draft.params);
}

const sleep = async (ms: number) => {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
};
// 디바운스(1500ms)보다 길게 기다려 "아직 타이머 전"이 아니라 큐/미확정으로 막혔음을 증명한다.
const sleepPastDebounce = () => sleep(1700);

describe('in-flight data PUT guard: per-request tokens, sticky unconfirmed', () => {
  test('직렬화: A 진행 중 B는 디바운스 후에도 발송되지 않고, A 성공 뒤에만 B가 나가며 B 완료 후 해제', async () => {
    const { result, putSettles } = await setupConflictWithLoaded();
    const savedA = structuredClone(result.current.scenarios.find(s => s.id === 'existing-default')!.data);
    act(() => { result.current.handleUpdateActiveParams(prev => ({ ...prev, userProfile: { ...prev.userProfile, currentAge: 99 } })); });
    await waitFor(() => expect(putSettles).toHaveLength(1), { timeout: 10000 });
    act(() => { result.current.handleUpdateActiveParams(prev => ({ ...prev, userProfile: { ...prev.userProfile, currentAge: 88 } })); });
    await sleepPastDebounce();
    // 직렬화 큐: 선행 PUT 종료 전에는 후행 PUT을 발송하지 않는다(동시 발송 가정 폐기).
    expect(putSettles).toHaveLength(1);
    expect(result.current.conflictReloadBlockedByInFlightSave).toBe(true);
    await expectDiscardBlocked(result.current);
    // 안전한 확정(성공) 뒤에만 큐가 다음 요청을 발송한다.
    await act(async () => { putSettles[0].resolve(okPut()); });
    await waitFor(() => expect(putSettles).toHaveLength(2), { timeout: 10000 });
    expect(result.current.conflictReloadBlockedByInFlightSave).toBe(true);
    await expectDiscardBlocked(result.current);
    await act(async () => { putSettles[1].resolve(okPut()); });
    await waitFor(() => expect(result.current.conflictReloadBlockedByInFlightSave).toBe(false));
    expect(result.current.scenarios.find(s => s.id === 'existing-default')?.data).toEqual({ ...savedA, userProfile: { ...savedA.userProfile, currentAge: 88 } });
  }, 30000);

  test('A 네트워크 예외(미확정) 후 후행 B는 발송되지 않고 락이 유지된다', async () => {
    const { result, putSettles } = await setupConflictWithLoaded();
    const savedA = structuredClone(result.current.scenarios.find(s => s.id === 'existing-default')!.data);
    act(() => { result.current.handleUpdateActiveParams(prev => ({ ...prev, userProfile: { ...prev.userProfile, currentAge: 99 } })); });
    await waitFor(() => expect(putSettles).toHaveLength(1), { timeout: 10000 });
    act(() => { result.current.handleUpdateActiveParams(() => structuredClone(savedA)); });
    await act(async () => { putSettles[0].reject(new Error('network down')); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(result.current.conflictReloadBlockedByInFlightSave).toBe(true);
    act(() => { result.current.handleUpdateActiveParams(prev => ({ ...prev, userProfile: { ...prev.userProfile, currentAge: 77 } })); });
    await sleepPastDebounce();
    // 선행 미확정: 후행 쓰기는 큐에서 발송되지 않고, 락도 해제되지 않는다.
    expect(putSettles).toHaveLength(1);
    expect(result.current.conflictReloadBlockedByInFlightSave).toBe(true);
    await expectDiscardBlocked(result.current);
  }, 30000);

  test('A 네트워크 예외 후 후행 B도 발송되지 않는다(미확정 sticky)', async () => {
    const { result, putSettles } = await setupConflictWithLoaded();
    const savedA = structuredClone(result.current.scenarios.find(s => s.id === 'existing-default')!.data);
    act(() => { result.current.handleUpdateActiveParams(prev => ({ ...prev, userProfile: { ...prev.userProfile, currentAge: 99 } })); });
    await waitFor(() => expect(putSettles).toHaveLength(1), { timeout: 10000 });
    act(() => { result.current.handleUpdateActiveParams(() => structuredClone(savedA)); });
    await act(async () => { putSettles[0].reject(new Error('network down')); });
    act(() => { result.current.handleUpdateActiveParams(prev => ({ ...prev, userProfile: { ...prev.userProfile, currentAge: 77 } })); });
    await sleepPastDebounce();
    expect(putSettles).toHaveLength(1);
    expect(result.current.conflictReloadBlockedByInFlightSave).toBe(true);
    await expectDiscardBlocked(result.current);
  }, 30000);

  test('HTTP 500은 미확정이다: 후행 B는 발송되지 않고 락이 유지된다', async () => {
    const { result, putSettles } = await setupConflictWithLoaded();
    const savedA = structuredClone(result.current.scenarios.find(s => s.id === 'existing-default')!.data);
    act(() => { result.current.handleUpdateActiveParams(prev => ({ ...prev, userProfile: { ...prev.userProfile, currentAge: 99 } })); });
    await waitFor(() => expect(putSettles).toHaveLength(1), { timeout: 10000 });
    act(() => { result.current.handleUpdateActiveParams(() => structuredClone(savedA)); });
    await act(async () => { putSettles[0].resolve(errPut(500)); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(result.current.conflictReloadBlockedByInFlightSave).toBe(true);
    act(() => { result.current.handleUpdateActiveParams(prev => ({ ...prev, userProfile: { ...prev.userProfile, currentAge: 77 } })); });
    await sleepPastDebounce();
    // 5xx는 commit 이후 실패일 수 있어 미확정 — 4xx 확정 거부가 아니다.
    expect(putSettles).toHaveLength(1);
    expect(result.current.conflictReloadBlockedByInFlightSave).toBe(true);
    await expectDiscardBlocked(result.current);
  }, 30000);

  test('예약 취소: B 예약이 취소돼도 진행 중인 A와 후속 되돌림 예약이 남으면 락 유지, 후속 완료 후 해제', async () => {
    const { result, putSettles } = await setupConflictWithLoaded();
    const savedA = structuredClone(result.current.scenarios.find(s => s.id === 'existing-default')!.data);
    act(() => { result.current.handleUpdateActiveParams(prev => ({ ...prev, userProfile: { ...prev.userProfile, currentAge: 99 } })); });
    await waitFor(() => expect(putSettles).toHaveLength(1), { timeout: 10000 });
    // B 편집으로 예약이 생겼다가 저장값으로 되돌리면 B 예약만 취소된다. PUT이 나가기 전이다.
    act(() => { result.current.handleUpdateActiveParams(prev => ({ ...prev, userProfile: { ...prev.userProfile, currentAge: 88 } })); });
    act(() => { result.current.handleUpdateActiveParams(() => structuredClone(savedA)); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(putSettles).toHaveLength(1);
    expect(result.current.conflictReloadBlockedByInFlightSave).toBe(true);
    // A 성공만으로는 해제되지 않는다: 되돌림 후속 예약이 아직 남아 있어 락을 유지한다.
    await act(async () => { putSettles[0].resolve(okPut()); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(putSettles).toHaveLength(1);
    expect(result.current.conflictReloadBlockedByInFlightSave).toBe(true);
    // 후속 되돌림 PUT이 디바운스 후 발송되고, 그것이 확정 성공한 뒤에만 해제된다.
    await waitFor(() => expect(putSettles).toHaveLength(2), { timeout: 10000 });
    expect(result.current.conflictReloadBlockedByInFlightSave).toBe(true);
    await act(async () => { putSettles[1].resolve(okPut()); });
    await waitFor(() => expect(result.current.conflictReloadBlockedByInFlightSave).toBe(false));
    expect(result.current.scenarios.find(s => s.id === 'existing-default')?.data).toEqual(savedA);
  }, 30000);

  test('계정 전환: 늦은 PUT 완료가 새 계정을 오염시키지 않고, 전환 전 핸들러의 폐기·GET은 차단된다', async () => {
    const { result, rerender, putSettles } = await setupConflictWithLoaded();
    const oldDiscard = result.current.handleDiscardConflictDraft;
    const oldConfirmed = result.current.handleRetryLoadWithConfirmation;
    const oldDraft = result.current.conflictDraft!;
    act(() => { result.current.handleUpdateActiveParams(prev => ({ ...prev, userProfile: { ...prev.userProfile, currentAge: 99 } })); });
    await waitFor(() => expect(putSettles).toHaveLength(1), { timeout: 10000 });
    sessionState.data = { user: { id: 'user-2' } };
    rerender();
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    const getsBefore = getCalls().length;
    act(() => { oldDiscard(); });
    act(() => { oldConfirmed(true, oldDraft); });
    await act(async () => { putSettles[0].resolve(okPut()); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(getCalls()).toHaveLength(getsBefore);
    expect(result.current.conflictDraft).toBeNull();
    expect(result.current.saveStatus).not.toBe('success');
    expect(result.current.conflictReloadBlockedByInFlightSave).toBe(false);
  }, 30000);

  test('계정 전환: 미확정 PUT의 늦은 네트워크 예외가 새 계정의 차단 표시를 만들지 않는다', async () => {
    const { result, rerender, putSettles } = await setupConflictWithLoaded();
    act(() => { result.current.handleUpdateActiveParams(prev => ({ ...prev, userProfile: { ...prev.userProfile, currentAge: 99 } })); });
    await waitFor(() => expect(putSettles).toHaveLength(1), { timeout: 10000 });
    sessionState.data = { user: { id: 'user-2' } };
    rerender();
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    await act(async () => { putSettles[0].reject(new Error('network down')); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(result.current.conflictReloadBlockedByInFlightSave).toBe(false);
    expect(result.current.conflictDraft).toBeNull();
  }, 30000);
});
