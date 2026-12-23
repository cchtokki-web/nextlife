import React from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useSession } from 'next-auth/react';
import AuthProvider from '@/web/components/providers/AuthProvider';

function SessionView() {
  const { data, status } = useSession();
  return <div data-testid="session">{JSON.stringify({ status, user: data?.user ?? null })}</div>;
}

function session() {
  return JSON.parse(screen.getByTestId('session').textContent!);
}

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('AuthProvider', () => {
  it('retains the server-matching development identity after a visibility refresh', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    vi.stubGlobal('fetch', fetchMock);
    render(<AuthProvider><SessionView /></AuthProvider>);
    expect(session()).toMatchObject({ status: 'authenticated', user: { id: 'dev-user-id', email: 'dev@example.com' } });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await new Promise(resolve => setTimeout(resolve, 20));
    });
    expect(session()).toMatchObject({ status: 'authenticated', user: { id: 'dev-user-id', email: 'dev@example.com' } });
  });

  it('supports the explicit development switch outside production', () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('NEXT_PUBLIC_DEV_MODE', 'true');
    render(<AuthProvider><SessionView /></AuthProvider>);
    expect(session()).toMatchObject({ status: 'authenticated', user: { id: 'dev-user-id', email: 'dev@example.com' } });
  });

  it('refreshes real sessions normally when authentication is enabled', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ user: { id: 'real-user', email: 'real@example.com' }, expires: '2099-01-01' }) })
      .mockResolvedValue({ ok: true, json: async () => ({}) });
    vi.stubGlobal('fetch', fetchMock);
    render(<AuthProvider><SessionView /></AuthProvider>);
    await waitFor(() => expect(session()).toMatchObject({ status: 'authenticated', user: { id: 'real-user' } }));
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await waitFor(() => expect(session()).toMatchObject({ status: 'unauthenticated', user: null }));
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('uses the real session provider in production even with the dev switch enabled', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NEXT_PUBLIC_DEV_MODE', 'true');
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    vi.stubGlobal('fetch', fetchMock);
    render(<AuthProvider><SessionView /></AuthProvider>);
    await waitFor(() => expect(session().status).toBe('unauthenticated'));
    expect(session().user).toBeNull();
    expect(fetchMock).toHaveBeenCalled();
  });
});
