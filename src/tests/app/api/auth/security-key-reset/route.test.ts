import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('@/infrastructure/db/prisma', () => ({
  prisma: { user: { findUnique: vi.fn(), update: vi.fn() } },
}));
vi.mock('@/core/utils/emailSender', () => ({ sendSecurityKeyEmail: vi.fn() }));
vi.mock('@/core/utils/rateLimiter', () => ({ isRateLimited: vi.fn(() => false) }));
vi.mock('@/core/utils/securityKey', () => ({ generateSecurityKey: vi.fn(() => 'NEW234') }));
vi.mock('bcrypt', () => ({ default: { hash: vi.fn(async () => 'new-hash') } }));

import { prisma } from '@/infrastructure/db/prisma';
import { sendSecurityKeyEmail } from '@/core/utils/emailSender';
import { POST } from '@/app/api/auth/security-key/reset/route';

const findUserMock = vi.mocked(prisma.user.findUnique);
const updateUserMock = vi.mocked(prisma.user.update);
const sendEmailMock = vi.mocked(sendSecurityKeyEmail);

function request(email = 'user@example.com') {
  return new Request('http://localhost/api/auth/security-key/reset', {
    method: 'POST',
    body: JSON.stringify({ email }),
  });
}

describe('POST /api/auth/security-key/reset', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    findUserMock.mockResolvedValue({
      id: 'user-1', email: 'user@example.com', securityKeyHash: 'old-hash', securityKeyResetPending: false,
    } as never);
    updateUserMock.mockResolvedValue({} as never);
    sendEmailMock.mockResolvedValue({} as never);
  });

  test('기존 계정 재발급은 부작용 없이 차단한다', async () => {
    const response = await POST(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'KEY_RESET_DISABLED' });
    expect(findUserMock).not.toHaveBeenCalled();
    expect(updateUserMock).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  test('가입 여부를 응답으로 노출하지 않는다', async () => {
    findUserMock.mockResolvedValue(null);
    const response = await POST(request('missing@example.com'));
    expect(response.status).toBe(503);
    expect(findUserMock).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });
});
