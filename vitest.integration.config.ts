import { defineConfig } from 'vitest/config';
import path from 'path';

// send-backup-key 실제 HTTP 경계 통합 테스트 전용 설정.
// 기본 vitest.config.ts에서 제외하기 위해 파일명이 *.integration.ts 이며,
// `npx vitest run --config vitest.integration.config.ts` 로만 실행한다.
// 격리된 임시 프로젝트/DB/포트를 공유하므로 파일을 병렬 실행하지 않는다.
// 외부 네트워크 차단 확인 없이는 테스트 본문 자체가 실행을 거절한다
// (NEXTLIFE_INTEGRATION_ISOLATION_CONFIRMED / _EVIDENCE — 테스트 파일 참조).
export default defineConfig({
  test: {
    include: ['scripts/integration/**/*.integration.ts'],
    environment: 'node',
    globals: true,
    testTimeout: 120_000,
    hookTimeout: 900_000,
    fileParallelism: false,
    maxWorkers: 1,
  },
  resolve: {
    alias: { '@': path.resolve(__dirname, './src') },
  },
});
