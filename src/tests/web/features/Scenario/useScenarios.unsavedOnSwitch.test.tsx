import { test, expect, vi, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import type { SimulationParams } from '@/core/entities/types';
const sessionState = { data: { user: { id: 'user-1' } }, status: 'authenticated' };
vi.mock('next-auth/react', () => ({ useSession: () => sessionState, signOut: vi.fn() }));
vi.mock('@/core/utils/crypto', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/core/utils/crypto')>()),
  encryptData: async (p: SimulationParams) => encode(p),
  decryptData: async (p: { ciphertext: string }) => decode(p),
}));
import { useScenarios } from '@/web/features/Scenario/useScenarios';
import { initialParams } from '@/infrastructure/storage/localStore';
const withAge = (age: number) => { const p = structuredClone(initialParams); p.userProfile.currentAge = age; return p; };
const encode = (p: SimulationParams) => ({ isEncrypted: true, ciphertext: JSON.stringify(p), iv: 'y' });
const decode = (p: { ciphertext: string }): SimulationParams => JSON.parse(p.ciphertext);
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear(); });
async function setup() {
  localStorage.clear(); localStorage.setItem('nextlife_e2ee_key_user-1', 'ABCDEF');
  const store = new Map([['A', withAge(30)], ['B', withAge(40)]]);
  const puts: { id: string; age: number; commit: () => void }[] = [];
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    if (url === '/api/scenarios' && !init?.method) return Promise.resolve({ ok: true, json: async () => ({ data: [...store].map(([id, data]) => ({ id, name: id, isDefault: id === 'A', data: encode(data) })), e2eeEnabled: true, securityKeyResetPending: false, lastActiveScenarioId: 'A' }) });
    if (String(url).startsWith('/api/scenarios/') && init?.method === 'PUT') {
      const id = String(url).split('/').pop()!; const data = decode(JSON.parse(String(init.body)).data);
      return new Promise(resolve => puts.push({ id, age: data.userProfile.currentAge, commit: () => { store.set(id, structuredClone(data)); resolve({ ok: true, json: async () => ({}) }); } }));
    }
    return Promise.resolve({ ok: true, json: async () => ({ success: true }) });
  }));
  const h = renderHook(() => useScenarios());
  await waitFor(() => expect(h.result.current.isLoaded).toBe(true));
  await waitFor(() => expect(h.result.current.scenarios).toHaveLength(2));
  vi.useFakeTimers();
  const edit = (age: number) => act(() => h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: age } })));
  const switchTo = (id: string) => act(() => h.result.current.setActiveScenarioId(id));
  const unload = () => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; };
  const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); }); };
  return { h, store, puts, edit, switchTo, unload, flush };
}

test('A 편집 후 debounce 전 B 전환해도 타이머 경과 후 beforeunload가 경고하고 A 내용이 유지된다', async () => {
  const { h, store, puts, edit, switchTo, unload } = await setup();
  edit(99);
  expect(unload()).toBe(true);
  switchTo('B');
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(h.result.current.activeScenarioId).toBe('B');
  expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(99);
  expect(store.get('A')?.userProfile.currentAge).toBe(30);
  expect(puts).toHaveLength(0);
  expect(unload()).toBe(true);
  h.unmount();
});

test('편집과 B 전환을 같은 배치로 해도 타이머 경과 후 beforeunload가 경고한다', async () => {
  const { h, unload } = await setup();
  act(() => {
    h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 99 } }));
    h.result.current.setActiveScenarioId('B');
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(h.result.current.scenarios.find(s => s.id === 'A')?.data.userProfile.currentAge).toBe(99);
  expect(unload()).toBe(true);
  h.unmount();
});

test('커밋 전 배치 직후에도 편집이 beforeunload 경고를 남긴다', async () => {
  const { h, unload } = await setup();
  // act 밖에서 호출해 커밋/layout effect를 아직 실행하지 않은 상태로 이벤트를 보낸다.
  h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: 99 } }));
  expect(unload()).toBe(true);
  await act(async () => {});
  expect(h.result.current.activeParams.userProfile.currentAge).toBe(99);
  h.unmount();
});

test('저장 성공 후에는 beforeunload 경고가 해제된다', async () => {
  const { h, store, puts, edit, unload, flush } = await setup();
  edit(99);
  expect(unload()).toBe(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  expect(puts).toHaveLength(1);
  await act(async () => { puts[0].commit(); });
  await flush();
  expect(store.get('A')?.userProfile.currentAge).toBe(99);
  expect(unload()).toBe(false);
  h.unmount();
});

test('모든 시나리오가 정리되기 전에는 경고가 남고, A와 B 모두 저장되면 해제된다', async () => {
  const { h, store, puts, edit, switchTo, unload, flush } = await setup();
  edit(99); // A dirty
  switchTo('B');
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  edit(88); // B dirty
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  expect(puts).toHaveLength(1);
  expect(puts[0].id).toBe('B');
  await act(async () => { puts[0].commit(); });
  await flush();
  expect(store.get('B')?.userProfile.currentAge).toBe(88);
  // B는 저장됐지만 A는 아직 미저장이므로 계속 경고한다.
  expect(unload()).toBe(true);
  switchTo('A');
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  expect(puts).toHaveLength(2);
  expect(puts[1].id).toBe('A');
  await act(async () => { puts[1].commit(); });
  await flush();
  expect(store.get('A')?.userProfile.currentAge).toBe(99);
  expect(unload()).toBe(false);
  h.unmount();
});
