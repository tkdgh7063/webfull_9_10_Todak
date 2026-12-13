/*
 * 측정 결과 기록 헬퍼.
 * vitest 가 통과한 테스트의 console 출력을 숨길 수 있어서, 결과를 JSON Lines 파일에도 남긴다.
 * 기본 경로: test/measure/results.jsonl (MEASURE_OUT 으로 변경 가능, gitignore 대상)
 */
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const OUT =
  process.env.MEASURE_OUT ??
  fileURLToPath(new URL('./results.jsonl', import.meta.url));

export function report(name: string, data: Record<string, unknown>): void {
  const line = JSON.stringify({
    name,
    at: new Date().toISOString(),
    label: process.env.MEASURE_LABEL ?? null,
    ...data,
  });
  appendFileSync(OUT, `${line}\n`);
  process.stderr.write(`[measure:${name}] ${line}\n`);
}
