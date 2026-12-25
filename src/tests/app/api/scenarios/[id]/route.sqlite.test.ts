// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = vi.hoisted(() => ({ client: null as unknown as PrismaClient }));
vi.mock('@/infrastructure/db/prisma', () => ({ get prisma() { return state.client; } }));
vi.mock('@/core/utils/getAppSession', () => ({ getAppSession: async () => ({ user: { id: 'owner' } }) }));
import { PUT, DELETE } from '@/app/api/scenarios/[id]/route';
import { PUT as activePut } from '@/app/api/user/active-scenario/route';

let dir: string;
let other: PrismaClient;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'scenario-put-'));
  const url = `file:${join(dir, 'test.db')}`;
  execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'db', 'push', '--skip-generate'], {
    env: { ...process.env, DATABASE_URL: url }, stdio: 'pipe',
  });
  state.client = new PrismaClient({ datasources: { db: { url } } });
  other = new PrismaClient({ datasources: { db: { url } } });
});
afterAll(async () => {
  await state.client?.$disconnect();
  await other?.$disconnect();
  if (dir) rmSync(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  await state.client.scenario.deleteMany();
  await state.client.user.deleteMany();
  await state.client.user.create({ data: { id: 'owner', simulationData: '{"old":true}' } });
  await state.client.scenario.create({ data: { id: 's1', userId: 'owner', name: 'old', isDefault: true, data: '{"old":true}' } });
});

describe('scenario DELETE and active selection SQLite guard', () => {
  test('local selection rejects a pending reset without writing', async () => {
    await other.user.update({ where: { id: 'owner' }, data: { securityKeyResetPending: true } });
    const before = await other.user.findUniqueOrThrow({ where: { id: 'owner' } });
    const response = await activePut(new Request('http://localhost', { method: 'PUT', body: JSON.stringify({ scenarioId: 'local-x' }) }));
    expect(response.status).toBe(409);
    expect(await other.user.findUniqueOrThrow({ where: { id: 'owner' } })).toEqual(before);
  });
  test('local selection checks the user without changing it', async () => {
    const before = await other.user.findUniqueOrThrow({ where: { id: 'owner' } });
    const response = await activePut(new Request('http://localhost', { method: 'PUT', body: JSON.stringify({ scenarioId: 'local-x' }) }));
    expect(response.status).toBe(200);
    expect(await other.user.findUniqueOrThrow({ where: { id: 'owner' } })).toEqual(before);
    await other.scenario.deleteMany();
    await other.user.deleteMany();
    expect((await activePut(new Request('http://localhost', { method: 'PUT', body: JSON.stringify({ scenarioId: 'local-x' }) }))).status).toBe(404);
  });

  test('pending reset blocks active selection without changing either reference', async () => {
    await other.user.update({ where: { id: 'owner' }, data: { securityKeyResetPending: true } });
    const response = await activePut(new Request('http://localhost', { method: 'PUT', body: JSON.stringify({ scenarioId: 's1', compareScenarioIds: ['s1'] }) }));
    expect(response.status).toBe(409);
    const user = await other.user.findUniqueOrThrow({ where: { id: 'owner' } });
    expect(user.lastActiveScenarioId).toBeNull();
    expect(user.compareScenarioIds).toBeNull();
  });

  test('ordinary delete cleans both references and cleanup failure rolls back deletion', async () => {
    await other.scenario.update({ where: { id: 's1' }, data: { isDefault: false } });
    await other.user.update({ where: { id: 'owner' }, data: { lastActiveScenarioId: 's1', compareScenarioIds: '["s1"]' } });
    const transaction = state.client.$transaction.bind(state.client);
    const spy = vi.spyOn(state.client, '$transaction').mockImplementation((async (callback: (tx: unknown) => Promise<unknown>) =>
      transaction(async tx => callback(new Proxy(tx, { get(target, prop, receiver) {
        if (prop !== 'user') return Reflect.get(target, prop, receiver);
        return new Proxy(target.user, { get(user, op, recv) {
          if (op === 'update') return async () => { throw new Error('injected cleanup failure'); };
          return Reflect.get(user, op, recv);
        } });
      } })))) as never);
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect((await DELETE(new Request('http://localhost', { method: 'DELETE', headers: { 'X-Expected-User-Id': 'owner' } }), { params: Promise.resolve({ id: 's1' }) })).status).toBe(500);
      expect(await other.scenario.findUnique({ where: { id: 's1' } })).not.toBeNull();
      const user = await other.user.findUniqueOrThrow({ where: { id: 'owner' } });
      expect(user.lastActiveScenarioId).toBe('s1');
      expect(user.compareScenarioIds).toBe('["s1"]');
    } finally { spy.mockRestore(); errorLog.mockRestore(); }
    expect((await DELETE(new Request('http://localhost', { method: 'DELETE', headers: { 'X-Expected-User-Id': 'owner' } }), { params: Promise.resolve({ id: 's1' }) })).status).toBe(200);
    expect(await other.scenario.findUnique({ where: { id: 's1' } })).toBeNull();
    const user = await other.user.findUniqueOrThrow({ where: { id: 'owner' } });
    expect(user.lastActiveScenarioId).toBeNull();
    expect(user.compareScenarioIds).toBeNull();
  });

  test('active selection and reset serialize while the transaction holds its write lock', async () => {
    let release!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const transaction = state.client.$transaction.bind(state.client);
    const spy = vi.spyOn(state.client, '$transaction').mockImplementation((async (callback: (tx: unknown) => Promise<unknown>) =>
      transaction(async tx => callback(new Proxy(tx, { get(target, prop, receiver) {
        if (prop !== 'user') return Reflect.get(target, prop, receiver);
        return new Proxy(target.user, { get(user, op, recv) {
          if (op !== 'updateMany') return Reflect.get(user, op, recv);
          return async (...args: Parameters<typeof user.updateMany>) => {
            const result = await user.updateMany(...args);
            if ((args[0].data as { securityKeyResetPending?: boolean }).securityKeyResetPending === false) { entered(); await gate; }
            return result;
          };
        } });
      } })))) as never);
    try {
      const response = activePut(new Request('http://localhost', { method: 'PUT', body: JSON.stringify({ scenarioId: 's1', compareScenarioIds: ['s1'] }) }));
      await waiting;
      const reset = other.user.update({ where: { id: 'owner' }, data: { securityKeyResetPending: true } });
      expect(await Promise.race([reset.then(() => true), new Promise<false>(resolve => setTimeout(() => resolve(false), 100))])).toBe(false);
      release();
      expect((await response).status).toBe(200);
      await reset;
      const user = await other.user.findUniqueOrThrow({ where: { id: 'owner' } });
      expect(user.securityKeyResetPending).toBe(true);
      expect(user.lastActiveScenarioId).toBe('s1');
      expect(user.compareScenarioIds).toBe('["s1"]');
    } finally { release(); spy.mockRestore(); }
  });

  test('delete holds the write lock until reference cleanup commits', async () => {
    await other.scenario.update({ where: { id: 's1' }, data: { isDefault: false } });
    await other.user.update({ where: { id: 'owner' }, data: { lastActiveScenarioId: 's1', compareScenarioIds: '["s1"]' } });
    let release!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const transaction = state.client.$transaction.bind(state.client);
    const spy = vi.spyOn(state.client, '$transaction').mockImplementation((async (callback: (tx: unknown) => Promise<unknown>) =>
      transaction(async tx => callback(new Proxy(tx, { get(target, prop, receiver) {
        if (prop !== 'scenario') return Reflect.get(target, prop, receiver);
        return new Proxy(target.scenario, { get(scenario, op, recv) {
          if (op !== 'deleteMany') return Reflect.get(scenario, op, recv);
          return async (...args: Parameters<typeof scenario.deleteMany>) => {
            const result = await scenario.deleteMany(...args); entered(); await gate; return result;
          };
        } });
      } })))) as never);
    try {
      const response = DELETE(new Request('http://localhost', { method: 'DELETE', headers: { 'X-Expected-User-Id': 'owner' } }), { params: Promise.resolve({ id: 's1' }) });
      await waiting;
      const reset = other.user.update({ where: { id: 'owner' }, data: { securityKeyResetPending: true } });
      expect(await Promise.race([reset.then(() => true), new Promise<false>(resolve => setTimeout(() => resolve(false), 100))])).toBe(false);
      release();
      expect((await response).status).toBe(200);
      await reset;
      expect(await other.scenario.findUnique({ where: { id: 's1' } })).toBeNull();
      const user = await other.user.findUniqueOrThrow({ where: { id: 'owner' } });
      expect(user.securityKeyResetPending).toBe(true);
      expect(user.lastActiveScenarioId).toBeNull();
      expect(user.compareScenarioIds).toBeNull();
    } finally { release(); spy.mockRestore(); }
  });

  test('active selection rejects reset started after ownership preflight', async () => {
    const original = state.client.scenario.findUnique.bind(state.client.scenario);
    const spy = vi.spyOn(state.client.scenario, 'findUnique').mockImplementation((async (...args: Parameters<typeof original>) => {
      const scenario = await original(...args);
      await other.user.update({ where: { id: 'owner' }, data: { securityKeyResetPending: true } });
      return scenario;
    }) as never);
    try {
      const response = await activePut(new Request('http://localhost', { method: 'PUT', body: JSON.stringify({ scenarioId: 's1', compareScenarioIds: ['s1'] }) }));
      expect(response.status).toBe(409);
      const user = await other.user.findUniqueOrThrow({ where: { id: 'owner' } });
      expect(user.lastActiveScenarioId).toBeNull();
      expect(user.compareScenarioIds).toBeNull();
    } finally { spy.mockRestore(); }
  });

  test('active selection rechecks ownership after preflight and rolls back the guard', async () => {
    const original = state.client.scenario.findUnique.bind(state.client.scenario);
    const spy = vi.spyOn(state.client.scenario, 'findUnique').mockImplementation((async (...args: Parameters<typeof original>) => {
      const scenario = await original(...args);
      await other.scenario.delete({ where: { id: 's1' } });
      return scenario;
    }) as never);
    try {
      const before = await other.user.findUniqueOrThrow({ where: { id: 'owner' } });
      const response = await activePut(new Request('http://localhost', { method: 'PUT', body: JSON.stringify({ scenarioId: 's1' }) }));
      expect(response.status).toBe(404);
      const after = await other.user.findUniqueOrThrow({ where: { id: 'owner' } });
      expect(after).toEqual(before);
    } finally { spy.mockRestore(); }
  });

  test('reset beginning after DELETE preflight prevents deletion and cleanup', async () => {
    await other.scenario.update({ where: { id: 's1' }, data: { isDefault: false } });
    await other.user.update({ where: { id: 'owner' }, data: { lastActiveScenarioId: 's1', compareScenarioIds: '["s1"]' } });
    const original = state.client.user.findUnique.bind(state.client.user);
    const spy = vi.spyOn(state.client.user, 'findUnique').mockImplementation((async (...args: Parameters<typeof original>) => {
      const user = await original(...args);
      await other.user.update({ where: { id: 'owner' }, data: { securityKeyResetPending: true } });
      return user;
    }) as never);
    try {
      const response = await DELETE(new Request('http://localhost', { method: 'DELETE', headers: { 'X-Expected-User-Id': 'owner' } }), { params: Promise.resolve({ id: 's1' }) });
      expect(response.status).toBe(409);
      expect(await other.scenario.findUnique({ where: { id: 's1' } })).not.toBeNull();
      const user = await other.user.findUniqueOrThrow({ where: { id: 'owner' } });
      expect(user.lastActiveScenarioId).toBe('s1');
      expect(user.compareScenarioIds).toBe('["s1"]');
    } finally { spy.mockRestore(); }
  });
});

describe('scenario PUT SQLite concurrency', () => {
  test('empty update returns the owned scenario without changing either row', async () => {
    const scenario = await other.scenario.findUniqueOrThrow({ where: { id: 's1' } });
    const user = await other.user.findUniqueOrThrow({ where: { id: 'owner' } });
    const response = await PUT(new Request('http://localhost', { method: 'PUT', headers: { 'X-Expected-User-Id': 'owner' }, body: '{}' }), { params: Promise.resolve({ id: 's1' }) });
    expect(response.status).toBe(200);
    expect((await response.json()).data).toMatchObject({ id: 's1', data: { old: true } });
    expect(await other.scenario.findUniqueOrThrow({ where: { id: 's1' } })).toEqual(scenario);
    expect(await other.user.findUniqueOrThrow({ where: { id: 'owner' } })).toEqual(user);
  });
  test('empty update rechecks reset and deletion after body reading', async () => {
    const request = new Request('http://localhost', { method: 'PUT', headers: { 'X-Expected-User-Id': 'owner' } });
    request.json = async () => {
      await other.user.update({ where: { id: 'owner' }, data: { securityKeyResetPending: true } });
      return {};
    };
    expect((await PUT(request, { params: Promise.resolve({ id: 's1' }) })).status).toBe(409);
    await other.user.update({ where: { id: 'owner' }, data: { securityKeyResetPending: false } });
    const deletedRequest = new Request('http://localhost', { method: 'PUT', headers: { 'X-Expected-User-Id': 'owner' } });
    deletedRequest.json = async () => { await other.scenario.delete({ where: { id: 's1' } }); return {}; };
    expect((await PUT(deletedRequest, { params: Promise.resolve({ id: 's1' }) })).status).toBe(404);
    expect((await other.user.findUniqueOrThrow({ where: { id: 'owner' } })).simulationData).toBe('{"old":true}');
  });

  test('ordinary default update commits the scenario and mirror together', async () => {
    const response = await PUT(new Request('http://localhost/api/scenarios/s1', {
      method: 'PUT', headers: { 'X-Expected-User-Id': 'owner' }, body: JSON.stringify({ data: { changed: true } }),
    }), { params: Promise.resolve({ id: 's1' }) });
    expect(response.status).toBe(200);
    expect((await other.scenario.findUniqueOrThrow({ where: { id: 's1' } })).data).toBe('{"changed":true}');
    expect((await other.user.findUniqueOrThrow({ where: { id: 'owner' } })).simulationData).toBe('{"changed":true}');
  });

  test('a scenario removed during body reading returns 404 without touching the mirror', async () => {
    const request = new Request('http://localhost/api/scenarios/s1', { method: 'PUT', headers: { 'X-Expected-User-Id': 'owner' } });
    request.json = async () => {
      await other.scenario.delete({ where: { id: 's1' } });
      return { data: { changed: true } };
    };
    expect((await PUT(request, { params: Promise.resolve({ id: 's1' }) })).status).toBe(404);
    expect((await other.user.findUniqueOrThrow({ where: { id: 'owner' } })).simulationData).toBe('{"old":true}');
  });

  test('reset starts while request body is being read: neither scenario nor mirror changes', async () => {
    let release!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const request = new Request('http://localhost/api/scenarios/s1', { method: 'PUT', headers: { 'X-Expected-User-Id': 'owner' } });
    request.json = async () => { entered(); await gate; return { data: { changed: true } }; };
    const response = PUT(request, { params: Promise.resolve({ id: 's1' }) });
    await waiting;
    await other.user.update({ where: { id: 'owner' }, data: { securityKeyResetPending: true } });
    release();
    expect((await response).status).toBe(409);
    expect((await other.scenario.findUniqueOrThrow({ where: { id: 's1' } })).data).toBe('{"old":true}');
    expect((await other.user.findUniqueOrThrow({ where: { id: 'owner' } })).simulationData).toBe('{"old":true}');
  });

  test('a reset racing after the scenario write cannot split the mirror from it', async () => {
    let release!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const transaction = state.client.$transaction.bind(state.client);
    const spy = vi.spyOn(state.client, '$transaction').mockImplementation((async (callback: (tx: unknown) => Promise<unknown>) =>
      transaction(async tx => callback(new Proxy(tx, {
        get(target, prop, receiver) {
          if (prop !== 'scenario') return Reflect.get(target, prop, receiver);
          return new Proxy(target.scenario, {
            get(scenario, operation, scenarioReceiver) {
              if (operation !== 'updateMany') return Reflect.get(scenario, operation, scenarioReceiver);
              return async (...args: Parameters<typeof scenario.updateMany>) => {
                const result = await scenario.updateMany(...args);
                entered();
                await gate;
                return result;
              };
            },
          });
        },
      })))) as never);
    try {
      const response = PUT(new Request('http://localhost/api/scenarios/s1', {
        method: 'PUT', headers: { 'X-Expected-User-Id': 'owner' }, body: JSON.stringify({ data: { changed: true } }),
      }), { params: Promise.resolve({ id: 's1' }) });
      await waiting;
      const reset = other.user.update({ where: { id: 'owner' }, data: { securityKeyResetPending: true } });
      const early = await Promise.race([reset.then(() => true), new Promise<false>(resolve => setTimeout(() => resolve(false), 100))]);
      expect(early).toBe(false);
      release();
      expect((await response).status).toBe(200);
      await reset;
      const scenario = await other.scenario.findUniqueOrThrow({ where: { id: 's1' } });
      const user = await other.user.findUniqueOrThrow({ where: { id: 'owner' } });
      expect(user.securityKeyResetPending).toBe(true);
      expect(scenario.data).toBe('{"changed":true}');
      expect(user.simulationData).toBe(scenario.data);
    } finally {
      release();
      spy.mockRestore();
    }
  });
});
