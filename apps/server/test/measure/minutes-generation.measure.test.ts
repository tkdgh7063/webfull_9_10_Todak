/*
 * [측정 1-6] AI 회의록 생성 소요 시간 (generateMinutesSummary = Anthropic 호출 1회)
 *
 * 실제 Anthropic API 를 호출하므로 비용이 든다. ANTHROPIC_API_KEY(실제 키)가 없으면 건너뛴다.
 *   MEASURE_GEN_RUNS     기본 5
 *   MEASURE_GEN_MESSAGES 기본 300 (시드 고정 시뮬레이션 대화, 노이즈 10%)
 *
 * 이 값은 "요청 → 202 응답" 시간이 아니라 워커가 백그라운드에서 쓰는 시간이다.
 * 이 시간이 HTTP 요청 안에 있었다면 사용자가 그만큼 기다려야 했다는 근거가 된다.
 */
import { describe, expect, it } from 'vitest';

import { filterChatNoise } from '@/services/rooms/minutes/minutes-input.js';

import { report } from './report.js';
import { simulate, USERS } from './sim-chat.js';

const KEY = process.env.ANTHROPIC_API_KEY;
const RUNS = Number(process.env.MEASURE_GEN_RUNS ?? 5);
const COUNT = Number(process.env.MEASURE_GEN_MESSAGES ?? 300);

describe.skipIf(!KEY || KEY === 'test')(
  '[측정] AI 회의록 생성 소요 시간',
  () => {
    it(`시뮬레이션 대화 ${COUNT}개 × ${RUNS}회`, async () => {
      const { generateMinutesSummary } =
        await import('@/services/ai/anthropic.service.js');
      const chats = filterChatNoise(simulate(COUNT, 0.1, 42));
      const members = USERS.map(u => ({ githubUsername: u, nickname: null }));

      const ms: number[] = [];
      for (let i = 0; i < RUNS; i++) {
        const t0 = performance.now();
        const out = await generateMinutesSummary(chats as never, members);
        ms.push(performance.now() - t0);
        expect(out.contentMd.length).toBeGreaterThan(0);
      }

      const sorted = [...ms].sort((a, b) => a - b);
      report('minutes-generation', {
        messages: COUNT,
        messages_after_filter: chats.length,
        runs: RUNS,
        avg_ms: Math.round(ms.reduce((a, b) => a + b, 0) / RUNS),
        p50_ms: Math.round(sorted[Math.floor((RUNS - 1) / 2)]),
        min_ms: Math.round(sorted[0]),
        max_ms: Math.round(sorted[RUNS - 1]),
      });
    });
  },
);
