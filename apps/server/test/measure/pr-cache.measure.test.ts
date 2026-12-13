/*
 * [측정 1-4] PR 목록 조회: Redis 캐시 hit vs GitHub 라이브 호출 (#274)
 *
 * getPullRequests() 를 그대로 호출한다. 룸/멤버/토큰 조회(getRoomRepoContext)만
 * 환경변수 값으로 대체하고, Redis 와 GitHub API 는 실제로 호출한다.
 *
 * - miss: 캐시 키를 지운 뒤 호출 → GitHub REST(pulls.list) 호출 + Redis SET
 * - hit : 바로 다시 호출 → Redis GET + JSON.parse
 *
 * 필요한 환경변수
 *   MEASURE_GH_TOKEN   GitHub 토큰 (읽기 권한이면 충분)
 *   MEASURE_GH_REPO    owner/repo (기본 tkdgh7063/webfull_9_10_Todak)
 *   REDIS_URL          기본 redis://localhost:6379
 *   MEASURE_ITERATIONS 기본 30, MEASURE_STATE 기본 all, MEASURE_LIMIT 기본 20
 *
 * 주의: GitHub API 호출만 하는 읽기 작업이다(쓰기 없음). 타인 레포를 대상으로 해도 읽기만 한다.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';

import { report } from './report.js';

const [OWNER, REPO] = (
  process.env.MEASURE_GH_REPO ?? 'tkdgh7063/webfull_9_10_Todak'
).split('/');
const TOKEN = process.env.MEASURE_GH_TOKEN ?? '';
const ITER = Number(process.env.MEASURE_ITERATIONS ?? 30);
const STATE = (process.env.MEASURE_STATE ?? 'all') as 'open' | 'all';
const LIMIT = Number(process.env.MEASURE_LIMIT ?? 20);

vi.mock('@/services/rooms/repo/room-repo-context.service.js', () => ({
  getRoomRepoContext: vi.fn(async () => ({
    accessToken: TOKEN,
    owner: OWNER,
    repoName: REPO,
    repoId: 'measure',
    fullName: `${OWNER}/${REPO}`,
  })),
}));

const { getPullRequests, invalidatePullRequestListCache } =
  await import('@/services/rooms/prs/prs.service.js');
const { redis } = await import('@/lib/redis.js');

function stats(samples: number[]) {
  const s = [...samples].sort((a, b) => a - b);
  const pick = (q: number) =>
    s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)];
  return {
    n: s.length,
    avg_ms: +(s.reduce((a, b) => a + b, 0) / s.length).toFixed(2),
    p50_ms: +pick(0.5).toFixed(2),
    p95_ms: +pick(0.95).toFixed(2),
    min_ms: +s[0].toFixed(2),
    max_ms: +s[s.length - 1].toFixed(2),
  };
}

async function timed<T>(fn: () => Promise<T>): Promise<[number, T]> {
  const t0 = performance.now();
  const out = await fn();
  return [performance.now() - t0, out];
}

describe('[측정] PR 목록 캐시 hit vs miss', () => {
  afterAll(async () => {
    await invalidatePullRequestListCache(OWNER, REPO);
    redis.disconnect();
  });

  it(`${OWNER}/${REPO} state=${STATE} limit=${LIMIT} × ${ITER}회`, async () => {
    expect(TOKEN, 'MEASURE_GH_TOKEN 이 필요하다').not.toBe('');
    const query = { state: STATE, page: 1, limit: LIMIT };

    // 워밍업 1회 (TLS 연결·모듈 초기화 비용 제외)
    await invalidatePullRequestListCache(OWNER, REPO);
    const warm = await getPullRequests('u', 'r', query);
    const prCount = warm.pull_requests.length;

    const miss: number[] = [];
    const hit: number[] = [];

    for (let i = 0; i < ITER; i++) {
      await invalidatePullRequestListCache(OWNER, REPO);
      const [m] = await timed(() => getPullRequests('u', 'r', query));
      miss.push(m);
      const [h] = await timed(() => getPullRequests('u', 'r', query));
      hit.push(h);
    }

    const missStats = stats(miss);
    const hitStats = stats(hit);
    report('pr-cache', {
      repo: `${OWNER}/${REPO}`,
      state: STATE,
      limit: LIMIT,
      pr_count_in_page: prCount,
      iterations: ITER,
      miss_github_live: missStats,
      hit_redis: hitStats,
      p50_speedup_x: +(missStats.p50_ms / hitStats.p50_ms).toFixed(1),
    });

    expect(hitStats.p50_ms).toBeLessThan(missStats.p50_ms);
  });
});
