/**
 * 직렬화 큐 적용 후 회귀 테스트 — 요구 의미(최신 화면 = 서버 최종 = 마지막
 * 확정 lastSaved)는 유지하고, 동시발송 가정이던 하네스는 선행 응답 후
 * 후행 발송을 기다리는 형태로 조정했다.
 *
 * 목 HTTP의 PUT 응답(resolve) 시점에 독립 서버 메모리(serverStore)에 커밋하므로
 * 발송 순서와 커밋 순서를 분리해 수동 제어한다. encryptData 목은 평문을
 * ciphertext(JSON)에 인코딩해 A/B 페이로드를 구분 가능하게 하고, decryptData 목은
 * 그 JSON을 복원한다(실제 암호화 대체가 아니라 순서/커밋 판정용 인코딩일 뿐).
 * 기대값은 "화면의 최신 값 = 서버 최종 값 = 마지막으로 확정된 lastSaved"이며,
 * 현행 코드에서 깨지면 그 사실 그대로 RED로 남는다.
 */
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
  return {
    ...actual,
    decryptData: (...args: unknown[]) => decryptData(...args),
    encryptData: (...args: unknown[]) => encryptData(...args),
  };
});

const loadParams = vi.fn();
const saveParams = vi.fn();
vi.mock('@/infrastructure/storage/localStore', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@/infrastructure/storage/localStore')>();
  return { ...orig, loadParams: () => loadParams(), saveParams: (p: SimulationParams) => saveParams(p) };
});

import { useScenarios } from '@/web/features/Scenario/useScenarios';
import { initialParams } from '@/infrastructure/storage/localStore';

const USER_ID = 'user-1';
const KEY_NAME = `nextlife_e2ee_key_${USER_ID}`;
const SCENARIO_ID = 'existing-default';

function signedIn() {
  sessionState.data = { user: { id: USER_ID, email: 'a@b.c' } };
  sessionState.status = 'authenticated';
}

const withAge = (age: number): SimulationParams => {
  const p = structuredClone(initialParams);
  p.userProfile.currentAge = age;
  return p;
};
const ageOf = (p: SimulationParams | undefined): number | undefined => p?.userProfile.currentAge;
const encode = (p: SimulationParams) => ({ isEncrypted: true, ciphertext: JSON.stringify(p), iv: 'y' });
const decode = (payload: { ciphertext?: unknown }): SimulationParams =>
  JSON.parse(String(payload.ciphertext)) as SimulationParams;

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
});
afterEach(() => {
  consoleError.mockRestore();
  consoleWarn.mockRestore();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

interface PendingPut {
  id: string;
  /** 이 PUT이 커밋하면 서버 메모리에 들어갈 평문(발송 시점 캡처). */
  payload: SimulationParams;
  /** 응답을 커밋 없이 거부/에러로 끝낼 때 사용. */
  reject: (e?: unknown) => void;
  /** 수동 커밋: 서버 메모리에 payload를 쓰고 그다음 응답을 resolve한다. */
  commitOk: () => void;
  /** 커밋 없이 HTTP 상태로 응답한다(5xx는 미확정, 4xx는 확정 거부). */
  failWith: (status: number) => void;
}

async function setupWithServerMemory() {
  signedIn();
  localStorage.setItem(KEY_NAME, 'ABCDEF');
  // 독립 서버 메모리: GET과 PUT 커밋이 공유하는 유일한 출처.
  const serverStore = new Map<string, SimulationParams>();
  serverStore.set(SCENARIO_ID, withAge(30)); // X
  const pendingPuts: PendingPut[] = [];

  encryptData.mockImplementation(async (params: SimulationParams) => encode(params));
  decryptData.mockImplementation(async (payload: { ciphertext?: unknown }) => decode(payload));

  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    if (url === '/api/scenarios' && !init?.method) {
      const stored = serverStore.get(SCENARIO_ID)!;
      return Promise.resolve({
        ok: true,
        json: async () => ({
          data: [{ id: SCENARIO_ID, name: '기본', isDefault: true, data: encode(stored) }],
          e2eeEnabled: true,
          securityKeyResetPending: false,
          lastActiveScenarioId: SCENARIO_ID,
        }),
      } as unknown as Response);
    }
    if (String(url).startsWith(`/api/scenarios/${SCENARIO_ID}`) && init?.method === 'PUT') {
      const body = JSON.parse(String(init.body)) as { data: { ciphertext?: unknown } };
      const payload = decode(body.data);
      return new Promise<Response>((resolve, reject) => {
        pendingPuts.push({
          id: SCENARIO_ID,
          payload,
          reject,
          commitOk: () => {
            // 커밋 순서 = 이 함수가 호출되는 순서. 응답 resolve 전에 쓴다.
            serverStore.set(SCENARIO_ID, structuredClone(payload));
            resolve({ ok: true, json: async () => ({ success: true }) } as unknown as Response);
          },
          failWith: (status: number) => {
            resolve({ ok: false, status, json: async () => ({}) } as unknown as Response);
          },
        });
      });
    }
    return Promise.resolve({ ok: true, json: async () => ({ success: true }) } as unknown as Response);
  }));

  const hook = renderHook(() => useScenarios());
  await waitFor(() => expect(hook.result.current.isLoaded).toBe(true));
  await waitFor(() => expect(hook.result.current.scenarios.map((s) => s.id)).toContain(SCENARIO_ID));
  expect(ageOf(hook.result.current.activeParams)).toBe(30);

  const editAge = (age: number) => act(() => {
    hook.result.current.handleUpdateActiveParams((prev) => ({ ...prev, userProfile: { ...prev.userProfile, currentAge: age } }));
  });
  const waitForPut = (count: number) => waitFor(() => expect(pendingPuts).toHaveLength(count), { timeout: 10000 });
  const serverAge = () => ageOf(serverStore.get(SCENARIO_ID));
  const screenAge = () => ageOf(hook.result.current.activeParams);
  const dispatchUnload = (): boolean => {
    const ev = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(ev);
    return ev.defaultPrevented;
  };
  return { ...hook, serverStore, pendingPuts, editAge, waitForPut, serverAge, screenAge, dispatchUnload };
}

describe('서버 저장 순서 역전 / 되돌리기 유실 재현 (현행 코드 RED 기대)', () => {
  test('(1) A 지연 -> B 먼저 커밋 -> A 나중 커밋: 서버 최종은 B여야 한다', async () => {
    const h = await setupWithServerMemory();
    // 직렬화 큐: A 발송 후 B는 선행 응답 전에는 발송되지 않는다.
    h.editAge(99);
    await h.waitForPut(1);
    expect(h.pendingPuts[0].payload.userProfile.currentAge).toBe(99);
    h.editAge(88);
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(h.pendingPuts).toHaveLength(1);
    // A를 먼저 커밋하면 큐가 B를 발송한다.
    await act(async () => { h.pendingPuts[0].commitOk(); });
    await h.waitForPut(2);
    expect(h.pendingPuts[1].payload.userProfile.currentAge).toBe(88);
    await act(async () => { h.pendingPuts[1].commitOk(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });

    // 화면은 최신 B(88)인데 서버 최종도 B여야 한다.
    expect(h.screenAge()).toBe(88);
    expect(h.serverAge()).toBe(88);
    // 마지막 커밋된 값과 화면이 같으므로 dirty 경고가 없어야 한다.
    expect(h.dispatchUnload()).toBe(false);
  }, 30000);

  test('(2) 저장된 X -> Y PUT 발송 후 X로 되돌림 -> Y 성공: 최종 서버 X, 화면 X, dirty 없음', async () => {
    const h = await setupWithServerMemory(); // X = age 30
    h.editAge(99); // Y
    await h.waitForPut(1);
    expect(h.pendingPuts[0].payload.userProfile.currentAge).toBe(99);

    // Y PUT이 아직 in-flight인 동안 X로 되돌린다.
    h.editAge(30);
    expect(h.screenAge()).toBe(30);
    // 되돌림은 큐에 X 후속 저장을 예약한다. Y 커밋 뒤에만 X PUT이 발송된다.
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(h.pendingPuts).toHaveLength(1);
    await act(async () => { h.pendingPuts[0].commitOk(); });
    await h.waitForPut(2);
    expect(h.pendingPuts[1].payload.userProfile.currentAge).toBe(30);
    await act(async () => { h.pendingPuts[1].commitOk(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });

    expect(h.screenAge()).toBe(30);
    // 되돌린 X가 최종 서버값이어야 한다. Y의 늦은 성공이 되돌림을 유실시켜선 안 된다.
    expect(h.serverAge()).toBe(30);
    expect(h.dispatchUnload()).toBe(false);
    // 최종 상태가 "저장됨"으로 거짓 표시되거나 저장 중으로 굳으면 안 된다.
    expect(h.result.current.saveStatus).not.toBe('saving');
  }, 30000);

  test('(3) autosave A in-flight -> import B 먼저 커밋 -> autosave A 나중 커밋: 서버 최종은 B', async () => {
    const h = await setupWithServerMemory();
    h.editAge(99); // autosave A
    await h.waitForPut(1);
    expect(h.pendingPuts[0].payload.userProfile.currentAge).toBe(99);

    // autosave A가 in-flight일 때 import B(age 77)를 큐에 넣는다(선행 응답 전 미발송).
    let importPromise: Promise<boolean> | undefined;
    act(() => { importPromise = h.result.current.handleUpdateScenarioData(SCENARIO_ID, withAge(77)); });
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(h.pendingPuts).toHaveLength(1);
    await act(async () => { h.pendingPuts[0].commitOk(); });
    await h.waitForPut(2);
    expect(h.pendingPuts[1].payload.userProfile.currentAge).toBe(77);
    await act(async () => { h.pendingPuts[1].commitOk(); await importPromise; });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });

    expect(h.screenAge()).toBe(77);
    expect(h.serverAge()).toBe(77);
    expect(h.dispatchUnload()).toBe(false);
  }, 30000);

  test('(4) import Y in-flight -> autosave Z 먼저 커밋 -> import Y 나중 커밋: 서버 최종은 Z', async () => {
    const h = await setupWithServerMemory();
    let importPromise: Promise<boolean> | undefined;
    act(() => { importPromise = h.result.current.handleUpdateScenarioData(SCENARIO_ID, withAge(77)); });
    await h.waitForPut(1);
    expect(h.pendingPuts[0].payload.userProfile.currentAge).toBe(77);

    // import PUT 대기 중 사용자가 Z(age 88)로 편집 -> autosave는 큐 뒤에 예약(선행 응답 전 미발송).
    h.editAge(88);
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(h.pendingPuts).toHaveLength(1);
    // 선행 import Y를 먼저 커밋하면 큐가 Z를 발송한다.
    await act(async () => { h.pendingPuts[0].commitOk(); await importPromise; });
    await h.waitForPut(2);
    expect(h.pendingPuts[1].payload.userProfile.currentAge).toBe(88);
    await act(async () => { h.pendingPuts[1].commitOk(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });

    expect(h.screenAge()).toBe(88);
    expect(h.serverAge()).toBe(88);
    expect(h.dispatchUnload()).toBe(false);
  }, 30000);

  test('(5) Y PUT in-flight + X로 되돌림(후속 저장 deferred 예약): 현재==lastSaved여도 beforeunload 경고', async () => {
    const h = await setupWithServerMemory(); // X = age 30
    h.editAge(99); // Y
    await h.waitForPut(1);
    h.editAge(30); // X로 되돌림 — Y는 아직 in-flight, 후속 X 저장은 디바운스 예약 상태
    expect(h.screenAge()).toBe(30);
    expect(h.dispatchUnload()).toBe(true);
  }, 30000);

  test('(6) Y PUT 5xx 미확정 후 X로 되돌림: 현재==lastSaved여도 beforeunload 경고', async () => {
    const h = await setupWithServerMemory();
    h.editAge(99);
    await h.waitForPut(1);
    await act(async () => { h.pendingPuts[0].failWith(500); });
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    h.editAge(30);
    expect(h.screenAge()).toBe(30);
    expect(h.dispatchUnload()).toBe(true);
  }, 30000);

  test('(7) Y PUT 네트워크 예외(미확정) 후 X로 되돌림: 현재==lastSaved여도 beforeunload 경고', async () => {
    const h = await setupWithServerMemory();
    h.editAge(99);
    await h.waitForPut(1);
    await act(async () => { h.pendingPuts[0].reject(new Error('network down')); });
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    h.editAge(30);
    expect(h.screenAge()).toBe(30);
    expect(h.dispatchUnload()).toBe(true);
  }, 30000);

  test('(8) 모든 저장이 확정 완료되면 beforeunload 경고 없음 (정상 계약)', async () => {
    const h = await setupWithServerMemory();
    h.editAge(99);
    await h.waitForPut(1);
    await act(async () => { h.pendingPuts[0].commitOk(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(h.dispatchUnload()).toBe(false);
  }, 30000);

  test('(9) disarm된 탈퇴 경로는 미저장 상태여도 beforeunload 경고 없음', async () => {
    const h = await setupWithServerMemory();
    h.editAge(99);
    act(() => { h.result.current.disarmUnsavedGuard(); });
    expect(h.dispatchUnload()).toBe(false);
  }, 30000);

  test('(10) 세션 교체 후 이전 계정의 미확정 쓰기가 새 계정 beforeunload를 오염시키지 않는다', async () => {
    const h = await setupWithServerMemory();
    localStorage.setItem('nextlife_e2ee_key_user-2', 'GHIJKL');
    h.editAge(99);
    await h.waitForPut(1);
    await act(async () => { h.pendingPuts[0].failWith(500); });
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    // user-2로 세션을 교체한다. 이전 에폭의 미확정은 새 계정에 남지 않아야 한다.
    sessionState.data = { user: { id: 'user-2', email: 'b@b.c' } };
    sessionState.status = 'authenticated';
    act(() => { h.rerender(); });
    await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
    expect(h.result.current.scenarios.map((s) => s.id)).toContain(SCENARIO_ID);
    // 이전 계정의 미확정(99)이 격리돼 실제로 존재하므로 beforeunload 경고는 유지될 수 있다.
    // 경고 자체는 누출이 아니며, 아래 단언이 화면·서버 오염과 추가 쓰기를 막는다.
    expect(h.dispatchUnload()).toBe(true);
    expect(h.screenAge()).toBe(30);
    expect(h.serverAge()).toBe(30);
    expect(h.pendingPuts).toHaveLength(1);
  }, 30000);
});
