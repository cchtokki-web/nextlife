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
  const rawEdit = (age: number) => h.result.current.handleUpdateActiveParams(p => ({ ...p, userProfile: { ...p.userProfile, currentAge: age } }));
  const edit = (age: number) => act(() => rawEdit(age));
  const unload = () => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; };
  return { h, store, puts, edit, rawEdit, unload };
}
async function startImport(h: { result: { current: ReturnType<typeof useScenarios> } }, puts: { age: number }[]) {
  let promise!: Promise<boolean>;
  act(() => { promise = h.result.current.handleUpdateScenarioData('A', withAge(77)); });
  for (let i = 0; i < 10; i++) await Promise.resolve();
  expect(puts).toHaveLength(1); expect(puts[0].age).toBe(77);
  // async 함수에서 promise를 직접 return하면 adoption돼 PUT 커밋까지 대기한다.
  return { promise };
}

test('(1) separate commits X->Z->X during import PUT: revert intent preserved, server ends at X', async () => {
  const { h, store, puts, edit, unload } = await setup();
  const { promise } = await startImport(h, puts);
  edit(88); edit(30);
  expect(h.result.current.activeParams.userProfile.currentAge).toBe(30);
  await act(async () => { puts[0].commit(); await promise; });
  expect(h.result.current.activeParams.userProfile.currentAge).toBe(30);
  expect(h.result.current.saveStatus).toBe('saving');
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(puts).toHaveLength(2);
  await act(async () => { puts[1].commit(); for (let i = 0; i < 20; i++) await Promise.resolve(); });
  const actual = { screen: h.result.current.activeParams.userProfile.currentAge, server: store.get('A')?.userProfile.currentAge, puts: puts.map(p => p.age), warning: unload(), status: h.result.current.saveStatus };
  expect(actual).toEqual({ screen: 30, server: 30, puts: [77, 30], warning: false, status: 'success' });
  h.unmount();
});

test('(2) same React batch X->Z->X with import response immediately after: uncommitted edits still protect', async () => {
  const { h, store, puts, rawEdit, unload } = await setup();
  const { promise } = await startImport(h, puts);
  act(() => { rawEdit(88); rawEdit(30); });
  await act(async () => { puts[0].commit(); await promise; });
  expect(h.result.current.activeParams.userProfile.currentAge).toBe(30);
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(puts).toHaveLength(2);
  await act(async () => { puts[1].commit(); for (let i = 0; i < 20; i++) await Promise.resolve(); });
  const actual = { screen: h.result.current.activeParams.userProfile.currentAge, server: store.get('A')?.userProfile.currentAge, puts: puts.map(p => p.age), warning: unload(), status: h.result.current.saveStatus };
  expect(actual).toEqual({ screen: 30, server: 30, puts: [77, 30], warning: false, status: 'success' });
  h.unmount();
});

test('(3) unchanged import applies normally', async () => {
  const { h, store, puts, unload } = await setup();
  const { promise } = await startImport(h, puts);
  await act(async () => { puts[0].commit(); await promise; });
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  const actual = { screen: h.result.current.activeParams.userProfile.currentAge, server: store.get('A')?.userProfile.currentAge, puts: puts.map(p => p.age), warning: unload(), status: h.result.current.saveStatus };
  expect(actual).toEqual({ screen: 77, server: 77, puts: [77], warning: false, status: 'success' });
  h.unmount();
});

test('(4) late edit during import PUT is preserved, warns, then saves in queue order to final X-edited value', async () => {
  const { h, store, puts, edit, unload } = await setup();
  const { promise } = await startImport(h, puts);
  edit(88);
  await act(async () => { puts[0].commit(); await promise; });
  expect(h.result.current.activeParams.userProfile.currentAge).toBe(88);
  expect(h.result.current.saveStatus).not.toBe('success');
  expect(unload()).toBe(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(puts).toHaveLength(2);
  await act(async () => { puts[1].commit(); for (let i = 0; i < 20; i++) await Promise.resolve(); });
  const actual = { screen: h.result.current.activeParams.userProfile.currentAge, server: store.get('A')?.userProfile.currentAge, puts: puts.map(p => p.age), warning: unload(), status: h.result.current.saveStatus };
  expect(actual).toEqual({ screen: 88, server: 88, puts: [77, 88], warning: false, status: 'success' });
  h.unmount();
});
