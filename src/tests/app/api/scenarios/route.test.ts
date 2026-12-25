import { describe, test, expect, vi, beforeEach } from 'vitest';

// authOptions는 next-auth adapter/bcrypt까지 끌고 오므로 더미로 바꾼다.
// 이 파일이 검증하는 것은 세션 판단이 아니라 E2EE 잠금 플래그의 수명이다.
vi.mock('next-auth/next', () => ({
  getServerSession: vi.fn(),
}));
vi.mock('@/core/utils/authOptions', () => ({
  authOptions: {},
}));

vi.mock('@/core/utils/isDevMode', () => ({
  isDevMode: vi.fn(() => false),
}));

vi.mock('@/infrastructure/db/prisma', () => ({
  prisma: {
    user: {
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    scenario: {
      findFirst: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      deleteMany: vi.fn(),
    },
  },
}));

import { getServerSession } from 'next-auth/next';
import { prisma } from '@/infrastructure/db/prisma';
import { isDevMode } from '@/core/utils/isDevMode';
import { GET, POST } from '@/app/api/scenarios/route';

const USER_ID = 'user-1';
const encrypted = { isEncrypted: true, ciphertext: 'abc', iv: 'def' };
const plain = { userProfile: { currentAge: 40 } };

const mockedGetServerSession = vi.mocked(getServerSession);
const mockedFindUnique = vi.mocked(prisma.user.findUnique);
const mockedUpdateMany = vi.mocked(prisma.user.updateMany);
const mockedIsDevMode = vi.mocked(isDevMode);
const mockedUserCreate = vi.mocked(prisma.user.create);

type ScenarioRow = {
  id: string; name: string; isDefault: boolean; data: string;
  analyzedAt?: Date | null; analyzedParamsHash?: string | null;
};

function stubUser(scenarios: ScenarioRow[], e2eeEnabledAt: Date | null, lastActiveScenarioId: string | null = null) {
  mockedFindUnique.mockResolvedValue({
    id: USER_ID,
    e2eeEnabledAt,
    lastActiveScenarioId,
    scenarios: scenarios.map(s => ({ ...s, userId: USER_ID, createdAt: new Date(0), updatedAt: new Date(0) })),
    simulationData: null,
  } as unknown as Awaited<ReturnType<typeof prisma.user.findUnique>>);
}

function row(id: string, data: unknown): ScenarioRow {
  return { id, name: id, isDefault: id === 's1', data: JSON.stringify(data) };
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(prisma, { $executeRaw: vi.fn().mockResolvedValue(1), $transaction: vi.fn((fn: (tx: typeof prisma) => unknown) => fn(prisma)) });
  mockedGetServerSession.mockResolvedValue({ user: { id: USER_ID } } as never);
  mockedUpdateMany.mockResolvedValue({ count: 1 });
  vi.mocked(prisma.scenario.count).mockResolvedValue(0);
  mockedIsDevMode.mockReturnValue(false);
});

describe('pending reset read-only', () => {
  test('POST rejects creation without touching scenarios', async () => {
    mockedFindUnique.mockResolvedValue({ id: USER_ID, securityKeyResetPending: true } as never);
    const res = await POST(new Request('http://localhost/api/scenarios', {
      method: 'POST', headers: { 'X-Expected-User-Id': USER_ID }, body: JSON.stringify({ name: 'x', data: plain }),
    }));
    expect(res.status).toBe(409);
    expect(prisma.scenario.create).not.toHaveBeenCalled();
    expect(prisma.scenario.update).not.toHaveBeenCalled();
  });

  test('GET returns duplicate defaults without deleting or backfilling', async () => {
    mockedFindUnique.mockResolvedValue({
      id: USER_ID, securityKeyResetPending: true, e2eeEnabledAt: null,
      scenarios: [{ ...row('s1', encrypted), userId: USER_ID }, { ...row('s2', plain), isDefault: true, userId: USER_ID }],
    } as never);
    const res = await GET(new Request('http://localhost/api/scenarios', { headers: { 'X-Expected-User-Id': USER_ID } }));
    expect((await res.json()).data).toHaveLength(2);
    expect(prisma.scenario.deleteMany).not.toHaveBeenCalled();
    expect(prisma.scenario.create).not.toHaveBeenCalled();
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
  });
});

// 목록과 같은 응답으로 돌려줘야 한다. 따로 요청하면 목록이 먼저 도착하는 순간 첫 시나리오가
// 한 번 선택되어 화면이 깜빡이고, 그 사이의 자동저장이 엉뚱한 시나리오로 나갈 수 있다.
describe('GET /api/scenarios — 마지막 선택', () => {
  test('계정에 기록된 마지막 선택을 목록과 함께 돌려준다', async () => {
    stubUser([row('s1', plain), row('s2', plain)], null, 's2');

    const res = await GET(new Request('http://localhost/api/scenarios', { headers: { 'X-Expected-User-Id': USER_ID } }));
    const body = await res.json();

    expect(body.lastActiveScenarioId).toBe('s2');
  });

  test('기록이 없으면 null이다', async () => {
    stubUser([row('s1', plain)], null);

    const res = await GET(new Request('http://localhost/api/scenarios', { headers: { 'X-Expected-User-Id': USER_ID } }));
    const body = await res.json();

    expect(body.lastActiveScenarioId).toBeNull();
  });

  // 이 두 필드가 투영에서 빠지면 「재분석 필요」 배지가 어디에서도 뜨지 않는데, 화면 테스트는
  // 상태를 직접 주입하므로 전부 통과한다.
  test('분석 메타데이터를 목록과 함께 돌려준다', async () => {
    stubUser([{
      ...row('s1', plain),
      analyzedAt: new Date('2026-08-29T00:00:00.000Z'),
      analyzedParamsHash: 'v1:0123456789abcdef',
    }], null);

    const res = await GET(new Request('http://localhost/api/scenarios', { headers: { 'X-Expected-User-Id': USER_ID } }));
    const body = await res.json();

    expect(body.data[0].analyzedParamsHash).toBe('v1:0123456789abcdef');
    expect(body.data[0].analyzedAt).toBe('2026-08-29T00:00:00.000Z');
  });
});

describe('GET /api/scenarios — E2EE 잠금 플래그', () => {
  test('암호문이 있는데 플래그가 없으면 소급해 기록한다', async () => {
    stubUser([row('s1', encrypted)], null);

    const res = await GET(new Request('http://localhost/api/scenarios', { headers: { 'X-Expected-User-Id': USER_ID } }));
    const body = await res.json();

    expect(body.e2eeEnabled).toBe(true);
    // 첫 쓰기를 기다리면 그 전에 다른 브라우저가 키 없이 열 수 있다.
    expect(mockedUpdateMany).toHaveBeenCalledWith({
      where: { id: USER_ID, e2eeEnabledAt: null },
      data: { e2eeEnabledAt: expect.any(Date) },
    });
  });

  // 이 케이스가 이 파일의 핵심이다. 예전에는 클라이언트가 payload 모양만 보고 키를 요구해서,
  // 평문 행이 하나 생기는 순간 그 계정은 어느 브라우저에서든 키 없이 열렸다.
  test('플래그가 서 있으면 지금 평문만 있어도 잠긴 계정으로 답한다', async () => {
    stubUser([row('s1', plain)], new Date('2026-01-01'));

    const res = await GET(new Request('http://localhost/api/scenarios', { headers: { 'X-Expected-User-Id': USER_ID } }));
    const body = await res.json();

    expect(body.e2eeEnabled).toBe(true);
    expect(mockedUpdateMany).not.toHaveBeenCalled();
  });

  test('키를 받은 적 없는 계정은 잠기지 않은 것으로 답한다', async () => {
    stubUser([row('s1', plain)], null);

    const res = await GET(new Request('http://localhost/api/scenarios', { headers: { 'X-Expected-User-Id': USER_ID } }));
    const body = await res.json();

    expect(body.e2eeEnabled).toBe(false);
    expect(mockedUpdateMany).not.toHaveBeenCalled();
  });

  test('시나리오가 없어도 플래그가 서 있으면 잠긴 계정으로 답한다', async () => {
    stubUser([], new Date('2026-01-01'));

    const res = await GET(new Request('http://localhost/api/scenarios', { headers: { 'X-Expected-User-Id': USER_ID } }));
    const body = await res.json();

    expect(body.e2eeEnabled).toBe(true);
    expect(mockedUpdateMany).not.toHaveBeenCalled();
  });
});

describe('POST /api/scenarios — E2EE 잠금 플래그', () => {
  function postBody(data: unknown) {
    return new Request('http://localhost/api/scenarios', {
      method: 'POST',
      headers: { 'X-Expected-User-Id': USER_ID },
      body: JSON.stringify({ name: 'x', data, isDefault: false }),
    });
  }

  beforeEach(() => {
    mockedFindUnique.mockResolvedValue({ id: USER_ID, e2eeEnabledAt: null } as never);
    vi.mocked(prisma.scenario.create).mockResolvedValue({
      id: 's1', userId: USER_ID, name: 'x', isDefault: false,
      data: JSON.stringify(encrypted), createdAt: new Date(0), updatedAt: new Date(0),
    } as never);
  });

  test('암호문을 받으면 잠긴 계정으로 기록한다', async () => {
    await POST(postBody(encrypted));

    expect(mockedUpdateMany).toHaveBeenCalledWith({
      where: { id: USER_ID, e2eeEnabledAt: null },
      data: { e2eeEnabledAt: expect.any(Date) },
    });
  });

  test('평문을 받으면 기록하지 않는다', async () => {
    await POST(postBody(plain));

    expect(mockedUpdateMany).not.toHaveBeenCalled();
  });

  test('잠긴 계정에 평문을 쓰려 하면 거부하고 아무것도 만들지 않는다', async () => {
    mockedFindUnique.mockResolvedValue({ id: USER_ID, e2eeEnabledAt: new Date('2026-01-01') } as never);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await POST(postBody(plain));

    expect(res.status).toBe(409);
    expect(vi.mocked(prisma.scenario.create)).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  test('시나리오 생성이 실패하면 플래그를 세우지 않는다', async () => {
    vi.mocked(prisma.scenario.create).mockRejectedValue(new Error('db down'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await POST(postBody(encrypted));

    expect(res.status).toBe(500);
    expect(mockedUpdateMany).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  test.each([5, 6])('기존 시나리오가 %i개면 신규 생성을 막고 기존 행은 유지한다', async (count) => {
    vi.mocked(prisma.scenario.count).mockResolvedValue(count);

    const res = await POST(postBody(encrypted));

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: '시나리오는 최대 5개까지만 생성할 수 있습니다.' });
    expect(vi.mocked(prisma.scenario.create)).not.toHaveBeenCalled();
    expect(vi.mocked(prisma.scenario.deleteMany)).not.toHaveBeenCalled();
  });

  test('기존 시나리오가 4개면 다섯 번째 생성을 허용한다', async () => {
    vi.mocked(prisma.scenario.count).mockResolvedValue(4);

    const res = await POST(postBody(encrypted));

    expect(res.status).toBe(201);
    expect(vi.mocked(prisma.scenario.create)).toHaveBeenCalled();
  });
});

describe('POST /api/scenarios — 기본 시나리오 create-only', () => {
  const defaultBody = () => new Request('http://localhost/api/scenarios', {
    method: 'POST', headers: { 'X-Expected-User-Id': USER_ID },
    body: JSON.stringify({ name: '기본 시나리오', data: plain, isDefault: true }),
  });
  beforeEach(() => {
    mockedFindUnique.mockResolvedValue({ id: USER_ID, e2eeEnabledAt: null } as never);
    vi.mocked(prisma.scenario.create).mockResolvedValue({
      id: 's1', userId: USER_ID, name: '기본 시나리오', isDefault: true,
      data: JSON.stringify(plain), createdAt: new Date(0), updatedAt: new Date(0),
    } as never);
  });
  test('기존 기본이 있으면 409 DEFAULT_SCENARIO_EXISTS이고 update/create/flag 변경이 없다', async () => {
    vi.mocked(prisma.scenario.findFirst).mockResolvedValue({ id: 'existing', name: '기존', isDefault: true, data: JSON.stringify({ v: 1 }) } as never);
    const res = await POST(defaultBody());
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'DEFAULT_SCENARIO_EXISTS' });
    expect(prisma.scenario.update).not.toHaveBeenCalled();
    expect(prisma.scenario.create).not.toHaveBeenCalled();
    expect(mockedUpdateMany).not.toHaveBeenCalled();
  });
  test('기존 기본이 없으면 201로 최초 생성한다', async () => {
    vi.mocked(prisma.scenario.findFirst).mockResolvedValue(null);
    const res = await POST(defaultBody());
    expect(res.status).toBe(201);
    expect(prisma.scenario.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ isDefault: true }) }));
  });
});

// 세션 전략이 jwt라 User 행을 지워도 쿠키는 만료까지 살아 있다. 예전에는 이 라우트가 그
// 토큰만 보고 없는 행을 되살려서, 탈퇴한 사용자가 시뮬레이터를 한 번 열기만 해도 같은 id로
// 빈 계정이 부활했다.
describe('/api/scenarios — 삭제된 사용자 부활 차단', () => {
  function postBody() {
    return new Request('http://localhost/api/scenarios', {
      method: 'POST',
      headers: { 'X-Expected-User-Id': USER_ID },
      body: JSON.stringify({ name: 'x', data: encrypted, isDefault: false }),
    });
  }

  test('운영 모드에서 User 행이 없으면 GET이 401을 반환하고 사용자를 만들지 않는다', async () => {
    mockedFindUnique.mockResolvedValue(null);

    const res = await GET(new Request('http://localhost/api/scenarios', { headers: { 'X-Expected-User-Id': USER_ID } }));

    expect(res.status).toBe(401);
    expect(mockedUserCreate).not.toHaveBeenCalled();
  });

  test('운영 모드에서 User 행이 없으면 POST가 401을 반환하고 사용자를 만들지 않는다', async () => {
    mockedFindUnique.mockResolvedValue(null);

    const res = await POST(postBody());

    expect(res.status).toBe(401);
    expect(mockedUserCreate).not.toHaveBeenCalled();
    expect(vi.mocked(prisma.scenario.create)).not.toHaveBeenCalled();
  });

  // 과잉 게이팅으로 로컬 개발이 통째로 막히는 것을 잡는다. 개발 세션(dev-user-id)은
  // DB 행 없이 발급되므로 여기서 행이 만들어져야 한다.
  test('개발 모드에서 User 행이 없으면 행을 만들어 계속 진행한다', async () => {
    mockedIsDevMode.mockReturnValue(true);
    mockedFindUnique.mockResolvedValue(null);
    mockedUserCreate.mockResolvedValue({ id: USER_ID, e2eeEnabledAt: null, scenarios: [], simulationData: null } as never);

    // 개발 모드 세션은 getAppSession이 dev-user-id로 고정 발급한다.
    const res = await GET(new Request('http://localhost/api/scenarios', { headers: { 'X-Expected-User-Id': 'dev-user-id' } }));

    expect(res.status).toBe(200);
    expect(mockedUserCreate).toHaveBeenCalled();
  });
});

// X-Expected-User-Id는 인증 수단이 아니다. 쿠키 세션 인증 직후, DB 조회·트랜잭션·
// 개발 사용자 생성 전에 시작 계정과 인증 계정의 일치만 확인한다.
describe('/api/scenarios — X-Expected-User-Id 계정 바인딩', () => {
  const getReq = (...rest: [expected?: string]) => new Request('http://localhost/api/scenarios', {
    headers: rest.length === 0 ? { 'X-Expected-User-Id': USER_ID } : rest[0] === undefined ? {} : { 'X-Expected-User-Id': rest[0] },
  });
  const postReq = (...rest: [expected?: string]) => new Request('http://localhost/api/scenarios', {
    method: 'POST',
    headers: rest.length === 0 ? { 'X-Expected-User-Id': USER_ID } : rest[0] === undefined ? {} : { 'X-Expected-User-Id': rest[0] },
    body: JSON.stringify({ name: 'x', data: plain, isDefault: false }),
  });
  const expectNoDbWork = () => {
    expect(mockedFindUnique).not.toHaveBeenCalled();
    expect(mockedUserCreate).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(vi.mocked(prisma.scenario.create)).not.toHaveBeenCalled();
    expect(vi.mocked(prisma.scenario.update)).not.toHaveBeenCalled();
  };

  test('GET: 세션이 없으면 헤더가 없어도 401이고 DB 조회가 없다', async () => {
    mockedGetServerSession.mockResolvedValue(null as never);
    const res = await GET(getReq(undefined));
    expect(res.status).toBe(401);
    expectNoDbWork();
  });

  test('POST: 세션이 없으면 헤더가 없어도 401이고 DB 조회·쓰기가 없다', async () => {
    mockedGetServerSession.mockResolvedValue(null as never);
    const res = await POST(postReq(undefined));
    expect(res.status).toBe(401);
    expectNoDbWork();
  });

  test('GET: 헤더가 없으면 428이고 DB 조회·트랜잭션·기본 생성이 없다', async () => {
    stubUser([row('s1', plain)], null);
    const res = await GET(getReq(undefined));
    expect(res.status).toBe(428);
    expectNoDbWork();
  });

  test('POST: 헤더가 없으면 428이고 DB 조회·트랜잭션·쓰기가 없다', async () => {
    const res = await POST(postReq(undefined));
    expect(res.status).toBe(428);
    expectNoDbWork();
  });

  test('GET: A 헤더와 B 세션이 다르면 409이고 DB 조회·트랜잭션이 없다', async () => {
    mockedGetServerSession.mockResolvedValue({ user: { id: 'user-b' } } as never);
    stubUser([row('s1', plain)], null);
    const res = await GET(getReq('user-a'));
    expect(res.status).toBe(409);
    expectNoDbWork();
  });

  test('POST: A 헤더와 B 세션이 다르면 409이고 DB 조회·쓰기가 없다', async () => {
    mockedGetServerSession.mockResolvedValue({ user: { id: 'user-b' } } as never);
    const res = await POST(postReq('user-a'));
    expect(res.status).toBe(409);
    expectNoDbWork();
  });

  test('GET: 헤더가 세션과 일치하면 기존 성공 경로를 따른다', async () => {
    stubUser([row('s1', plain)], null);
    const res = await GET(getReq());
    expect(res.status).toBe(200);
    expect((await res.json()).data).toHaveLength(1);
  });

  test('POST: 헤더가 세션과 일치하면 기존 성공 경로를 따른다', async () => {
    mockedFindUnique.mockResolvedValue({ id: USER_ID, e2eeEnabledAt: null } as never);
    vi.mocked(prisma.scenario.create).mockResolvedValue({
      id: 's1', userId: USER_ID, name: 'x', isDefault: false,
      data: JSON.stringify(plain), createdAt: new Date(0), updatedAt: new Date(0),
    } as never);
    const res = await POST(postReq());
    expect(res.status).toBe(201);
  });
});
