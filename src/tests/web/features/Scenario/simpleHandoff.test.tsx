import { test, expect, vi } from 'vitest';
import { render, renderHook, fireEvent, screen, waitFor, cleanup, act } from '@testing-library/react';
const auth = vi.hoisted(() => ({ data: { user: { id: 'A' } } as null | { user: { id: string } }, status: 'authenticated' }));
vi.mock('next-auth/react', () => ({ useSession: () => auth, signOut: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/core/utils/crypto', async (original) => ({ ...await original<typeof import('@/core/utils/crypto')>(), encryptData: vi.fn(async (data) => ({ isEncrypted: true, ciphertext: JSON.stringify(data), iv: 'y' })) }));
import { SimpleSimulator } from '@/web/features/Landing/SimpleSimulator';
import { useScenarios } from '@/web/features/Scenario/useScenarios';
import { initialParams, saveParams } from '@/infrastructure/storage/localStore';

test('account B cannot initialize from account A landing handoff', async () => {
  localStorage.clear(); sessionStorage.clear();
  auth.data = { user: { id: 'A' } };
  localStorage.setItem('nextlife_e2ee_key_B', 'ABCDEF');
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => ({ ok: true, json: async () => url === '/api/scenarios' && !init?.method ? { data: [] } : url === '/api/dev-mode' ? { isDevMode: false } : { data: { id: 'created' } } }));
  vi.stubGlobal('fetch', fetchMock);
  render(<SimpleSimulator />);
  fireEvent.click(screen.getByRole('button', { name: /이동하기/ }));
  await waitFor(() => expect(localStorage.getItem('nextlife_simulator_params:user:A') ?? localStorage.getItem('nextlife_simulator_params')).not.toBeNull());
  cleanup();
  auth.data = { user: { id: 'B' } };
  renderHook(() => useScenarios());
  await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) => url === '/api/scenarios' && init?.method === 'POST')).toBe(true));
  const post = fetchMock.mock.calls.find(([url, init]) => url === '/api/scenarios' && init?.method === 'POST');
  const body = JSON.parse(String(post?.[1]?.body));
  expect(JSON.parse(body.data.ciphertext).userProfile.currentAge).not.toBe(45);
  vi.unstubAllGlobals();
});

test('same account initializes from its own handoff after landing', async () => {
  localStorage.clear(); sessionStorage.clear(); auth.data = { user: { id: 'A' } }; auth.status = 'authenticated';
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => ({ ok: true, json: async () => url === '/api/scenarios' && !init?.method ? { data: [] } : url === '/api/dev-mode' ? { isDevMode: false } : { data: { id: 'created' } } }));
  vi.stubGlobal('fetch', fetchMock);
  render(<SimpleSimulator />);
  fireEvent.click(screen.getByRole('button', { name: /이동하기/ }));
  expect(localStorage.getItem('nextlife_simulator_params:user:A')).not.toBeNull();
  cleanup(); localStorage.setItem('nextlife_e2ee_key_A', 'ABCDEF');
  renderHook(() => useScenarios());
  await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) => url === '/api/scenarios' && init?.method === 'POST')).toBe(true));
  const post = fetchMock.mock.calls.find(([url, init]) => url === '/api/scenarios' && init?.method === 'POST');
  expect(JSON.parse(JSON.parse(String(post?.[1]?.body)).data.ciphertext).userProfile.currentAge).toBe(45);
  vi.unstubAllGlobals();
});

test('anonymous simulator data remains available anonymously, not to a later account', async () => {
  localStorage.clear(); sessionStorage.clear(); auth.data = null; auth.status = 'unauthenticated';
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ isDevMode: false }) })));
  saveParams({ ...initialParams, userProfile: { ...initialParams.userProfile, currentAge: 45 } });
  expect(localStorage.getItem('nextlife_simulator_params')).not.toBeNull();
  cleanup();
  const { result } = renderHook(() => useScenarios());
  await waitFor(() => expect(result.current.isLoaded).toBe(true));
  expect(result.current.activeParams.userProfile.currentAge).toBe(45);
  cleanup();
  auth.data = { user: { id: 'B' } }; auth.status = 'authenticated';
  localStorage.setItem('nextlife_e2ee_key_B', 'ABCDEF');
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => ({ ok: true, json: async () => url === '/api/scenarios' && !init?.method ? { data: [] } : { data: { id: 'created' } } }));
  vi.stubGlobal('fetch', fetchMock);
  renderHook(() => useScenarios());
  await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) => url === '/api/scenarios' && init?.method === 'POST')).toBe(true));
  const post = fetchMock.mock.calls.find(([url, init]) => url === '/api/scenarios' && init?.method === 'POST');
  expect(JSON.parse(JSON.parse(String(post?.[1]?.body)).data.ciphertext).userProfile.currentAge).not.toBe(45);
  vi.unstubAllGlobals();
});

test('delayed landing read cannot write after A to B to A transition', async () => {
  localStorage.clear(); sessionStorage.clear(); auth.data = { user: { id: 'A' } }; auth.status = 'authenticated';
  localStorage.setItem('nextlife_e2ee_key_A', 'ABCDEF');
  let finish!: (v: unknown) => void;
  const fetchMock = vi.fn((url: string, init?: RequestInit) => url === '/api/scenarios' && !init?.method ? new Promise(resolve => { finish = resolve; }) : Promise.resolve({ ok: true, json: async () => ({ isDevMode: false }) }));
  vi.stubGlobal('fetch', fetchMock);
  const view = render(<SimpleSimulator />);
  fireEvent.click(screen.getByRole('button', { name: /이동하기/ }));
  await waitFor(() => expect(finish).toBeDefined());
  auth.data = { user: { id: 'B' } }; view.rerender(<SimpleSimulator />);
  auth.data = { user: { id: 'A' } }; view.rerender(<SimpleSimulator />);
  await act(async () => { finish({ ok: true, json: async () => ({ data: [{ id: 's1', isDefault: true }] }) }); });
  expect(fetchMock.mock.calls.some(([url, init]) => url === '/api/scenarios/s1' && init?.method === 'PUT')).toBe(false);
  vi.unstubAllGlobals();
});

test('failed save retains account handoff and reports failure', async () => {
  localStorage.clear(); sessionStorage.clear(); auth.data = { user: { id: 'A' } }; auth.status = 'authenticated';
  localStorage.setItem('nextlife_e2ee_key_A', 'ABCDEF');
  const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url === '/api/scenarios' ? { ok: true, json: async () => ({ data: [{ id: 's1', isDefault: true }] }) } : url === '/api/scenarios/s1' ? { ok: false, status: 500 } : { ok: true, json: async () => ({ isDevMode: false }) }));
  render(<SimpleSimulator />);
  fireEvent.click(screen.getByRole('button', { name: /이동하기/ }));
  await waitFor(() => expect(alert).toHaveBeenCalled());
  expect(localStorage.getItem('nextlife_simulator_params:user:A')).not.toBeNull();
  alert.mockRestore(); error.mockRestore(); vi.unstubAllGlobals();
});