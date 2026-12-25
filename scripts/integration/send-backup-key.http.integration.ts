// send-backup-key 실제 HTTP 경계 통합 테스트.
// 단위 테스트는 next-auth/next를 mock하므로 쿠키 세션→getAppSession 경계를 증명하지
// 못한다. 이 파일은 격리 복사 프로젝트에서 실제 next build/start, 임시 SQLite,
// 실제 NextAuth credentials 로그인, 127.0.0.1 전용 fake SMTP로 경계를 확인한다.
// 실행 전제(외부 네트워크 차단)는 이 코드가 만들지 않는다 — 아래 opt-in 가드가
// 운영자가 OS 수준 차단(unshare/container/VM 등)을 별도로 검증했다는 확인 없이는
// 어떤 자식 프로세스도 실행하지 않는다. 이 호스트에서 unshare/docker/bwrap이
// 없으면 이 테스트는 의도적으로 실행을 거절한다.
// A/A 500 원인은 실제 서버 로그 없이 단정하지 않는다. fake SMTP는 정적으로
// 검토된 범위(EHLO/HELO, AUTH LOGIN 2단계·AUTH PLAIN, MAIL/RCPT/DATA, RSET,
// NOOP, QUIT; STARTTLS·암호화 없음)만 지원하며, 그 외 동작은 미보장이다.
// 실행: NEXTLIFE_INTEGRATION_ISOLATION_CONFIRMED=1
//       NEXTLIFE_INTEGRATION_ISOLATION_EVIDENCE='<검증 방법/시각/근거>' npx vitest run --config vitest.integration.config.ts
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcrypt';

const ROOT = path.resolve(process.cwd());
const A = { id: 'integration-user-a', email: 'a@example.invalid', securityKey: 'AAA111' };
const B = { id: 'integration-user-b', email: 'b@example.invalid', securityKey: 'BBB222' };
const NEW_KEY = 'CCC333';
const TEST_NEXTAUTH_SECRET = 'integration-test-only-secret-0123456789-abcdef';

const TIMEOUTS = { prismaMs: 120_000, buildMs: 600_000, seedMs: 120_000, serverReadyMs: 120_000, fetchMs: 15_000, killMs: 5_000 } as const;

let tmpDir = '';
let tmpHome = '';
let tmpTmp = '';
let projectCopy = '';
let dbPath = '';
let databaseUrl = '';
let port = 0;
let smtpPort = 0;
let server: ChildProcess | undefined;
let smtpServer: net.Server | undefined;
const smtpSockets = new Set<net.Socket>();
const receivedMails: { rcpt: string[]; data: string }[] = [];
let prisma: PrismaClient | undefined;
let seedVerifier: PrismaClient | undefined;
let serverEnv: Record<string, string> = {};
let serverLogTail: string[] = [];
let cleanedUp = false;

function fail(msg: string): never { throw new Error(msg); }

// --- 격리 opt-in -------------------------------------------------------------
function requireIsolationOptIn(): void {
  if (process.env.NEXTLIFE_INTEGRATION_ISOLATION_CONFIRMED !== '1') {
    fail('Refusing to run integration harness: NEXTLIFE_INTEGRATION_ISOLATION_CONFIRMED=1 is required. ' +
      'This harness does not create OS network isolation itself; confirm external network blocking was verified separately first.');
  }
  const evidence = process.env.NEXTLIFE_INTEGRATION_ISOLATION_EVIDENCE ?? '';
  if (evidence.trim().length < 20) {
    fail('Refusing to run integration harness: NEXTLIFE_INTEGRATION_ISOLATION_EVIDENCE must describe how external-network blocking was verified (>= 20 chars).');
  }
}

// --- 경로 검증: realpath + lstat, 심링크 거부 --------------------------------
function assertRealDirNoSymlink(p: string, label: string): string {
  let stat: fs.Stats;
  try { stat = fs.lstatSync(p); } catch { fail(`${label} does not exist: ${p}`); }
  if (!stat!.isDirectory() || stat!.isSymbolicLink()) fail(`${label} must be a real directory, not a symlink: ${p}`);
  return fs.realpathSync(p);
}
function assertInside(child: string, parentReal: string, label: string): void {
  const real = fs.realpathSync(child);
  if (real !== parentReal && !real.startsWith(parentReal + path.sep)) fail(`${label} escapes trusted parent: ${real}`);
}
function createScratchDir(): void {
  const base = process.env.NEXTLIFE_INTEGRATION_SCRATCH ?? os.tmpdir();
  const scratchReal = assertRealDirNoSymlink(base, 'trusted scratch base');
  if (scratchReal === ROOT || scratchReal.startsWith(ROOT + path.sep) || ROOT.startsWith(scratchReal + path.sep)) {
    fail('trusted scratch base must not be inside (or contain) the worktree');
  }
  tmpDir = fs.mkdtempSync(path.join(scratchReal, 'nextlife-backup-key-http-'));
  if (!path.basename(tmpDir).startsWith('nextlife-backup-key-http-')) fail('mkdtemp prefix mismatch');
  // mkdtemp 경로는 realpath 기준이어야 하며 심링크가 아니어야 한다.
  const tmpStat = fs.lstatSync(tmpDir);
  if (!tmpStat.isDirectory() || tmpStat.isSymbolicLink()) fail('mkdtemp result is not a real directory');
  assertInside(tmpDir, scratchReal, 'scratch dir');
  tmpHome = path.join(tmpDir, 'home');
  tmpTmp = path.join(tmpDir, 'tmp');
  projectCopy = path.join(tmpDir, 'project');
  for (const d of [tmpHome, tmpTmp, projectCopy]) {
    fs.mkdirSync(d, { recursive: false, mode: 0o700 });
    assertRealDirNoSymlink(d, 'isolated subdir');
    assertInside(d, fs.realpathSync(tmpDir), 'isolated subdir');
  }
  dbPath = path.join(tmpDir, 'integration.db');
  databaseUrl = `file:${dbPath}`;
}

// 테스트 전용 복사본: .env*, .git, node_modules, .next, 산출물은 제외한다.
// node_modules만 검증된 실제 대상을 가리키는 명시적 심링크로 연결한다(빌드 쓰기는
// 복사본 .next에만 발생). 복사본 안에 허용된 링크 외 심링크나 .env가 있으면 거부한다.
function copyProject(): void {
  const nodeModulesReal = assertRealDirNoSymlink(path.join(ROOT, 'node_modules'), 'ROOT node_modules');
  const excluded = new Set(['.git', 'node_modules', '.next', 'coverage', 'dist', 'out', '.turbo']);
  fs.cpSync(ROOT, projectCopy, {
    recursive: true,
    dereference: false,
    filter: (src) => {
      const rel = path.relative(ROOT, src);
      if (!rel) return true;
      const parts = rel.split(path.sep);
      if (parts.some((p) => excluded.has(p))) return false;
      if (path.basename(src).startsWith('.env')) return false;
      if (path.basename(src).endsWith('.db')) return false;
      return true;
    },
  });
  fs.symlinkSync(nodeModulesReal, path.join(projectCopy, 'node_modules'), 'dir');
  const allowedLink = path.join(projectCopy, 'node_modules');
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        if (full !== allowedLink) fail(`unexpected symlink in project copy: ${full}`);
        if (fs.realpathSync(full) !== nodeModulesReal) fail('node_modules link target mismatch');
        continue;
      }
      if (entry.name.startsWith('.env')) fail(`.env file leaked into project copy: ${full}`);
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(projectCopy);
  if (fs.existsSync(path.join(projectCopy, '.next'))) fail('project copy must not contain a shared .next');
}

// --- 포트 ---------------------------------------------------------------------
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      if (!address || typeof address === 'string') return reject(new Error('no free port'));
      const free = address.port;
      probe.close((err) => (err ? reject(err) : resolve(free))); // close 완료를 기다려 재사용 경합 제거
    });
  });
}
function assertPortFree(p: number, label: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: '127.0.0.1', port: p });
    sock.setTimeout(1_000);
    sock.once('connect', () => { sock.destroy(); reject(new Error(`${label} port ${p} is already in use`)); });
    sock.once('timeout', () => { sock.destroy(); resolve(); });
    sock.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ECONNREFUSED') resolve(); else reject(err);
    });
  });
}

// --- env allowlist -------------------------------------------------------------
const EXPECTED_ENV_KEYS = [
  'PATH', 'HOME', 'TMPDIR', 'NODE_ENV', 'DATABASE_URL', 'NEXTAUTH_SECRET', 'NEXTAUTH_URL', 'PORT',
  'SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASSWORD', 'EMAIL_FROM',
  'NEXT_TELEMETRY_DISABLED', 'NEXTLIFE_INTEGRATION_SEED', 'NEXTLIFE_INTEGRATION_EXPECTED_DB_PATH',
].sort();
function buildServerEnv(): Record<string, string> {
  if (!process.env.PATH) fail('PATH is required to locate node_modules/.bin');
  const env: Record<string, string> = {
    PATH: process.env.PATH, HOME: tmpHome, TMPDIR: tmpTmp,
    NODE_ENV: 'production', DATABASE_URL: databaseUrl,
    NEXTAUTH_SECRET: TEST_NEXTAUTH_SECRET, NEXTAUTH_URL: `http://127.0.0.1:${port}`, PORT: String(port),
    SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtpPort), SMTP_USER: '', SMTP_PASSWORD: '',
    EMAIL_FROM: 'test@example.invalid', NEXT_TELEMETRY_DISABLED: '1',
    NEXTLIFE_INTEGRATION_SEED: '1', NEXTLIFE_INTEGRATION_EXPECTED_DB_PATH: dbPath,
  };
  validateServerEnv(env);
  return env;
}
function validateServerEnv(env: Record<string, string>): void {
  const f = (m: string): never => fail(`Refusing to start integration server: ${m}`);
  if (JSON.stringify(Object.keys(env).sort()) !== JSON.stringify(EXPECTED_ENV_KEYS)) f('env key set must exactly match the allowlist');
  if (env.DATABASE_URL !== databaseUrl || path.basename(dbPath) !== 'integration.db') f('DATABASE_URL must be the isolated integration.db');
  if (!fs.realpathSync(tmpDir).startsWith(fs.realpathSync(path.dirname(tmpDir)) + path.sep)) f('scratch realpath check failed');
  if (env.HOME !== tmpHome || env.TMPDIR !== tmpTmp) f('HOME/TMPDIR must be isolated subdirs');
  if (env.SMTP_HOST !== '127.0.0.1' || Number(env.SMTP_PORT) !== smtpPort || port === smtpPort) f('SMTP/HTTP ports must be distinct loopback ports');
  if (env.NEXTAUTH_SECRET !== TEST_NEXTAUTH_SECRET || env.NEXTAUTH_SECRET.length < 32) f('test secret mismatch');
  if (env.NEXTAUTH_URL !== `http://127.0.0.1:${port}` || Number(env.PORT) !== port) f('NEXTAUTH_URL/PORT mismatch');
  if (env.NODE_ENV !== 'production' || env.SMTP_USER !== '' || env.SMTP_PASSWORD !== '' || env.EMAIL_FROM !== 'test@example.invalid') f('test-only values required');
  if ('NEXT_PUBLIC_DEV_MODE' in env || 'DEV_NEXTAUTH_URL' in env || 'DEV_MODE' in env) f('dev-mode env leak');
}

// --- 단계별 timeout이 있는 자식 실행 ------------------------------------------
function runStage(cmd: string, args: string[], env: Record<string, string>, label: string, timeoutMs: number): void {
  const result = spawnSync(cmd, args, {
    cwd: projectCopy, env: env as NodeJS.ProcessEnv,
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 10 * 1024 * 1024,
  });
  if (result.error) fail(`${label} did not complete (${result.error.message}, timeout ${timeoutMs}ms)\n${result.stdout ?? ''}\n${result.stderr ?? ''}`);
  if (result.signal) fail(`${label} was killed by signal ${result.signal} (timeout ${timeoutMs}ms)\n${result.stdout ?? ''}\n${result.stderr ?? ''}`);
  if (result.status !== 0) fail(`${label} failed (${result.status})\n${result.stdout ?? ''}\n${result.stderr ?? ''}`);
}

async function waitForChildExit(proc: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (proc.exitCode !== null || proc.signalCode !== null) return true;
  return new Promise((resolve) => {
    const timer = setTimeout(() => { cleanupListeners(); resolve(proc.exitCode !== null || proc.signalCode !== null); }, timeoutMs);
    const done = () => { cleanupListeners(); resolve(true); };
    const cleanupListeners = () => { clearTimeout(timer); proc.off('exit', done); proc.off('close', done); };
    proc.once('exit', done); proc.once('close', done);
  });
}
async function terminateChild(proc: ChildProcess, label: string): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  proc.kill('SIGTERM');
  if (await waitForChildExit(proc, TIMEOUTS.killMs)) return;
  proc.kill('SIGKILL');
  if (!(await waitForChildExit(proc, TIMEOUTS.killMs))) fail(`${label} did not exit after SIGKILL`);
}

function loopbackFetch(url: string, init?: RequestInit): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUTS.fetchMs) });
}
function parseSetCookies(headers: Headers): string[] {
  const raw = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
  const fallback = raw.length === 0 ? (headers.get('set-cookie') ?? '').split(/,(?=[^;]+?=)/) : [];
  return (raw.length > 0 ? raw : fallback).map((c) => c.split(';')[0].trim()).filter(Boolean);
}
async function login(email: string, securityKey: string): Promise<{ cookie: string; sessionUserId: string }> {
  const csrfResponse = await loopbackFetch(`http://127.0.0.1:${port}/api/auth/csrf`);
  expect(csrfResponse.status).toBe(200);
  const { csrfToken } = (await csrfResponse.json()) as { csrfToken: string };
  const csrfCookie = parseSetCookies(csrfResponse.headers)[0] ?? '';
  const callback = await loopbackFetch(`http://127.0.0.1:${port}/api/auth/callback/credentials`, {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: csrfCookie },
    body: new URLSearchParams({ csrfToken, email, securityKey, json: 'true' }).toString(),
  });
  const sessionCookie = parseSetCookies(callback.headers).find((c) => c.startsWith('next-auth.session-token='));
  expect(sessionCookie, `login for ${email} did not set a session cookie (status ${callback.status})`).toBeTruthy();
  const sessionResponse = await loopbackFetch(`http://127.0.0.1:${port}/api/auth/session`, { headers: { Cookie: sessionCookie! } });
  expect(sessionResponse.status).toBe(200);
  const session = (await sessionResponse.json()) as { user?: { id?: string } };
  expect(session.user?.id, `session for ${email} has no user id`).toBeTruthy();
  return { cookie: sessionCookie!, sessionUserId: session.user!.id! };
}
async function postBackupKey(cookie: string | undefined, expectedUserId: string | undefined, key: string): Promise<Response> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cookie) headers.Cookie = cookie;
  if (expectedUserId !== undefined) headers['X-Expected-User-Id'] = expectedUserId;
  return loopbackFetch(`http://127.0.0.1:${port}/api/user/send-backup-key`, { method: 'POST', headers, body: JSON.stringify({ key }) });
}
async function securityKeyHash(userId: string): Promise<string | null> {
  const user = await prisma!.user.findUnique({ where: { id: userId }, select: { securityKeyHash: true } });
  return user?.securityKeyHash ?? null;
}
async function waitForServer(): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < TIMEOUTS.serverReadyMs) {
    if (server && (server.exitCode !== null || server.signalCode !== null)) {
      fail(`next start exited early (code ${server.exitCode}, signal ${server.signalCode})\n${serverLogTail.join('\n')}`);
    }
    try {
      const response = await loopbackFetch(`http://127.0.0.1:${port}/api/auth/csrf`);
      if (response.status === 200) return;
    } catch { /* listen 전 */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  fail(`next start did not become ready on 127.0.0.1 (port ${port})\n${serverLogTail.join('\n')}`);
}

// 시드 후, 별도 PrismaClient로 독립 검증(시드 스크립트 자체 검증과 이중 확인).
async function verifySeedIndependently(): Promise<void> {
  seedVerifier = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    const rows = await seedVerifier.user.findMany({ orderBy: { id: 'asc' } });
    expect(rows.map((r) => r.id)).toEqual([A.id, B.id]);
    for (const user of [A, B]) {
      const row = rows.find((r) => r.id === user.id)!;
      expect(row.email).toBe(user.email);
      expect(row.securityKeyResetPending).toBe(false);
      expect(row.emailVerified).not.toBeNull();
      expect(row.securityKeyHash).toBeTruthy();
      expect(await bcrypt.compare(user.securityKey, row.securityKeyHash!)).toBe(true);
    }
  } finally {
    await seedVerifier.$disconnect().catch(() => undefined);
    seedVerifier = undefined;
  }
}

async function closeFakeSmtp(): Promise<void> {
  if (!smtpServer) return;
  const srv = smtpServer; smtpServer = undefined;
  for (const sock of smtpSockets) sock.destroy();
  const closed = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), TIMEOUTS.killMs);
    srv.close(() => { clearTimeout(timer); resolve(true); });
  });
  if (!closed || srv.listening || smtpSockets.size !== 0) fail('fake SMTP did not fully close (listening or open sockets remain)');
}

async function cleanupResources(): Promise<void> {
  if (cleanedUp) return;
  cleanedUp = true;
  await prisma?.$disconnect().catch(() => undefined); prisma = undefined;
  await seedVerifier?.$disconnect().catch(() => undefined); seedVerifier = undefined;
  if (server) { const proc = server; server = undefined; await terminateChild(proc, 'next start'); }
  await closeFakeSmtp();
  if (tmpDir) {
    try {
      const stat = fs.lstatSync(tmpDir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) fail('refusing to remove non-real scratch dir');
      if (!path.basename(tmpDir).startsWith('nextlife-backup-key-http-')) fail('refusing to remove unexpected scratch dir');
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (e) { if (tmpDir && !fs.existsSync(tmpDir)) return; throw e; }
    tmpDir = '';
  }
}

// fake SMTP: 정적으로 검토된 범위만. AUTH LOGIN은 사용자명/비밀번호 2단계,
// AUTH PLAIN은 초기 응답 처리. DATA의 dot-unstuffing 적용. STARTTLS 없음.
function startFakeSmtp(): Promise<void> {
  return new Promise((resolve, reject) => {
    smtpServer = net.createServer((socket) => {
      smtpSockets.add(socket);
      socket.once('close', () => smtpSockets.delete(socket));
      let buffer = ''; let inData = false; let dataLines: string[] = []; let rcpt: string[] = []; let authStage: '' | 'login-user' = '';
      socket.write('220 127.0.0.1 ESMTP integration stub\r\n');
      socket.on('error', () => undefined);
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let idx: number;
        while ((idx = buffer.indexOf('\r\n')) >= 0) {
          const line = buffer.slice(0, idx); buffer = buffer.slice(idx + 2);
          if (authStage === 'login-user') { authStage = ''; socket.write('334 cGFzc3dvcmQ6\r\n'); continue; }
          if (inData) {
            if (line === '.') { inData = false; receivedMails.push({ rcpt, data: dataLines.join('\r\n') }); dataLines = []; rcpt = []; socket.write('250 OK queued (integration stub)\r\n'); }
            else dataLines.push(line.startsWith('..') ? line.slice(1) : line);
            continue;
          }
          const [verb, ...rest] = line.split(' ');
          switch (verb.toUpperCase()) {
            case 'EHLO': case 'HELO': socket.write('250-127.0.0.1\r\n250-AUTH LOGIN PLAIN\r\n250 OK\r\n'); break;
            case 'AUTH':
              if (rest[0]?.toUpperCase() === 'LOGIN') { if (rest[1]) socket.write('334 cGFzc3dvcmQ6\r\n'); else { authStage = 'login-user'; socket.write('334 VXNlcm5hbWU6\r\n'); } }
              else if (rest[0]?.toUpperCase() === 'PLAIN') socket.write('235 Authentication successful\r\n');
              else socket.write('504 Unsupported authentication mechanism\r\n');
              break;
            case 'MAIL': socket.write('250 OK\r\n'); break;
            case 'RCPT': rcpt.push(rest.join(' ')); socket.write('250 OK\r\n'); break;
            case 'DATA': inData = true; socket.write('354 End data with <CR><LF>.<CR><LF>\r\n'); break;
            case 'RSET': rcpt = []; socket.write('250 OK\r\n'); break;
            case 'NOOP': socket.write('250 OK\r\n'); break;
            case 'QUIT': socket.write('221 Bye\r\n'); socket.end(); break;
            default: socket.write('500 Unrecognized command\r\n');
          }
        }
      });
    });
    smtpServer.once('error', reject);
    smtpServer.listen(smtpPort, '127.0.0.1', () => resolve());
  });
}

describe('POST /api/user/send-backup-key — 실제 HTTP 경계', () => {
  beforeAll(async () => {
    try {
      requireIsolationOptIn(); // 어떤 디렉터리/자식 실행보다 먼저
      createScratchDir();
      copyProject();
      port = await freePort(); smtpPort = await freePort();
      if (port === smtpPort) fail('HTTP/SMTP ports collided');
      await assertPortFree(port, 'HTTP'); await assertPortFree(smtpPort, 'SMTP');
      serverEnv = buildServerEnv(); // 자식 실행 전 allowlist 검증
      runStage(path.join(projectCopy, 'node_modules/.bin/prisma'), ['db', 'push', '--schema', 'prisma/schema.prisma', '--skip-generate'], serverEnv, 'prisma db push', TIMEOUTS.prismaMs);
      runStage(path.join(projectCopy, 'node_modules/.bin/next'), ['build', '--webpack'], serverEnv, 'next build', TIMEOUTS.buildMs);
      runStage(process.execPath, ['scripts/integration/seed-backup-key-http.mjs'], serverEnv, 'seed integration users', TIMEOUTS.seedMs);
      await verifySeedIndependently();
      prisma = new PrismaClient({ datasourceUrl: databaseUrl });
      await startFakeSmtp();
      await assertPortFree(port, 'HTTP (pre-start)');
      server = spawn(path.join(projectCopy, 'node_modules/.bin/next'), ['start', '-p', String(port), '-H', '127.0.0.1'], {
        cwd: projectCopy, env: serverEnv as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'],
      });
      const onData = (chunk: Buffer) => {
        for (const line of chunk.toString('utf8').split('\n')) if (line) serverLogTail.push(line);
        if (serverLogTail.length > 200) serverLogTail = serverLogTail.slice(-200);
      };
      server.stdout?.on('data', onData); server.stderr?.on('data', onData);
      await waitForServer();
    } catch (error) {
      await cleanupResources();
      throw error;
    }
  }, TIMEOUTS.buildMs + TIMEOUTS.prismaMs + TIMEOUTS.seedMs + TIMEOUTS.serverReadyMs + 60_000);

  afterAll(async () => { await cleanupResources(); });

  test('A 헤더 + B 쿠키는 409이며 B 해시와 메일이 변하지 않는다', async () => {
    const bHashBefore = await securityKeyHash(B.id);
    expect(bHashBefore).toBeTruthy();
    const bLogin = await login(B.email, B.securityKey);
    expect(bLogin.sessionUserId).toBe(B.id);
    const response = await postBackupKey(bLogin.cookie, A.id, NEW_KEY);
    expect(response.status).toBe(409);
    expect(await securityKeyHash(B.id)).toBe(bHashBefore);
    expect(receivedMails).toHaveLength(0);
  }, TIMEOUTS.fetchMs * 4);

  test('헤더 누락은 실제 세션에서도 428이다', async () => {
    const aHashBefore = await securityKeyHash(A.id);
    const aLogin = await login(A.email, A.securityKey);
    expect(aLogin.sessionUserId).toBe(A.id);
    const response = await postBackupKey(aLogin.cookie, undefined, NEW_KEY);
    expect(response.status).toBe(428);
    expect(await securityKeyHash(A.id)).toBe(aHashBefore);
    expect(receivedMails).toHaveLength(0);
  }, TIMEOUTS.fetchMs * 4);

  test('A 헤더 + A 쿠키는 200이며 해시가 바뀌고 메일이 1통 간다', async () => {
    const aHashBefore = await securityKeyHash(A.id);
    const aLogin = await login(A.email, A.securityKey);
    expect(aLogin.sessionUserId).toBe(A.id);
    const response = await postBackupKey(aLogin.cookie, A.id, NEW_KEY);
    expect(response.status).toBe(200);
    const aHashAfter = await securityKeyHash(A.id);
    expect(aHashAfter).toBeTruthy();
    expect(aHashAfter).not.toBe(aHashBefore);
    expect(await bcrypt.compare(NEW_KEY, aHashAfter!)).toBe(true);
    expect(receivedMails).toHaveLength(1);
    expect(receivedMails[0].rcpt.join(' ')).toContain(A.email);
    expect(receivedMails[0].data).toContain(NEW_KEY);
  }, TIMEOUTS.fetchMs * 4);
});
