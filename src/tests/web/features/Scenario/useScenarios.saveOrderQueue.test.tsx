/**
 * per-scenario data PUT 직렬화 큐 전용 테스트.
 * 선행 PUT 응답 전에는 후행 PUT이 발송되지 않아야 하고, 순차 커밋으로
 * 서버 최종값이 화면 최신값과 같아야 한다. 선행이 5xx로 미확정이면
 * 후행 쓰기는 fail closed로 발송하지 않는다.
 * 이 큐는 단일 훅 인스턴스(한 탭) 내 순서만 보장한다. 다중 탭/다중
 * 기기 간 서버 순서 보장은 하지 않는다.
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
  return { ...hook, pendingPuts, editAge, waitForPut, serverAge: () => serverStore.get(SCENARIO_ID)?.userProfile.currentAge };
}

describe('per-scenario data PUT 직렬화', () => {
  test('선행 PUT 응답 전 후행 PUT 미발송, 순차 커밋 최종값은 최신 편집', async () => {
    const h = await setup();
    h.editAge(99);
    await h.waitForPut(1);
    h.editAge(88);
    // 후행 편집의 디바운스(1.5s)보다 충분히 기다려도 선행 응답 전에는
    // 두 번째 PUT이 나가지 않아야 한다.
    await act(async () => { await new Promise((r) => setTimeout(r, 2000)); });
    expect(h.pendingPuts).toHaveLength(1);
    await act(async () => { h.pendingPuts[0].commitOk(); });
    await h.waitForPut(2);
    expect(h.pendingPuts[1].payload.userProfile.currentAge).toBe(88);
    await act(async () => { h.pendingPuts[1].commitOk(); });
    await waitFor(() => expect(h.serverAge()).toBe(88));
    await waitFor(() => expect(h.result.current.saveStatus).toBe('success'));
  }, 30000);

  test('선행 PUT 5xx 미확정이면 후행 쓰기는 fail closed로 발송하지 않는다', async () => {
    const h = await setup();
    h.editAge(99);
    await h.waitForPut(1);
    await act(async () => { h.pendingPuts[0].respond(500); });
    await waitFor(() => expect(h.result.current.saveStatus).toBe('error'));
    h.editAge(88);
    await act(async () => { await new Promise((r) => setTimeout(r, 2000)); });
    expect(h.pendingPuts).toHaveLength(1);
    expect(h.serverAge()).toBe(30);
  }, 30000);
});
