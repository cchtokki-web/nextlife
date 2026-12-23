import { NextResponse } from 'next/server';

// Suspend even direct requests from older clients before touching account state.
export async function POST(_req: Request) {
  return NextResponse.json({
    code: 'KEY_RESET_DISABLED',
    error: '보안키 재발급은 데이터 보호를 위해 일시적으로 이용할 수 없습니다. 기존 보안키로 로그인해 주세요.',
  }, { status: 503 });
}
