import { test, expect, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';

vi.mock('next-auth/react', () => ({ useSession: () => ({ data: { user: { id: 'A' } }, status: 'authenticated' }), signOut: vi.fn() }));
vi.mock('@/core/utils/crypto', async (original) => ({ ...await original(), encryptData: async () => ({ isEncrypted: true, ciphertext: 'x', iv: 'y' }) }));
import { useScenarios } from '@/web/features/Scenario/useScenarios';

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
};

test('cancelled same-account initialization does not create a duplicate default', async () => {
  localStorage.setItem('nextlife_e2ee_key_A', 'ABCDEF');
  const first = deferred<{ ok: boolean; json: () => Promise<unknown> }>();
  const second = deferred<{ ok: boolean; json: () => Promise<unknown> }>();
  let rates = 0;
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('open.er-api.com')) return ++rates === 1 ? first.promise : second.promise;
    if (url === '/api/scenarios' && init?.method === 'POST') return { ok: true, json: async () => ({ data: { id: 'created', isDefault: true, name: 'default', data: {} } }) };
    if (url === '/api/scenarios') return { ok: true, json: async () => ({ data: [] }) };
    return { ok: true, json: async () => ({ success: true }) };
  });
  vi.stubGlobal('fetch', fetchMock);
  const { result } = renderHook(() => useScenarios());
  await waitFor(() => expect(rates).toBe(1));
  act(() => result.current.handleRetryLoad());
  await waitFor(() => expect(rates).toBe(2));
  const response = { ok: true, json: async () => ({ rates: { KRW: 1300 } }) };
  await act(async () => { first.resolve(response); await first.promise; });
  const posts = () => fetchMock.mock.calls.filter(([url, init]) => url === '/api/scenarios' && init?.method === 'POST');
  expect(posts()).toHaveLength(0);
  await act(async () => { second.resolve(response); await second.promise; });
  await waitFor(() => expect(posts()).toHaveLength(1));
  await waitFor(() => expect(result.current.scenarios).toHaveLength(1));
});
