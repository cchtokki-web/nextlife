// @vitest-environment node
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = vi.hoisted(() => ({ client: null as unknown as PrismaClient }));
vi.mock('@/infrastructure/db/prisma', () => ({ get prisma() { return state.client; } }));
vi.mock('@/core/utils/getAppSession', () => ({ getAppSession: async () => ({ user: { id: 'owner', email: 'owner@example.com' } }) }));
vi.mock('@/core/utils/isDevMode', () => ({ isDevMode: () => false }));
import { GET, POST } from '@/app/api/scenarios/route';
import { PUT } from '@/app/api/user/data/route';
let dir: string;
let other: PrismaClient;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'collection-sqlite-'));
  const url = `file:${join(dir, 'test.db')}`;
  execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'db', 'push', '--skip-generate'], { env: { ...process.env, DATABASE_URL: url }, stdio: 'pipe' });
  state.client = new PrismaClient({ datasources: { db: { url } } });
  other = new PrismaClient({ datasources: { db: { url } } });
});
afterAll(async () => { await state.client?.$disconnect(); await other?.$disconnect(); if (dir) rmSync(dir, { recursive: true, force: true }); });
beforeEach(async () => {
  await state.client.scenario.deleteMany(); await state.client.user.deleteMany();
  await state.client.user.create({ data: { id: 'owner', email: 'owner@example.com', simulationData: '{"old":true}' } });
});
test.each(['post', 'put'])('%s rejects a reset committed while reading the body', async method => {
  const request = new Request('http://localhost/', { method: method.toUpperCase() });
  request.json = async () => { await other.user.update({ where: { id: 'owner' }, data: { securityKeyResetPending: true } }); return method === 'post' ? { name: 'new', data: { changed: true } } : { changed: true }; };
  const response = await (method === 'post' ? POST(request) : PUT(request));
  expect(response.status).toBe(409);
  expect(await other.scenario.count()).toBe(0);
  expect((await other.user.findUniqueOrThrow({ where: { id: 'owner' } })).simulationData).toBe('{"old":true}');
});
test('pending GET keeps duplicate defaults and reports them without mutation', async () => {
  await other.user.update({ where: { id: 'owner' }, data: { securityKeyResetPending: true } });
  await other.scenario.createMany({ data: [ { id: 'a', userId: 'owner', name: 'a', isDefault: true, data: '{}' }, { id: 'b', userId: 'owner', name: 'b', isDefault: true, data: '{}' } ] });
  const response = await GET(new Request('http://localhost/'));
  expect(response.status).toBe(200);
  expect((await response.json()).data).toHaveLength(2);
  expect(await other.scenario.count()).toBe(2);
});
test('pending legacy-only GET exposes legacy data separately without mutations', async () => {
  await other.user.update({ where: { id: 'owner' }, data: { securityKeyResetPending: true } });
  const before = await other.user.findUniqueOrThrow({ where: { id: 'owner' } });
  const response = await GET(new Request('http://localhost/'));
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.data).toEqual([]);
  expect(body.pendingLegacyData).toEqual({ old: true });
  expect(await other.scenario.count()).toBe(0);
  expect(await other.user.findUniqueOrThrow({ where: { id: 'owner' } })).toEqual(before);
});

test('GET retains all duplicate defaults and orders ties deterministically', async () => {
  const createdAt = new Date('2020-01-01T00:00:00Z');
  await other.scenario.createMany({ data: [
    { id: 'b', userId: 'owner', name: 'second', isDefault: true, data: '{"value":2}', createdAt },
    { id: 'a', userId: 'owner', name: 'first', isDefault: true, data: '{"value":1}', createdAt },
  ] });
  const before = await other.scenario.findMany({ orderBy: { id: 'asc' } });
  const body = await (await GET(new Request('http://localhost/'))).json();
  expect(body.data.map((s: { id: string; data: unknown; isDefault: boolean }) => [s.id, s.data, s.isDefault])).toEqual([
    ['a', { value: 1 }, true], ['b', { value: 2 }, true],
  ]);
  expect(await other.scenario.findMany({ orderBy: { id: 'asc' } })).toEqual(before);
});

test('normal legacy GET migrates one default and does not expose pending legacy data', async () => {
  const body = await (await GET(new Request('http://localhost/'))).json();
  expect(body.data).toHaveLength(1);
  expect(body.data[0]).toMatchObject({ isDefault: true, data: { old: true } });
  expect(body.pendingLegacyData).toBeNull();
  expect(await other.scenario.count()).toBe(1);
});
test('pending encrypted legacy is account-scoped and never backfills the lock', async () => {
  const encrypted = { isEncrypted: true, ciphertext: 'abc', iv: 'def' };
  await other.user.update({ where: { id: 'owner' }, data: { securityKeyResetPending: true, simulationData: JSON.stringify(encrypted) } });
  await other.user.create({ data: { id: 'other', simulationData: '{"secret":"other"}', securityKeyResetPending: true } });
  const before = await other.user.findMany({ orderBy: { id: 'asc' } });
  const body = await (await GET(new Request('http://localhost/'))).json();
  expect(body.pendingLegacyData).toEqual(encrypted);
  expect(body.e2eeEnabled).toBe(true);
  expect(await other.user.findMany({ orderBy: { id: 'asc' } })).toEqual(before);
  expect(await other.scenario.count()).toBe(0);
});

test('default POST consistently updates the first default without deleting the other', async () => {
  const createdAt = new Date('2020-01-01T00:00:00Z');
  await other.scenario.createMany({ data: [
    { id: 'b', userId: 'owner', name: 'b', isDefault: true, data: '{"value":2}', createdAt },
    { id: 'a', userId: 'owner', name: 'a', isDefault: true, data: '{"value":1}', createdAt },
  ] });
  const response = await POST(new Request('http://localhost/', { method: 'POST', body: JSON.stringify({ name: 'default', isDefault: true, data: { value: 3 } }) }));
  expect(response.status).toBe(200);
  expect((await response.json()).data.id).toBe('a');
  const rows = await other.scenario.findMany({ orderBy: { id: 'asc' } });
  expect(rows.map(row => JSON.parse(row.data))).toEqual([{ value: 3 }, { value: 2 }]);
});

test('pending GET reports encrypted data without setting the account flag', async () => {
  await other.user.update({ where: { id: 'owner' }, data: { securityKeyResetPending: true } });
  await other.scenario.create({ data: { id: 'cipher', userId: 'owner', name: 'cipher', data: JSON.stringify({ isEncrypted: true, ciphertext: 'abc', iv: 'def' }) } });
  const response = await GET(new Request('http://localhost/'));
  expect((await response.json()).e2eeEnabled).toBe(true);
  expect((await other.user.findUniqueOrThrow({ where: { id: 'owner' } })).e2eeEnabledAt).toBeNull();
});
test('GET maintenance and reset serialize on SQLite writer lock', async () => {
  let release!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const transaction = state.client.$transaction.bind(state.client);
  const spy = vi.spyOn(state.client, '$transaction').mockImplementation((async (callback: (tx: unknown) => Promise<unknown>) => transaction(async tx => callback(new Proxy(tx, {
    get(target, prop, receiver) {
      if (prop !== 'scenario') return Reflect.get(target, prop, receiver);
      return new Proxy(target.scenario, { get(scenario, operation, scenarioReceiver) {
        if (operation !== 'create') return Reflect.get(scenario, operation, scenarioReceiver);
        return async (...args: Parameters<typeof scenario.create>) => {
          const result = await scenario.create(...args); entered(); await gate; return result;
        };
      } });
    },
  })))) as never);
  try {
    const response = GET(new Request('http://localhost/'));
    await waiting;
    const reset = other.user.update({ where: { id: 'owner' }, data: { securityKeyResetPending: true } });
    expect(await Promise.race([reset.then(() => true), new Promise<false>(resolve => setTimeout(() => resolve(false), 100))])).toBe(false);
    release();
    expect((await response).status).toBe(200);
    await reset;
    expect(await other.scenario.count()).toBe(1);
    expect((await other.user.findUniqueOrThrow({ where: { id: 'owner' } })).securityKeyResetPending).toBe(true);
  } finally { release(); spy.mockRestore(); }
});
