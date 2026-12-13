import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

/*
 * 성능·수치 측정 전용 설정 (일반 테스트 실행에서 제외).
 * - 실제 Redis, 실제 GitHub API 에 붙으므로 CI 에서 돌리지 않는다.
 * - 사용법은 test/measure/README.md 참고.
 */
export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    include: ['test/measure/**/*.measure.test.ts'],
    setupFiles: ['./test/unit/setup.ts'],
    fileParallelism: false,
    testTimeout: 300_000,
  },
});
