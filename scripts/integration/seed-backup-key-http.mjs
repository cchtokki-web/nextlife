// 통합 테스트 전용 시드 스크립트. 실제 운영 DB·실제 계정을 절대 사용하지 않는다.
// 하네스가 만드는 격리 복사본에서만 실행되며, DATABASE_URL이 하네스가 명시한
// 격리 임시 DB와 정확히 일치할 때만 동작한다. 자체 검증까지 마쳐야 성공으로 본다.
import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcrypt';
import * as fs from 'node:fs';
import * as path from 'node:path';

function refuse(msg) {
  throw new Error(`Refusing to seed integration users: ${msg}`);
}

if (process.env.NEXTLIFE_INTEGRATION_SEED !== '1') {
  refuse('NEXTLIFE_INTEGRATION_SEED=1 (explicit harness opt-in) is required');
}

const expectedDbPath = process.env.NEXTLIFE_INTEGRATION_EXPECTED_DB_PATH;
if (!expectedDbPath || !path.isAbsolute(expectedDbPath)) {
  refuse('NEXTLIFE_INTEGRATION_EXPECTED_DB_PATH must be an absolute path');
}
const databaseUrl = process.env.DATABASE_URL;
if (databaseUrl !== `file:${expectedDbPath}`) {
  refuse('DATABASE_URL must exactly equal file:<NEXTLIFE_INTEGRATION_EXPECTED_DB_PATH>');
}

// 격리 디렉터리 이름/파일명만 허용하고, 심링크를 거치지 않는 실제 경로인지 확인한다.
if (!path.basename(path.dirname(expectedDbPath)).startsWith('nextlife-backup-key-http-')) {
  refuse('DB parent must be a nextlife-backup-key-http-* scratch dir');
}
if (path.basename(expectedDbPath) !== 'integration.db') {
  refuse('DB basename must be integration.db');
}
for (const segment of expectedDbPath.split(path.sep)) {
  if (segment === 'prisma' || segment === 'dev.db') refuse(`forbidden path segment ${segment}`);
}
let dbStat;
try {
  dbStat = fs.lstatSync(expectedDbPath);
} catch {
  refuse('DB file does not exist yet (prisma db push must run first)');
}
if (!dbStat.isFile() || dbStat.isSymbolicLink()) refuse('DB must be a regular file, not a symlink');
let dbReal;
try {
  dbReal = fs.realpathSync(expectedDbPath);
} catch {
  refuse('DB realpath cannot be resolved');
}
if (dbReal !== path.resolve(expectedDbPath)) {
  refuse('DB realpath differs from the declared path (symlink component present)');
}
// 임시 HOME/TMPDIR도 같은 격리 디렉터리 아래여야 한다.
for (const key of ['HOME', 'TMPDIR']) {
  const value = process.env[key];
  if (!value) refuse(`${key} must be set to an isolated directory`);
  let real;
  try { real = fs.realpathSync(value); } catch { refuse(`${key} realpath cannot be resolved`); }
  if (!real.startsWith(path.resolve(path.dirname(expectedDbPath)) + path.sep)) {
    refuse(`${key} must be inside the integration scratch dir`);
  }
}

const USERS = [
  { id: 'integration-user-a', email: 'a@example.invalid', securityKey: 'AAA111' },
  { id: 'integration-user-b', email: 'b@example.invalid', securityKey: 'BBB222' },
];

const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
try {
  for (const user of USERS) {
    await prisma.user.upsert({
      where: { id: user.id },
      create: {
        id: user.id,
        email: user.email,
        name: `Integration ${user.id.slice(-1).toUpperCase()}`,
        securityKeyHash: await bcrypt.hash(user.securityKey, 12),
        securityKeyResetPending: false,
        emailVerified: new Date(),
      },
      update: {
        email: user.email,
        securityKeyHash: await bcrypt.hash(user.securityKey, 12),
        securityKeyResetPending: false,
        emailVerified: new Date(),
      },
    });
  }
  // 시드 성공 주장 전 독립 검증: 정확히 A/B 두 명, 해시가 원본 키와 일치, 보류 아님.
  const rows = await prisma.user.findMany({ orderBy: { id: 'asc' } });
  if (rows.length !== USERS.length) refuse(`expected ${USERS.length} seeded users, found ${rows.length}`);
  for (const user of USERS) {
    const row = rows.find((r) => r.id === user.id);
    if (!row || row.email !== user.email) refuse(`seeded user ${user.id} missing or email mismatch`);
    if (row.securityKeyResetPending !== false) refuse(`seeded user ${user.id} is reset-pending`);
    if (!(await bcrypt.compare(user.securityKey, row.securityKeyHash))) {
      refuse(`seeded user ${user.id} hash does not match the test key`);
    }
  }
  console.log(`seeded and verified ${USERS.length} integration users into ${databaseUrl}`);
} finally {
  await prisma.$disconnect();
}
