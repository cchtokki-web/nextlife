import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const shared = vi.hoisted(() => ({ prisma: null as unknown as PrismaClient, userId: 'owner' }));
vi.mock('@/infrastructure/db/prisma', () => ({ get prisma() { return shared.prisma; } }));
vi.mock('@/core/utils/getAppSession', () => ({ getAppSession: async () => ({ user: { id: shared.userId } }) }));
import { GET } from '@/app/api/scenarios/route';
import { PUT } from '@/app/api/scenarios/[id]/route';

const dir = mkdtempSync(resolve(tmpdir(), 'scenario-cas-'));
const url = `file:${resolve(dir, 'test.db')}`;
const cipher = (value: string) => ({ isEncrypted: true, ciphertext: value, iv: 'iv' });
function put(id: string, body: object) {
  return PUT(new Request('http://localhost/api/scenarios/' + id, { method: 'PUT', headers: { 'X-Expected-User-Id': shared.userId }, body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });
}
beforeAll(async () => {
  execFileSync(process.execPath, [resolve('node_modules/prisma/build/index.js'), 'db', 'push', '--skip-generate'], { env: { ...process.env, DATABASE_URL: url }, stdio: 'pipe' });
  shared.prisma = new PrismaClient({ datasources: { db: { url } } });
  await shared.prisma.user.create({ data: { id: 'owner' } });
});
afterAll(async () => { await shared.prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

describe('legacy migration against SQLite', () => {
  test('matching exact legacy bytes migrate and update the default mirror', async () => {
    const original = '{ "old": 1 }';
    const row = await shared.prisma.scenario.create({ data: { userId: 'owner', name: 'success', isDefault: true, data: original } });
    expect((await put(row.id, { data: cipher('migrated'), migrationExpectedData: original })).status).toBe(200);
    expect(JSON.parse((await shared.prisma.scenario.findUniqueOrThrow({ where: { id: row.id } })).data)).toEqual(cipher('migrated'));
    expect(JSON.parse((await shared.prisma.user.findUniqueOrThrow({ where: { id: 'owner' } })).simulationData!)).toEqual(cipher('migrated'));
    await shared.prisma.scenario.delete({ where: { id: row.id } });
  });
  test('precondition cannot be used to update another owner or send plaintext', async () => {
    const row = await shared.prisma.scenario.create({ data: { userId: 'owner', name: 'private', data: '{}' } });
    expect((await put(row.id, { data: { x: 1 }, migrationExpectedData: '{}' })).status).toBe(400);
    await shared.prisma.user.create({ data: { id: 'other' } });
    shared.userId = 'other';
    expect((await put(row.id, { data: cipher('bad'), migrationExpectedData: '{}' })).status).toBe(404);
    shared.userId = 'owner';
    expect((await shared.prisma.scenario.findUniqueOrThrow({ where: { id: row.id } })).data).toBe('{}');
    await shared.prisma.scenario.delete({ where: { id: row.id } });
  });
  test('stale migration cannot overwrite another device save', async () => {
    const original = '{ "legacy": true }';
    const scenario = await shared.prisma.scenario.create({ data: { userId: 'owner', name: 'x', isDefault: true, data: original } });
    const loaded = await (await GET(new Request('http://localhost/api/scenarios', { headers: { 'X-Expected-User-Id': shared.userId } }))).json();
    const expectedData = loaded.data[0].migrationExpectedData;
    expect(expectedData).toBe(original);
    expect((await put(scenario.id, { data: cipher('newer') })).status).toBe(200);
    expect((await put(scenario.id, { data: cipher('stale'), migrationExpectedData: expectedData })).status).toBe(409);
    expect(JSON.parse((await shared.prisma.scenario.findUniqueOrThrow({ where: { id: scenario.id } })).data)).toEqual(cipher('newer'));
    expect(JSON.parse((await shared.prisma.user.findUniqueOrThrow({ where: { id: 'owner' } })).simulationData!)).toEqual(cipher('newer'));
  });
});
