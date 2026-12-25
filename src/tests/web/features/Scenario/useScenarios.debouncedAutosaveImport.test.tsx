/**
 * 디바운스 예약 autosave가 import보다 먼저 시작된 경우의 순서 보장.
 * 편집으로 예약만 해 둔 뒤 타이머 만료 전에 같은 시나리오 import가 큐에
 * 먼저 들어가면, 오래된 예약 autosave가 import 뒤에 발송돼 최신 import를
 * 덮어쓰지 않아야 한다. 실제 훅 + 목 서버 독립 data + deferred PUT +
 * 실제 타이머(1.5s 디바운스)를 쓴다.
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
  vi.spyOn(window, 'alert').mockImplementation(() => {});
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
  payload: SimulationParams;
  commitOk: () => void;
  respond: (status: number) => void;
}

async function setup() {
  signedIn();
  localStorage.setItem(KEY_NAME, 'ABCDEF');
  const serverStore = new Map<string, SimulationParams>();
  serverStore.set(SCENARIO_ID, withAge(30));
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
          e2eeEnabled: true, securityKeyResetPending: false, lastActiveScenarioId: SCENARIO_ID,
        }),
      } as unknown as Response);
    }
    if (String(url).startsWith(`/api/scenarios/${SCENARIO_ID}`) && init?.method === 'PUT') {
      const body = JSON.parse(String(init.body)) as { data: { ciphertext?: unknown } };
      const payload = decode(body.data);
      return new Promise<Response>((resolve) => {
        pendingPuts.push({
          payload,
          commitOk: () => {
            serverStore.set(SCENARIO_ID, structuredClone(payload));
            resolve({ ok: true, json: async () => ({ success: true }) } as unknown as Response);
          },
          respond: (status: number) => {
            resolve({ ok: status >= 200 && status < 300, status, json: async () => ({ success: status < 300 }) } as unknown as Response);
          },
        });
      });
    }
    return Promise.resolve({ ok: true, json: async () => ({ success: true }) } as unknown as Response);
  }));
  const hook = renderHook(() => useScenarios());
  await waitFor(() => expect(hook.result.current.isLoaded).toBe(true));
  await waitFor(() => expect(hook.result.current.scenarios.map((s) => s.id)).toContain(SCENARIO_ID));
  const editAge = (age: number) => act(() => {
    hook.result.current.handleUpdateActiveParams((prev) => ({ ...prev, userProfile: { ...prev.userProfile, currentAge: age } }));
  });
  const waitForPut = (count: number) => waitFor(() => expect(pendingPuts).toHaveLength(count), { timeout: 10000 });
  const sleep = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
  const dispatchUnload = (): boolean => {
    const ev = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(ev);
    return ev.defaultPrevented;
  };
  return {
    ...hook, pendingPuts, editAge, waitForPut, sleep, dispatchUnload,
    serverAge: () => serverStore.get(SCENARIO_ID)?.userProfile.currentAge,
    screenAge: () => hook.result.current.activeParams.userProfile.currentAge,
  };
}

describe('디바운스 예약 autosave vs import', () => {
  test('예약 후 import가 먼저 큐 진입: 타이머 만료해도 오래된 autosave는 발송되지 않고 import가 최종값', async () => {
    const h = await setup();
    h.editAge(99); // autosave 예약만(타이머 1.5s)
    let importPromise: Promise<boolean> | undefined;
    act(() => { importPromise = h.result.current.handleUpdateScenarioData(SCENARIO_ID, withAge(77)); });
    await h.waitForPut(1); // import PUT이 deferred로 대기 중
    expect(h.pendingPuts[0].payload.userProfile.currentAge).toBe(77);
    // 타이머가 만료될 만큼 기다려도 오래된 예약은 import 뒤에 들어가지 않는다.
    await h.sleep(1800);
    expect(h.pendingPuts).toHaveLength(1);
    await act(async () => { h.pendingPuts[0].commitOk(); await importPromise; });
    await h.sleep(100);
    expect(h.pendingPuts).toHaveLength(1);
    expect(h.screenAge()).toBe(77);
    expect(h.serverAge()).toBe(77);
    expect(h.dispatchUnload()).toBe(false);
  }, 30000);

  test('import가 확정 거부되면 예약된 편집(99)이 보존돼 나중 발송된다', async () => {
    const h = await setup();
    h.editAge(99);
    let importPromise: Promise<boolean> | undefined;
    act(() => { importPromise = h.result.current.handleUpdateScenarioData(SCENARIO_ID, withAge(77)); });
    await h.waitForPut(1);
    await h.sleep(1800); // 타이머 만료: 예약 autosave가 큐 뒤에 대기
    await act(async () => { h.pendingPuts[0].respond(400); await importPromise; });
    await h.waitForPut(2);
    expect(h.pendingPuts[1].payload.userProfile.currentAge).toBe(99);
    await act(async () => { h.pendingPuts[1].commitOk(); });
    await waitFor(() => expect(h.serverAge()).toBe(99));
    expect(h.screenAge()).toBe(99);
  }, 30000);

  test('import 성공 후 새 편집은 보존돼 그다음에 저장된다', async () => {
    const h = await setup();
    h.editAge(99);
    let importPromise: Promise<boolean> | undefined;
    act(() => { importPromise = h.result.current.handleUpdateScenarioData(SCENARIO_ID, withAge(77)); });
    await h.waitForPut(1);
    await h.sleep(1800);
    await act(async () => { h.pendingPuts[0].commitOk(); await importPromise; });
    await waitFor(() => expect(h.screenAge()).toBe(77));
    h.editAge(88);
    await h.waitForPut(2);
    expect(h.pendingPuts[1].payload.userProfile.currentAge).toBe(88);
    await act(async () => { h.pendingPuts[1].commitOk(); });
    await waitFor(() => expect(h.serverAge()).toBe(88));
    expect(h.screenAge()).toBe(88);
  }, 30000);
});
