import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { WithdrawAccountButton } from '@/web/features/Account/WithdrawAccountButton';
import { useWithdrawAccount } from '@/web/features/Account/useWithdrawAccount';
import { e2eeKeyName } from '@/infrastructure/storage/storageKeys';

const auth = vi.hoisted(() => ({ userId: 'A', signOut: vi.fn(async () => undefined) }));
vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: { id: auth.userId } } }),
  signOut: auth.signOut,
}));

function App() {
  const withdraw = useWithdrawAccount();
  return <WithdrawAccountButton onWithdraw={withdraw} />;
}

function start() {
  fireEvent.click(screen.getByRole('button', { name: '회원 탈퇴' }));
  fireEvent.change(screen.getByLabelText('탈퇴 확인 문구'), { target: { value: '탈퇴' } });
  fireEvent.click(screen.getByRole('button', { name: '영구 삭제하고 탈퇴하기' }));
}

beforeEach(() => {
  auth.userId = 'A';
  auth.signOut.mockClear();
  localStorage.clear();
  localStorage.setItem(e2eeKeyName('A'), 'A key');
  localStorage.setItem(e2eeKeyName('B'), 'B key');
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('withdrawal UI and real hook', () => {
  test('confirmation opened before A to B to A cannot submit a deletion', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200 } as Response));
    vi.stubGlobal('fetch', fetchMock);
    const { rerender } = render(<App />);
    fireEvent.click(screen.getByRole('button', { name: '회원 탈퇴' }));
    fireEvent.change(screen.getByLabelText('탈퇴 확인 문구'), { target: { value: '탈퇴' } });
    auth.userId = 'B'; rerender(<App />);
    auth.userId = 'A'; rerender(<App />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '영구 삭제하고 탈퇴하기' })); });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(auth.signOut).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('로그인 계정이 변경');
    fireEvent.click(screen.getByRole('button', { name: '닫기' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    start();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('late success after A to B to A preserves newly written local data', async () => {
    let resolve!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(r => { resolve = r; })));
    const { rerender } = render(<App />);
    start();
    auth.userId = 'B'; rerender(<App />);
    auth.userId = 'A'; rerender(<App />);
    localStorage.setItem(e2eeKeyName('A'), 'new session key');
    await act(async () => { resolve({ ok: true, status: 200 } as Response); });
    expect(localStorage.getItem(e2eeKeyName('A'))).toBe('new session key');
    expect(auth.signOut).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('로그인 계정이 변경');
    fireEvent.click(screen.getByRole('button', { name: '닫기' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
  test.each([false, true])('successful deferred response after identity change is dismissible without signing out (return to A: %s)', async (returnToA) => {
    let resolve!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(r => { resolve = r; })));
    const { rerender } = render(<App />);
    start();
    auth.userId = 'B';
    rerender(<App />);
    if (returnToA) { auth.userId = 'A'; rerender(<App />); }
    await act(async () => { resolve({ ok: true, status: 200 } as Response); });
    expect(screen.getByRole('alert')).toHaveTextContent('로그인 계정이 변경');
    expect(screen.queryByText(/잠시만 기다려 주세요/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '영구 삭제하고 탈퇴하기' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '닫기' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(auth.signOut).not.toHaveBeenCalled();
    expect(localStorage.getItem(e2eeKeyName('A'))).toBe('A key');
    expect(localStorage.getItem(e2eeKeyName('B'))).toBe('B key');
  });

  test('lost response after identity change reports unknown and is dismissible', async () => {
    let reject!: (error: Error) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((_, r) => { reject = r; })));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { rerender } = render(<App />);
    start();
    auth.userId = 'B'; rerender(<App />);
    auth.userId = 'A'; rerender(<App />);
    await act(async () => { reject(new Error('lost response')); });
    expect(screen.getByRole('alert')).toHaveTextContent('삭제 여부를 확인할 수 없습니다');
    expect(screen.queryByRole('button', { name: '영구 삭제하고 탈퇴하기' })).not.toBeInTheDocument();
    expect(localStorage.getItem(e2eeKeyName('A'))).toBe('A key');
    expect(auth.signOut).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '닫기' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  test('lost response reports unknown deletion state without clearing keys or navigating', async () => {
    let reject!: (error: Error) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((_, r) => { reject = r; })));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<App />);
    start();
    await act(async () => { reject(new Error('response lost')); });
    expect(screen.getByRole('alert')).toHaveTextContent('삭제 여부를 확인할 수 없습니다');
    expect(screen.getByRole('alert')).not.toHaveTextContent('삭제되지 않았습니다');
    expect(localStorage.getItem(e2eeKeyName('A'))).toBe('A key');
    expect(auth.signOut).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '취소' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
