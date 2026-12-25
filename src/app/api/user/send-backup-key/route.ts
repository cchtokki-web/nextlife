import { NextResponse } from 'next/server';
import { getAppSession } from '@/core/utils/getAppSession';
import { prisma } from '@/infrastructure/db/prisma';
import { sendSecurityKeyEmail } from '@/core/utils/emailSender';
import { isRateLimited } from '@/core/utils/rateLimiter';
import { isSecurityKey, normalizeSecurityKey } from '@/core/utils/securityKey';
import bcrypt from 'bcrypt';

const SEND_FAILED_MESSAGE = '이메일로 보안키를 보내지 못했습니다. 잠시 후 다시 시도해 주세요.';

export async function POST(req: Request) {
  try {
    const session = await getAppSession();
    const userId = session?.user?.id;

    if (!userId) {
      return NextResponse.json({ error: '로그인이 필요합니다. 다시 로그인해 주세요.' }, { status: 401 });
    }

    // 헤더는 인증 수단이 아니다. 쿠키 세션으로 인증한 뒤, 요청을 시작한 시점의 계정과
    // 현재 인증된 계정이 같은지 precondition으로만 확인한다. DB 조회·hash 변경·메일
    // 발송·rate limit보다 먼저 실패해야 오래된 탭의 요청이 다른 계정에 적용되지 않는다.
    const expectedUserId = req.headers.get('X-Expected-User-Id');
    if (!expectedUserId) {
      return NextResponse.json({ error: '요청한 계정을 확인할 수 없습니다. 새로고침 후 다시 시도해 주세요.' }, { status: 428 });
    }
    if (expectedUserId !== userId) {
      return NextResponse.json({ error: '계정이 변경되어 보안키 전송을 중단했습니다. 다시 시도해 주세요.' }, { status: 409 });
    }

    if (isRateLimited(`send-backup-key:${userId}`, 5, 5 * 60 * 1000)) {
      return NextResponse.json({ error: '너무 많은 요청입니다. 잠시 후 다시 시도해 주세요.' }, { status: 429 });
    }

    const { key } = await req.json();
    if (!isSecurityKey(key)) {
      return NextResponse.json({ error: SEND_FAILED_MESSAGE }, { status: 400 });
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, securityKeyResetPending: true },
    });

    if (!user?.email) {
      return NextResponse.json({ error: '보안키를 받을 이메일 계정이 없습니다.' }, { status: 409 });
    }

    if (user.securityKeyResetPending !== false) {
      return NextResponse.json({ error: '보안키 초기화가 보류되어 새 키를 보낼 수 없습니다. 기존 보안키를 사용해 주세요.' }, { status: 409 });
    }

    const normalizedKey = normalizeSecurityKey(key);
    // 재발급 키는 다음 로그인 자격증명이기도 하다. 메일 전송 전에 해시를 갱신해, 메일 전송이
    // 실패하더라도 화면에 표시되는 새 키로 다시 로그인할 수 있게 한다.
    const updated = await prisma.user.updateMany({
      where: { id: userId, securityKeyResetPending: false },
      data: { securityKeyHash: await bcrypt.hash(normalizedKey, 12), emailVerified: new Date() },
    });
    if (updated.count !== 1) {
      return NextResponse.json({ error: '보안키 초기화가 보류되어 새 키를 보낼 수 없습니다. 기존 보안키를 사용해 주세요.' }, { status: 409 });
    }
    await sendSecurityKeyEmail(user.email, normalizedKey);
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Error sending backup key via email:', error);
    return NextResponse.json({ error: SEND_FAILED_MESSAGE }, { status: 500 });
  }
}
