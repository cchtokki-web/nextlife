import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import LoginForm from '@/web/features/auth/LoginForm';
import { e2eeKeyName } from '@/infrastructure/storage/storageKeys';

const signInMock = vi.fn();
const getSessionMock = vi.fn();
vi.mock('next-auth/react', () => ({
  signIn: (...args: unknown[]) => signInMock(...args),
  getSession: (...args: unknown[]) => getSessionMock(...args),
}));

vi.mock('next/image', () => ({
  // eslint-disable-next-line @next/next/no-img-element -- The test replaces Next Image with a plain DOM element.
  default: (props: React.ImgHTMLAttributes<HTMLImageElement>) => <img alt={props.alt ?? ''} {...props} />,
}));

function fetchMock() {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/dev-mode') {
      return new Response(JSON.stringify({ isDevMode: false }), { status: 200 });
    }
    if (url === '/api/auth/register') {
      return new Response(JSON.stringify({ message: '입력하신 이메일로 보안키를 보냈습니다.' }), { status: 201 });
    }
    if (url === '/api/auth/security-key/reset') {
      return new Response(JSON.stringify({ message: '발송했습니다.' }), { status: 200 });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
}

async function openLoginForm() {
  render(<LoginForm />);
  await screen.findByRole('button', { name: '이메일로 회원가입' });
}

async function enterSixDigitKey(key = 'ABC234') {
  await act(async () => {
    fireEvent.change(screen.getByLabelText('보안키 1번째 자리'), { target: { value: key } });
  });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '로그인' }));
  });
}

describe('LoginForm — 이메일 보안키 흐름', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock());
    signInMock.mockResolvedValue({ ok: false, error: 'CredentialsSignin' });
  });

  test('회원가입 버튼을 누르면 이메일 입력과 보안키 보관 안내를 보여 준다', async () => {
    await openLoginForm();
    fireEvent.click(screen.getByRole('button', { name: '이메일로 회원가입' }));
    expect(screen.getByLabelText('이메일 주소')).toBeInTheDocument();
    expect(screen.getByText(/분실하면 저장된 데이터를 복구할 수 없으므로/)).toBeInTheDocument();
  });

  test('가입 요청이 성공하면 이메일 보안키 입력 단계로 바뀐다', async () => {
    await openLoginForm();
    fireEvent.click(screen.getByRole('button', { name: '이메일로 회원가입' }));
    fireEvent.change(screen.getByLabelText('이메일 주소'), { target: { value: 'user@example.com' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '가입하고 보안키 받기' })); });
    expect(await screen.findByRole('heading', { name: '보안키 입력' })).toBeInTheDocument();
    expect(screen.getByText(/user@example.com/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '가입 및 로그인' })).toBeInTheDocument();
  });

  test('재발급 대기 계정 로그인 시 브라우저의 이전 복구 키를 보존한다', async () => {
    localStorage.setItem(e2eeKeyName('user-1'), 'OLD123');
    signInMock.mockResolvedValue({ ok: true, url: '/simulator' });
    getSessionMock.mockResolvedValue({ user: { id: 'user-1', securityKeyResetPending: true } });
    await openLoginForm();
    fireEvent.click(screen.getByRole('button', { name: '이미 가입했다면 이메일로 로그인' }));
    fireEvent.change(screen.getByLabelText('이메일 주소'), { target: { value: 'user@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: '보안키 입력하기' }));
    await enterSixDigitKey('NEW234');
    expect(localStorage.getItem(e2eeKeyName('user-1'))).toBe('OLD123');
  });

  test('상태가 없는 세션도 기존 브라우저 키를 보존한다', async () => {
    localStorage.setItem(e2eeKeyName('user-1'), 'OLD123');
    signInMock.mockResolvedValue({ ok: true, url: '/simulator' });
    getSessionMock.mockResolvedValue({ user: { id: 'user-1' } });
    await openLoginForm();
    fireEvent.click(screen.getByRole('button', { name: '이미 가입했다면 이메일로 로그인' }));
    fireEvent.change(screen.getByLabelText('이메일 주소'), { target: { value: 'user@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: '보안키 입력하기' }));
    await enterSixDigitKey('NEW234');
    expect(localStorage.getItem(e2eeKeyName('user-1'))).toBe('OLD123');
  });

  test('기존 이메일은 초기화 불가 안내를 보여준다', async () => {
    let registerCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/dev-mode') {
        return new Response(JSON.stringify({ isDevMode: false }), { status: 200 });
      }
      if (String(input) === '/api/auth/register') {
        registerCalls += 1;
        const body = JSON.parse(String(init?.body));
        if (registerCalls === 1) {
          expect(body.confirmReset).toBeUndefined();
          return new Response(JSON.stringify({
            code: 'KEY_RESET_DISABLED',
            error: '계정 초기화는 일시적으로 이용할 수 없습니다. 기존 보안키로 로그인해 주세요.',
          }), { status: 409 });
        }
        expect(body.confirmReset).toBe(true);
        return new Response(JSON.stringify({
          resetPending: true,
          message: '새 보안키를 이메일로 보냈습니다. 새 키로 로그인하면 기존 시나리오가 모두 초기화됩니다.',
        }), { status: 200 });
      }
      throw new Error(`Unexpected request: ${String(input)}`);
    }));

    await openLoginForm();
    fireEvent.click(screen.getByRole('button', { name: '이메일로 회원가입' }));
    fireEvent.change(screen.getByLabelText('이메일 주소'), { target: { value: 'user@example.com' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '가입하고 보안키 받기' })); });
    expect(screen.getByRole('alert')).toHaveTextContent('일시적으로 이용할 수 없습니다');
    expect(screen.queryByRole('button', { name: '초기화하고 새 보안키 받기' })).not.toBeInTheDocument();
    expect(registerCalls).toBe(1);
  });

  test('기존 사용자는 5회 실패 후 재발급 중단 안내를 본다', async () => {
    await openLoginForm();
    fireEvent.click(screen.getByRole('button', { name: '이미 가입했다면 이메일로 로그인' }));
    fireEvent.change(screen.getByLabelText('이메일 주소'), { target: { value: 'user@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: '보안키 입력하기' }));

    for (let attempt = 0; attempt < 5; attempt += 1) await enterSixDigitKey();
    expect(screen.getByText(/보안키 재발급은.*일시적으로 이용할 수 없습니다/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '데이터 초기화 및 보안키 재전송' })).not.toBeInTheDocument();
    expect(fetch).not.toHaveBeenCalledWith('/api/auth/security-key/reset', expect.anything());
  });
});
