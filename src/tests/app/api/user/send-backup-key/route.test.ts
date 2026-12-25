import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('next-auth/next', () => ({ getServerSession: vi.fn() }));
vi.mock('@/core/utils/authOptions', () => ({ authOptions: {} }));
vi.mock('@/infrastructure/db/prisma', () => ({
  prisma: { user: { findUnique: vi.fn(), updateMany: vi.fn() } },
}));
vi.mock('@/core/utils/emailSender', () => ({ sendSecurityKeyEmail: vi.fn() }));
vi.mock('@/core/utils/rateLimiter', () => ({ isRateLimited: vi.fn(() => false) }));
vi.mock('bcrypt', () => ({ default: { hash: vi.fn(async () => 'hashed-key'), compare: vi.fn(async () => false) } }));

import { getServerSession } from 'next-auth/next';
import { prisma } from '@/infrastructure/db/prisma';
import { sendSecurityKeyEmail } from '@/core/utils/emailSender';
import { isRateLimited } from '@/core/utils/rateLimiter';
import { POST } from '@/app/api/user/send-backup-key/route';

const getSessionMock = vi.mocked(getServerSession);
const findUserMock = vi.mocked(prisma.user.findUnique);
const updateUserMock = vi.mocked(prisma.user.updateMany);
const sendEmailMock = vi.mocked(sendSecurityKeyEmail);
const rateLimitMock = vi.mocked(isRateLimited);

// 인자를 안 줬을 때만 기본 헤더 'user-1'을 쓴다. 기본 매개변수는 명시적
// undefined 전달에도 적용되므로, 누락 케이스를 만들려면 rest 인자로 구분해야 한다.
function request(body: unknown, ...rest: [expectedUserId?: string]) {
  const header = rest.length === 0 ? 'user-1' : rest[0];
  return new Request('http://localhost/api/user/send-backup-key', {
    method: 'POST',
    headers: header === undefined ? {} : { 'X-Expected-User-Id': header },
    body: JSON.stringify(body),
  });
}

describe('POST /api/user/send-backup-key', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    rateLimitMock.mockReturnValue(false);
    getSessionMock.mockResolvedValue({ user: { id: 'user-1', email: 'user@example.com' } } as never);
    findUserMock.mockResolvedValue({ email: 'user@example.com', securityKeyResetPending: false } as never);
    updateUserMock.mockResolvedValue({ count: 1 });
    sendEmailMock.mockResolvedValue({} as never);
  });

  test('세션이 없으면 헤더가 없어도 401을 반환하고 부작용이 없다', async () => {
    getSessionMock.mockResolvedValue(null);
    const response = await POST(request({ key: 'ABC234' }, undefined));
    expect(response.status).toBe(401);
    expect(rateLimitMock).not.toHaveBeenCalled();
    expect(findUserMock).not.toHaveBeenCalled();
    expect(updateUserMock).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  test('X-Expected-User-Id가 없으면 428로 DB·rate limit·메일 전에 거절한다', async () => {
    const response = await POST(request({ key: 'ABC234' }, undefined));
    expect(response.status).toBe(428);
    expect(rateLimitMock).not.toHaveBeenCalled();
    expect(findUserMock).not.toHaveBeenCalled();
    expect(updateUserMock).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  test('헤더가 인증된 세션과 다르면 409로 DB·rate limit·메일 전에 거절한다', async () => {
    const response = await POST(request({ key: 'ABC234' }, 'user-2'));
    expect(response.status).toBe(409);
    expect(rateLimitMock).not.toHaveBeenCalled();
    expect(findUserMock).not.toHaveBeenCalled();
    expect(updateUserMock).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  test.each([
    ['중복 헤더(쉼표 결합)', 'user-1, user-1'],
    ['쉼표 결합된 다른 계정', 'user-1, user-2'],
    ['공백으로 결합된 값', 'user-1 user-2'],
  ])('변형된 헤더(%s)는 409로 DB·rate limit·메일 전에 거절한다', async (_label, header) => {
    const response = await POST(request({ key: 'ABC234' }, header));
    expect(response.status).toBe(409);
    expect(rateLimitMock).not.toHaveBeenCalled();
    expect(findUserMock).not.toHaveBeenCalled();
    expect(updateUserMock).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  test('라우트 자체는 headers.get이 앞뒤 공백을 그대로 주면 엄격 비교로 409로 거절한다', async () => {
    // fetch Headers(및 HTTP 파서)는 OWS를 제거하므로 실제 HTTP에서는 이 값이 라우트에
    // 닿기 전에 'user-1'로 정규화된다(아래 테스트 참조). 그래도 headers.get이 어떤
    // 이유로 공백 포함 값을 돌려주면 trim/정규화 없이 !== 로 거절되는 계약을 고정한다.
    const fakeRequest = {
      headers: { get: (name: string) => (name === 'X-Expected-User-Id' ? ' user-1 ' : null) },
      json: async () => ({ key: 'ABC234' }),
    } as unknown as Request;
    const response = await POST(fakeRequest);
    expect(response.status).toBe(409);
    expect(findUserMock).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  test('fetch Headers는 앞뒤 공백(OWS)을 제거해 라우트에는 정확한 값만 닿는다', async () => {
    const headers = new Headers({ 'X-Expected-User-Id': ' user-1 ' });
    expect(headers.get('X-Expected-User-Id')).toBe('user-1');
    const response = await POST(new Request('http://localhost/api/user/send-backup-key', {
      method: 'POST', headers, body: JSON.stringify({ key: 'ABC234' }),
    }));
    expect(response.status).toBe(200);
  });

  test('공백만 있는 헤더는 Headers가 빈 값으로 만들어 428로 거절한다', async () => {
    const headers = new Headers({ 'X-Expected-User-Id': ' ' });
    expect(headers.get('X-Expected-User-Id')).toBe('');
    const response = await POST(new Request('http://localhost/api/user/send-backup-key', {
      method: 'POST', headers, body: JSON.stringify({ key: 'ABC234' }),
    }));
    expect(response.status).toBe(428);
    expect(findUserMock).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  test('중복 헤더가 fetch Headers에 두 번 append되면 결합된 값으로 409가 된다', async () => {
    const headers = new Headers();
    headers.append('X-Expected-User-Id', 'user-1');
    headers.append('X-Expected-User-Id', 'user-1');
    // Node fetch Headers는 중복 헤더를 ', '로 결합해 get()이 반환한다.
    expect(headers.get('X-Expected-User-Id')).toBe('user-1, user-1');
    const response = await POST(new Request('http://localhost/api/user/send-backup-key', {
      method: 'POST',
      headers,
      body: JSON.stringify({ key: 'ABC234' }),
    }));
    expect(response.status).toBe(409);
    expect(findUserMock).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  test('헤더가 인증된 세션과 일치하면 기존 성공 경로를 따른다', async () => {
    const response = await POST(request({ key: 'ABC234' }, 'user-1'));
    expect(response.status).toBe(200);
    expect(sendEmailMock).toHaveBeenCalledWith('user@example.com', 'ABC234');
  });

  test('5분에 5회 발송 제한을 적용한다', async () => {
    rateLimitMock.mockReturnValue(true);
    const response = await POST(request({ key: 'ABC234' }));
    expect(response.status).toBe(429);
    expect(rateLimitMock).toHaveBeenCalledWith('send-backup-key:user-1', 5, 5 * 60 * 1000);
  });

  test('6자리가 아닌 키를 거부한다', async () => {
    const response = await POST(request({ key: 'SHORT' }));
    expect(response.status).toBe(400);
    expect(findUserMock).not.toHaveBeenCalled();
  });

  test('가입 이메일이 없으면 재발급하지 않는다', async () => {
    findUserMock.mockResolvedValue({ email: null } as never);
    const response = await POST(request({ key: 'ABC234' }));
    expect(response.status).toBe(409);
  });

  test('보류 중인 계정의 기존 키를 다른 키로 바꾸지 않는다', async () => {
    findUserMock.mockResolvedValue({ email: 'user@example.com', securityKeyHash: 'existing-hash', securityKeyResetPending: true } as never);
    const response = await POST(request({ key: 'ABC234' }));
    expect(response.status).toBe(409);
    expect(updateUserMock).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  test('보류 상태가 조회 뒤 바뀌면 메일을 보내지 않는다', async () => {
    updateUserMock.mockResolvedValue({ count: 0 });
    const response = await POST(request({ key: 'ABC234' }));
    expect(response.status).toBe(409);
    expect(updateUserMock).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'user-1', securityKeyResetPending: false } }));
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  test('새 키 해시를 저장한 뒤 가입 이메일로 보낸다', async () => {
    const response = await POST(request({ key: 'abc234' }));
    expect(response.status).toBe(200);
    expect(updateUserMock).toHaveBeenCalledWith({
      where: { id: 'user-1', securityKeyResetPending: false },
      data: { securityKeyHash: 'hashed-key', emailVerified: expect.any(Date) },
    });
    expect(sendEmailMock).toHaveBeenCalledWith('user@example.com', 'ABC234');
  });

  test('메일 전송 실패는 사용자용 오류로 바꾼다', async () => {
    sendEmailMock.mockRejectedValue(new Error('smtp details'));
    const response = await POST(request({ key: 'ABC234' }));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: '이메일로 보안키를 보내지 못했습니다. 잠시 후 다시 시도해 주세요.',
    });
  });
});
