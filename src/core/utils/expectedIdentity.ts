import { NextResponse } from 'next/server';

/** The expected ID is a consistency precondition, never an authentication credential. */
export function expectedIdentityError(req: Request, authenticatedUserId: string): NextResponse | null {
  const expected = req.headers.get('X-Expected-User-Id');
  if (!expected) return NextResponse.json({ error: 'Expected user ID required' }, { status: 428 });
  if (expected !== authenticatedUserId) return NextResponse.json({ error: 'Account changed' }, { status: 409 });
  return null;
}
