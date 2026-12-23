import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('@/core/utils/getAppSession', () => ({ getAppSession: vi.fn() }));
vi.mock('@/core/utils/isDevMode', () => ({ isDevMode: () => false }));
vi.mock('@/infrastructure/db/prisma', () => ({ prisma: {
  user: { findUnique: vi.fn(), create: vi.fn(), updateMany: vi.fn(), upsert: vi.fn() },
  scenario: { findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn(), deleteMany: vi.fn() },
} }));

import { getAppSession } from '@/core/utils/getAppSession';
import { prisma } from '@/infrastructure/db/prisma';
import * as scenarios from '@/app/api/scenarios/route';
import * as scenario from '@/app/api/scenarios/[id]/route';
import * as active from '@/app/api/user/active-scenario/route';
import * as data from '@/app/api/user/data/route';

const routes = [
  ['scenarios GET', (r: Request) => scenarios.GET(r)],
  ['scenarios POST', (r: Request) => scenarios.POST(r)],
  ['scenario PUT', (r: Request) => scenario.PUT(r, { params: Promise.resolve({ id: 's1' }) })],
  ['scenario DELETE', (r: Request) => scenario.DELETE(r, { params: Promise.resolve({ id: 's1' }) })],
  ['active PUT', (r: Request) => active.PUT(r)],
  ['data GET', (r: Request) => data.GET(r)],
  ['data PUT', (r: Request) => data.PUT(r)],
] as const;

describe.each(routes)('%s identity precondition', (_name, invoke) => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAppSession).mockResolvedValue({ user: { id: 'account-b' } } as never);
  });
  test.each([[undefined, 428], ['account-a', 409]] as const)(
    'rejects expected identity %s before database access', async (expected, status) => {
      const headers: Record<string, string> = expected === undefined ? {} : { 'X-Expected-User-Id': expected };
      const response = await invoke(new Request('http://localhost/api/test', { headers }));
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ error: expect.any(String) });
      for (const table of [prisma.user, prisma.scenario]) {
        for (const method of Object.values(table)) expect(method).not.toHaveBeenCalled();
      }
    },
  );
  test('preserves unauthenticated status', async () => {
    vi.mocked(getAppSession).mockResolvedValue(null);
    expect((await invoke(new Request('http://localhost/api/test'))).status).toBe(401);
  });
});
