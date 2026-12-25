import { describe, test, expect, vi, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import type { SimulationParams } from '@/core/entities/types';

const sessionState: { data: { user: { id: string } }; status: string } = { data: { user: { id: 'user-1' } }, status: 'authenticated' };
vi.mock('next-auth/react', () => ({ useSession: () => sessionState, signOut: vi.fn() }));

const decryptSettles: Array<{ resolve: (v: SimulationParams) => void }> = [];
const deferDecryptAges = new Set<number>();
vi.mock('@/core/utils/crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/core/utils/crypto')>();
  return {
    ...actual,
    encryptData: async (p: SimulationParams) => ({ isEncrypted: true, ciphertext: JSON.stringify(p), iv: 'y' }),
    decryptData: async (p: { ciphertext: string }) => {
      const decoded = JSON.parse(p.ciphertext) as SimulationParams;
      if (deferDecryptAges.has(decoded.userProfile.currentAge)) {
        return new Promise<SimulationParams>(resolve => { decryptSettles.push({ resolve: () => resolve(decoded) }); });
      }
      return decoded;
    },
  };
});
import { useScenarios } from '@/web/features/Scenario/useScenarios';
import { initialParams } from '@/infrastructure/storage/localStore';

const withAge = (age: number) => { const p = structuredClone(initialParams); p.userProfile.currentAge = age; return p; };
const encode = (p: SimulationParams) => ({ isEncrypted: true, ciphertext: JSON.stringify(p), iv: 'y' });

type Settle = { resolve: (v: unknown) => void; reject: (e?: unknown) => void };
const okPut = () => ({ ok: true, json: async () => ({ success: true }) } as unknown as Response);
const errPut = (status: number) => ({ ok: false, status, json: async () => ({}) } as unknown as Response);

afterEach(() => {
  vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear();
  decryptSettles.length = 0; deferDecryptAges.clear();
  sessionState.data = { user: { id: 'user-1' } }; sessionState.status = 'authenticated';
});

async function setup() {
  localStorage.clear();
  localStorage.setItem('nextlife_e2ee_key_user-1', 'ABCDEF');
  const store = new Map<string, SimulationParams>([['A', withAge(30)], ['B', withAge(40)]]);
  const putSettles: Settle[] = [];
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    if (url === '/api/scenarios' && !init?.method) {
      return Promise.resolve({ ok: true, json: async () => ({
        data: [...store].map(([id, data]) => ({ id, name: id, isDefault: id === 'A', data: encode(data) })),
        e2eeEnabled: true, securityKeyResetPending: false, lastActiveScenarioId: 'A',
      }) } as unknown as Response);
    }
    if (String(url).startsWith('/api/scenarios/') && init?.method === 'PUT') {
      return new Promise<Response>((resolve, reject) => { putSettles.push({ resolve: resolve as Settle['resolve'], reject }); });
    }
    return Promise.resolve({ ok: true, json: async () => ({ success: true }) } as unknown as Response);
  });
  vi.stubGlobal('fetch', fetchMock);
  const h = renderHook(() => useScenarios());
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  await waitFor(() => expect(h.result.current.scenarios).toHaveLength(2));
  vi.useFakeTimers();
  const unload = () => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; };
  const editA = (age: number) => act(() => { h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: age } })); });
  return { h, store, putSettles, fetchMock, unload, editA };
}

async function flush() { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); }

describe('decryptAll 조기 lastSaved 기록', () => {
  test('(2) writable 편집 수락 후 B 복호화 지연 중 최종 보존이 lastSaved를 서버 Z로 덮지 않는다', async () => {
    const { h, store, unload, editA } = await setup();
    // 1) 먼저 writable 세션에서 편집이 실제로 수락되는지 증명한다.
    //    로딩 중 편집은 게이트에서 거부되는 것이 맞으므로, 보존의 근거가 되는
    //    dirty 편집은 재조회 전에 커밋돼 있어야 한다.
    expect(h.result.current.readOnly).toBe(false);
    expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(30);
    editA(99);
    expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(99);
    expect(unload()).toBe(true);

    store.set('A', withAge(50)); // 서버 Z
    store.set('B', withAge(41));
    deferDecryptAges.add(41); // B만 지연
    act(() => { h.result.current.handleRetryLoad(); });
    // A 복호화는 즉시 끝나 행별 dirty 캡처가 먼저 도는 구간이다.
    await flush();
    expect(decryptSettles).toHaveLength(1);
    // 복호화 지연 중(로딩 중) 편집은 게이트에서 거부된다: 커밋된 99가 유지되고
    // 되돌림(30)은 들어가지 않는다. 게이트를 약화하지 않는 것이 이 테스트의 전제다.
    editA(30);
    expect(h.result.current.scenarios).toHaveLength(0); // 로딩 중 목록 숨김
    await act(async () => { decryptSettles[0].resolve(withAge(41)); });
    await flush();
    expect(h.result.current.isLoaded).toBe(true);
    expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(99);
    expect(h.result.current.reloadPreservedScenarioIds).toContain('A');
    expect(unload()).toBe(true);

    // 오염되지 않은 lastSaved(30)라면, 다시 writable이 된 뒤 30으로 되돌린 값은
    // clean으로 취급돼 서버 새값 31을 적용한다. lastSaved가 서버 Z(50)로 덮였었다면
    // 30은 dirty로 오판돼 보존되고 31이 적용되지 않는다.
    editA(30);
    expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(30);
    store.set('A', withAge(31));
    deferDecryptAges.clear();
    act(() => { h.result.current.handleRetryLoad(); });
    await flush();
    expect(h.result.current.isLoaded).toBe(true);
    expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(31);
    expect(h.result.current.reloadPreservedScenarioIds).not.toContain('A');
    expect(unload()).toBe(false);
    h.unmount();
  });

  test('(1) PUT이 미확정(500)으로 끝난 뒤 GET이 옛 PUT의 늦은 커밋 Y를 반환해도 sticky 잠금을 해제하지 않고 새 PUT을 금지한다', async () => {
    const { h, store, putSettles, unload, editA } = await setup();
    editA(99); // PUT Y(99)
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(putSettles).toHaveLength(1); // PUT Y 진행 중
    editA(30); // 되돌림: 후속 PUT 예약(디바운스 미경과)
    store.set('A', withAge(50)); // GET은 서버의 오래된/다른 스냅샷 Z를 반환
    store.set('B', withAge(41));
    deferDecryptAges.add(41);
    act(() => { h.result.current.handleRetryLoad(); });
    await flush();
    expect(decryptSettles).toHaveLength(1);
    expect(unload()).toBe(true); // PUT 진행 중이면 이탈 경고 유지
    // 응답이 먼저 도착했고, PUT은 늦게 미확정(500)으로 끝난다.
    await act(async () => { putSettles[0].resolve(errPut(500)); });
    await flush();
    expect(unload()).toBe(true);
    await act(async () => { decryptSettles[0].resolve(withAge(41)); });
    await flush();
    expect(h.result.current.isLoaded).toBe(true);
    expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(30);
    expect(h.result.current.reloadPreservedScenarioIds).toContain('A');

    // 500에도 불구하고 옛 PUT이 서버에서 뒤늦게 커밋해 Y(99)가 된다.
    // GET은 결과 확정 증거가 아니므로 이 Y 반환으로 미확정 잠금을 풀 수 없다.
    store.set('A', withAge(99));
    deferDecryptAges.clear();
    act(() => { h.result.current.handleRetryLoad(); });
    await flush();
    expect(h.result.current.isLoaded).toBe(true);
    // 늦은 커밋 Y가 로컬 되돌림값(30)을 덮지 않고, 보존·이탈 경고가 유지된다.
    expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(30);
    expect(h.result.current.reloadPreservedScenarioIds).toContain('A');
    expect(unload()).toBe(true);
    // sticky 미확정이므로 새 편집도 PUT으로 나가지 않는다.
    editA(77);
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(putSettles).toHaveLength(1);
    expect(unload()).toBe(true);
    h.unmount();
  });

  test('(3) 독립 서버 mock: PUT Y 응답 유실→GET X→옛 PUT 뒤늦게 커밋 Y→새 PUT/초안 재조회 해소 금지', async () => {
    const { h, store, putSettles, unload, editA, fetchMock } = await setup();
    const getCount = () => fetchMock.mock.calls.filter(([url, init]) => url === '/api/scenarios' && !init?.method).length;
    const flushMany = async () => { await act(async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); }); };
    editA(99); // PUT Y(99)
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(putSettles).toHaveLength(1);
    // 응답 유실 전에 먼저 온 GET은 아직 커밋 전 스냅샷 X(30)를 반환한다.
    store.set('A', withAge(30));
    act(() => { h.result.current.handleRetryLoad(); });
    await flushMany();
    expect(getCount()).toBe(2);
    expect(h.result.current.isLoaded).toBe(true);
    expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(99);
    expect(h.result.current.reloadPreservedScenarioIds).toContain('A');
    // PUT Y의 응답이 유실된다(네트워크 예외) — 서버 커밋 여부는 알 수 없다.
    await act(async () => { putSettles[0].reject(new Error('response lost')); });
    await flushMany();
    expect(unload()).toBe(true);
    // 그 뒤 옛 PUT이 서버에서 뒤늦게 커밋해 Y(99)가 된다.
    store.set('A', withAge(99));
    // 로컬은 X(30)로 되돌려 둔다 — 늦은 커밋 Y와 다르면 GET이 clean으로 덮지 못해야 한다.
    editA(30);
    // 재조회 GET이 Y를 반환해도 미확정 토큰을 지우거나 clean으로 확정할 수 없다.
    act(() => { h.result.current.handleRetryLoad(); });
    await flushMany();
    expect(getCount()).toBe(3);
    expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(30);
    expect(h.result.current.reloadPreservedScenarioIds).toContain('A');
    expect(unload()).toBe(true);
    // 새 PUT은 금지된다(초안 재조회로 잠금이 풀린 것으로 보지 않는다).
    editA(77);
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(putSettles).toHaveLength(1);
    expect(unload()).toBe(true);
    h.unmount();
  });
});
