# 시나리오 신원 롤아웃 — send-backup-key 계정 일치 precondition

## 이번 작업의 범위 (최소 안전 작업)

`/api/user/send-backup-key`는 인증된 세션 사용자에게만 동작한다. A 화면에서 시작한
오래된 요청이 쿠키가 B인 세션으로 전송되면, 헤더가 없으면 B에게 적용될 수 있었다.
이번 작업은 **계정 일치 precondition만** 구현한다.

- 클라이언트(`src/web/features/Scenario/useScenarios.ts`)는 요청을 시작한 시점의
  public `session.user.id`를 `postBackupKey` 호출에 명시적으로 전달해
  `X-Expected-User-Id` 헤더로 보낸다. 최초 발급과 사용자 재전송 모두 시작 계정 ID를
  고정한다. 실제 호출자는 이 파일의 두 곳뿐이다.
- 서버(`src/app/api/user/send-backup-key/route.ts`)는 `getAppSession`으로 인증한 뒤,
  DB 조회·hash 변경·메일 발송·rate limit **이전에** 헤더 존재와 인증된 세션 ID 일치를
  확인한다. 미인증 401, 헤더 누락 428, 불일치 409로 실패한다.
- 헤더는 인증 수단이 아니다. 기존 인증·소유권·pending 확인을 약화하지 않는다.

## 배포 순서 (필수)

- **전체 서버를 먼저 배포**한다. 클라이언트만 먼저 나가면 새 탭의 요청이 구버전
  서버에서 헤더를 무시한 채 처리될 수 있다.
- 서버 배포 후 **모든 열린 탭을 새로고침해 새 클라이언트를 로드**한다. 구버전 열린
  탭은 헤더를 보내지 않으므로 새 서버에서 428로 거절된다(거절 자체는 안전하지만,
  사용자는 새로고침 후 다시 시도해야 한다).
- **혼합 버전 서버에서는 이 보장이 성립하지 않는다.** 일부 인스턴스가 구버전이면
  헤더를 검사하지 않는 인스턴스가 요청을 받아들일 수 있으므로, 롤아웃 중에는
  전 인스턴스가 새 버전을 띄울 때까지 이 precondition을 신뢰하지 않는다.

## 해결하지 않은 것 (남은 위험)

- 서버 저장 순서, 다중 탭 중복 발급, 메일 유실(exactly-once 미보장)은 이번 작업으로
  해결하지 않았다. 전역 중복·순서·메일 exactly-once를 해결했다고 주장하지 않는다.
- 이 precondition은 "시작 계정과 현재 인증 계정이 다르면 거절"하는 것까지만 보장한다.
  같은 계정으로의 중복·지연 요청은 여전히 기존 rate limit 등 기존 방안에 맡긴다.

## 2단계: `/api/scenarios/[id]` PUT·DELETE 계정 바인딩

`/api/scenarios/[id]`의 `PUT`과 `DELETE`에도 같은 precondition을 적용했다.

- 서버(`src/app/api/scenarios/[id]/route.ts`)는 `getAppSession`으로 인증한 뒤,
  `prisma.user.findUnique` **이전에** `X-Expected-User-Id`를 확인한다. 미인증 401,
  헤더 누락 428, 불일치 409. 기존 pending·소유권·E2EE 검사는 그대로 유지한다.
- 클라이언트는 `useScenarios.ts`의 저장 PUT(`enqueueScenarioDataSave`)·`DELETE`·
  이름 변경 PUT·`persistScenarioAnalyzed`(분석 표시 PUT)와 `SimpleSimulator.tsx`의
  PUT에서, 요청 시작 시 캡처한 `session.user.id`를 헤더로 고정해 보낸다.
  `persistScenarioAnalyzed`는 모듈 함수이므로 `userId` 파라미터를 추가해 호출부에서
  시작 시점 계정을 전달한다.
- 헤더는 인증 수단이 아니다. 쿠키 세션 인증과 기존 검사를 대체하지 않는다.
- 이 단계도 동일 계정 다중 탭의 순서·중복, 발송된 요청 취소, 실제 쿠키 경계 E2E를
  해결하지 않는다.

- 서버(`src/app/api/scenarios/route.ts`)는 `getAppSession`으로 인증한 뒤, DB 조회·
  트랜잭션·개발 사용자 생성 **이전에** `X-Expected-User-Id`를 확인한다. 미인증 401,
  헤더 누락 428, 불일치 409. 기존 pending 보호와 SQLite 트랜잭션은 그대로 유지한다.
- 클라이언트는 `useScenarios.ts`의 초기 로드·`fetchWithRetry` 재시도·복구 검증 GET·
  기본/일반 시나리오 생성 POST와 `SimpleSimulator.tsx`의 수집형 GET에서, 작업 시작 시
  캡처한 `session.user.id`를 헤더로 고정해 보낸다. 익명(비로그인) 경로는 서버 요청을
  하지 않으므로 헤더가 필요 없고, 신규 가입·익명 경로는 기존대로 동작한다.
- 헤더는 인증 수단이 아니다. 쿠키 세션 인증과 기존 pending·E2EE 검사를 대체하지 않는다.

### mixed-version 한계 (필수 배포 순서)

- **구버전 서버는 헤더를 무시한다.** 서버를 업데이트하기 전에는 새 클라이언트의 헤더가
  어떤 검사도 받지 않으므로, 이 단계의 보장이 성립하지 않는다.
- **구버전 탭은 새 서버에서 428이다.** 서버를 먼저 배포한 뒤 **모든 열린 탭을
  새로고침**해야 새 클라이언트가 로드된다. 새로고침 전 탭의 GET·POST는 헤더가 없어
  거절된다(안전한 실패지만, 사용자는 새로고침 후 다시 시도해야 한다).
- **혼합 버전 서버에서는 이 보장이 성립하지 않는다.** 일부 인스턴스가 구버전이면
  헤더를 검사하지 않는 인스턴스가 요청을 받아들일 수 있다. 전 인스턴스가 새 버전을
  띄울 때까지 이 precondition을 신뢰하지 않는다. 클라이언트만 먼저 배포하지 않는다.
- 이 단계는 동일 계정 다중 탭의 순서·중복, 발송된 요청 취소, 실제 쿠키 경계 E2E를
  해결하지 않는다. 프런트 검증은 mock fetch 테스트이며 실제 쿠키 E2E로 주장하지 않는다.
