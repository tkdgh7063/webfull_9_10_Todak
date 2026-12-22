/*
 * prs.service 의 getPullRequestDetail 유닛 테스트
 * - prisma(룸/멤버/토큰)와 github.service(getPullRequest)를 모킹해 DB·GitHub 없이 검증
 * - 검증: 권한/존재 가드 에러, GitHub PR → 응답 매핑, PR_NOT_FOUND 전파
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { prisma } from '@/lib/prisma.js';
import { redis } from '@/lib/redis.js';
import {
  createPullRequestReview as ghCreateReview,
  getPullRequest,
  listPullRequestReviews as ghListReviews,
  listPullRequests as ghListPullRequests,
  mergePullRequest as ghMergePullRequest,
} from '@/services/github/github.service.js';
import {
  createPullRequestReview,
  getPullRequestDetail,
  getPullRequests,
  invalidatePullRequestListCache,
  mergePullRequest,
} from '@/services/rooms/prs/prs.service.js';

vi.mock('@/lib/prisma.js', () => ({
  prisma: {
    roomMember: { findFirst: vi.fn() },
    room: { findUnique: vi.fn() },
    user: { findUnique: vi.fn() },
  },
}));

vi.mock('@/services/github/github.service.js', () => ({
  getPullRequest: vi.fn(),
  listPullRequests: vi.fn(),
  listPullRequestReviews: vi.fn(),
  mergePullRequest: vi.fn(),
  createPullRequestReview: vi.fn(),
}));

vi.mock('@/lib/redis.js', () => ({
  redis: { get: vi.fn(), set: vi.fn(), scan: vi.fn(), del: vi.fn() },
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = prisma as any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const gh = getPullRequest as any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ghMerge = ghMergePullRequest as any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ghReview = ghCreateReview as any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ghList = ghListPullRequests as any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ghReviews = ghListReviews as any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const r = redis as any;

const USER_ID = 'user-1';
const ROOM_ID = 'room-1';
const PULL_NUMBER = 42;

// octokit pulls.get 응답 중 사용하는 필드만 담은 가짜 PR
const fakePr = {
  number: 42,
  title: 'feat: PR 상세 조회 API',
  state: 'open',
  draft: false,
  merged_at: null,
  body: '## 작업\n- 상세 조회',
  mergeable: true,
  user: { login: 'tkdgh7063', avatar_url: 'https://avatar/1' },
  head: { ref: 'feature/pr-detail' },
  base: { ref: 'develop' },
  assignees: [{ login: 'reviewer', avatar_url: 'https://avatar/2' }],
  labels: [{ name: 'backend' }, { name: 'enhancement' }],
  additions: 120,
  deletions: 30,
  changed_files: 8,
  commits: 5,
  created_at: '2026-05-31T00:00:00.000Z',
  updated_at: '2026-05-31T01:00:00.000Z',
  html_url: 'https://github.com/owner/repo/pull/42',
};

describe('getPullRequestDetail', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // 기본: 모든 가드 통과
    db.roomMember.findFirst.mockResolvedValue({ id: 'membership-1' });
    db.room.findUnique.mockResolvedValue({
      id: ROOM_ID,
      repos: [{ fullName: 'owner/repo' }],
    });
    db.user.findUnique.mockResolvedValue({ accessToken: 'gh-token' });
    gh.mockResolvedValue(fakePr);
    // 기본: 리뷰 없음 (리뷰어 테스트에서 개별 주입)
    ghReviews.mockResolvedValue([]);
  });

  it('정상: GitHub PR 을 응답 형식으로 매핑한다', async () => {
    const result = await getPullRequestDetail(USER_ID, ROOM_ID, PULL_NUMBER);

    // getPullRequest 가 owner/repo 분해 + pullNumber 로 호출됐는지
    expect(gh).toHaveBeenCalledWith('gh-token', 'owner', 'repo', PULL_NUMBER);

    expect(result).toEqual({
      number: 42,
      title: 'feat: PR 상세 조회 API',
      state: 'open',
      is_draft: false,
      is_merged: false,
      body: '## 작업\n- 상세 조회',
      mergeable: true,
      author: { github_username: 'tkdgh7063', avatar_url: 'https://avatar/1' },
      branch: { head: 'feature/pr-detail', base: 'develop' },
      assignees: [
        { github_username: 'reviewer', avatar_url: 'https://avatar/2' },
      ],
      reviewers: [],
      labels: ['backend', 'enhancement'],
      changes: {
        additions: 120,
        deletions: 30,
        changed_files: 8,
        commits: 5,
      },
      created_at: '2026-05-31T00:00:00.000Z',
      updated_at: '2026-05-31T01:00:00.000Z',
      merged_at: null,
      html_url: 'https://github.com/owner/repo/pull/42',
    });
  });

  it('리뷰어별 최신 리뷰 1건만 reviewers 로 반환한다', async () => {
    // alice: COMMENTED → APPROVED (최신 APPROVED 유지), bob: CHANGES_REQUESTED
    ghReviews.mockResolvedValue([
      {
        user: { login: 'alice', avatar_url: 'https://avatar/a' },
        state: 'COMMENTED',
        submitted_at: '2026-06-08T00:00:00.000Z',
      },
      {
        user: { login: 'bob', avatar_url: 'https://avatar/b' },
        state: 'CHANGES_REQUESTED',
        submitted_at: '2026-06-08T01:00:00.000Z',
      },
      {
        user: { login: 'alice', avatar_url: 'https://avatar/a' },
        state: 'APPROVED',
        submitted_at: '2026-06-08T02:00:00.000Z',
      },
    ]);

    const result = await getPullRequestDetail(USER_ID, ROOM_ID, PULL_NUMBER);

    expect(ghListReviews).toHaveBeenCalledWith(
      'gh-token',
      'owner',
      'repo',
      PULL_NUMBER,
    );
    expect(result.reviewers).toEqual([
      {
        github_username: 'alice',
        avatar_url: 'https://avatar/a',
        state: 'APPROVED',
        submitted_at: '2026-06-08T02:00:00.000Z',
      },
      {
        github_username: 'bob',
        avatar_url: 'https://avatar/b',
        state: 'CHANGES_REQUESTED',
        submitted_at: '2026-06-08T01:00:00.000Z',
      },
    ]);
  });

  it('merged_at 이 있으면 is_merged=true', async () => {
    gh.mockResolvedValue({
      ...fakePr,
      state: 'closed',
      merged_at: '2026-06-01T00:00:00.000Z',
    });

    const result = await getPullRequestDetail(USER_ID, ROOM_ID, PULL_NUMBER);
    expect(result.is_merged).toBe(true);
  });

  it('멤버가 아니면 ROOM_MEMBER_NOT_FOUND', async () => {
    db.roomMember.findFirst.mockResolvedValue(null);
    await expect(
      getPullRequestDetail(USER_ID, ROOM_ID, PULL_NUMBER),
    ).rejects.toMatchObject({ code: 'ROOM_MEMBER_NOT_FOUND' });
    expect(gh).not.toHaveBeenCalled();
  });

  it('룸이 없으면 ROOM_NOT_FOUND', async () => {
    db.room.findUnique.mockResolvedValue(null);
    await expect(
      getPullRequestDetail(USER_ID, ROOM_ID, PULL_NUMBER),
    ).rejects.toMatchObject({ code: 'ROOM_NOT_FOUND' });
  });

  it('레포가 연결 안 됐으면 ROOM_REPO_NOT_FOUND', async () => {
    db.room.findUnique.mockResolvedValue({ id: ROOM_ID, repos: [] });
    await expect(
      getPullRequestDetail(USER_ID, ROOM_ID, PULL_NUMBER),
    ).rejects.toMatchObject({ code: 'ROOM_REPO_NOT_FOUND' });
  });

  it('토큰이 없으면 GITHUB_SCOPE_REQUIRED', async () => {
    db.user.findUnique.mockResolvedValue({ accessToken: null });
    await expect(
      getPullRequestDetail(USER_ID, ROOM_ID, PULL_NUMBER),
    ).rejects.toMatchObject({ code: 'GITHUB_SCOPE_REQUIRED' });
    expect(gh).not.toHaveBeenCalled();
  });

  it('GitHub 에서 PR 을 못 찾으면 PR_NOT_FOUND 전파', async () => {
    const { AppError } = await import('@/errors/AppError.js');
    gh.mockRejectedValue(new AppError('PR_NOT_FOUND'));
    await expect(
      getPullRequestDetail(USER_ID, ROOM_ID, PULL_NUMBER),
    ).rejects.toMatchObject({ code: 'PR_NOT_FOUND' });
  });
});

describe('mergePullRequest', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.roomMember.findFirst.mockResolvedValue({ id: 'membership-1' });
    db.room.findUnique.mockResolvedValue({
      id: ROOM_ID,
      repos: [{ fullName: 'owner/repo' }],
    });
    db.user.findUnique.mockResolvedValue({ accessToken: 'gh-token' });
    ghMerge.mockResolvedValue({ merged: true, sha: 'merge-sha-1' });
  });

  it('정상: 머지 후 결과를 반환한다', async () => {
    const result = await mergePullRequest(USER_ID, ROOM_ID, PULL_NUMBER, {
      merge_method: 'squash',
      commit_title: '커밋 제목',
      commit_message: '커밋 본문',
    });

    expect(ghMerge).toHaveBeenCalledWith(
      'gh-token',
      'owner',
      'repo',
      PULL_NUMBER,
      'squash',
      '커밋 제목',
      '커밋 본문',
    );
    expect(result).toEqual({
      merged: true,
      pull_number: PULL_NUMBER,
      merge_commit_sha: 'merge-sha-1',
    });
  });

  it('멤버가 아니면 ROOM_MEMBER_NOT_FOUND (머지 호출 안 함)', async () => {
    db.roomMember.findFirst.mockResolvedValue(null);
    await expect(
      mergePullRequest(USER_ID, ROOM_ID, PULL_NUMBER, {
        merge_method: 'squash',
      }),
    ).rejects.toMatchObject({ code: 'ROOM_MEMBER_NOT_FOUND' });
    expect(ghMerge).not.toHaveBeenCalled();
  });

  it('토큰이 없으면 GITHUB_SCOPE_REQUIRED (머지 호출 안 함)', async () => {
    db.user.findUnique.mockResolvedValue({ accessToken: null });
    await expect(
      mergePullRequest(USER_ID, ROOM_ID, PULL_NUMBER, {
        merge_method: 'squash',
      }),
    ).rejects.toMatchObject({ code: 'GITHUB_SCOPE_REQUIRED' });
    expect(ghMerge).not.toHaveBeenCalled();
  });

  it('머지 불가(PR_NOT_MERGEABLE) 전파', async () => {
    const { AppError } = await import('@/errors/AppError.js');
    ghMerge.mockRejectedValue(new AppError('PR_NOT_MERGEABLE'));
    await expect(
      mergePullRequest(USER_ID, ROOM_ID, PULL_NUMBER, {
        merge_method: 'squash',
      }),
    ).rejects.toMatchObject({ code: 'PR_NOT_MERGEABLE' });
  });

  it('충돌(PR_MERGE_CONFLICT) 전파', async () => {
    const { AppError } = await import('@/errors/AppError.js');
    ghMerge.mockRejectedValue(new AppError('PR_MERGE_CONFLICT'));
    await expect(
      mergePullRequest(USER_ID, ROOM_ID, PULL_NUMBER, {
        merge_method: 'squash',
      }),
    ).rejects.toMatchObject({ code: 'PR_MERGE_CONFLICT' });
  });
});

describe('createPullRequestReview', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.roomMember.findFirst.mockResolvedValue({ id: 'membership-1' });
    db.room.findUnique.mockResolvedValue({
      id: ROOM_ID,
      repos: [{ fullName: 'owner/repo' }],
    });
    db.user.findUnique.mockResolvedValue({ accessToken: 'gh-token' });
    ghReview.mockResolvedValue({
      id: 987654,
      state: 'APPROVED',
      submittedAt: '2026-06-08T00:00:00.000Z',
    });
  });

  it('정상: 리뷰 등록 후 결과를 반환한다', async () => {
    const result = await createPullRequestReview(
      USER_ID,
      ROOM_ID,
      PULL_NUMBER,
      { event: 'APPROVE', body: 'LGTM' },
    );

    expect(ghReview).toHaveBeenCalledWith(
      'gh-token',
      'owner',
      'repo',
      PULL_NUMBER,
      'APPROVE',
      'LGTM',
    );
    expect(result).toEqual({
      pull_number: PULL_NUMBER,
      review_id: 987654,
      state: 'APPROVED',
      submitted_at: '2026-06-08T00:00:00.000Z',
    });
  });

  it('멤버가 아니면 ROOM_MEMBER_NOT_FOUND (리뷰 호출 안 함)', async () => {
    db.roomMember.findFirst.mockResolvedValue(null);
    await expect(
      createPullRequestReview(USER_ID, ROOM_ID, PULL_NUMBER, {
        event: 'APPROVE',
      }),
    ).rejects.toMatchObject({ code: 'ROOM_MEMBER_NOT_FOUND' });
    expect(ghReview).not.toHaveBeenCalled();
  });

  it('토큰이 없으면 GITHUB_SCOPE_REQUIRED (리뷰 호출 안 함)', async () => {
    db.user.findUnique.mockResolvedValue({ accessToken: null });
    await expect(
      createPullRequestReview(USER_ID, ROOM_ID, PULL_NUMBER, {
        event: 'APPROVE',
      }),
    ).rejects.toMatchObject({ code: 'GITHUB_SCOPE_REQUIRED' });
    expect(ghReview).not.toHaveBeenCalled();
  });

  it('리뷰 불가(PR_REVIEW_NOT_ALLOWED) 전파', async () => {
    const { AppError } = await import('@/errors/AppError.js');
    ghReview.mockRejectedValue(new AppError('PR_REVIEW_NOT_ALLOWED'));
    await expect(
      createPullRequestReview(USER_ID, ROOM_ID, PULL_NUMBER, {
        event: 'APPROVE',
      }),
    ).rejects.toMatchObject({ code: 'PR_REVIEW_NOT_ALLOWED' });
  });
});

describe('getPullRequests - 캐싱', () => {
  // octokit pulls.list 응답 중 사용하는 필드만 담은 가짜 PR
  const fakePull = {
    number: 7,
    title: 'feat: 캐싱',
    state: 'open',
    draft: false,
    merged_at: null,
    user: { login: 'tkdgh7063', avatar_url: 'https://avatar/1' },
    head: { ref: 'feat/cache' },
    base: { ref: 'develop' },
    assignees: [],
    labels: [{ name: 'backend' }],
    created_at: '2026-06-15T00:00:00.000Z',
    updated_at: '2026-06-15T01:00:00.000Z',
    html_url: 'https://github.com/owner/repo/pull/7',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    db.roomMember.findFirst.mockResolvedValue({ id: 'membership-1' });
    db.room.findUnique.mockResolvedValue({
      id: ROOM_ID,
      repos: [{ id: 'repo-1', fullName: 'owner/repo' }],
    });
    db.user.findUnique.mockResolvedValue({ accessToken: 'gho_token' });
  });

  const query = { state: 'open' as const, page: 1, limit: 30 };
  const cacheKey = 'pr:list:owner/repo:open:p1:l30';

  it('캐시 미스: GitHub 호출 후 결과를 캐시에 저장', async () => {
    r.get.mockResolvedValue(null);
    ghList.mockResolvedValue([fakePull]);

    const res = await getPullRequests(USER_ID, ROOM_ID, query);

    expect(ghList).toHaveBeenCalledOnce();
    // 단기 TTL(30s)로 캐시 저장
    expect(r.set).toHaveBeenCalledWith(
      cacheKey,
      JSON.stringify([fakePull]),
      'EX',
      30,
    );
    expect(res.pull_requests[0].number).toBe(7);
  });

  it('캐시 히트: GitHub 미호출하고 캐시 데이터로 응답', async () => {
    r.get.mockResolvedValue(JSON.stringify([fakePull]));

    const res = await getPullRequests(USER_ID, ROOM_ID, query);

    expect(ghList).not.toHaveBeenCalled();
    expect(r.set).not.toHaveBeenCalled();
    expect(res.pull_requests[0].number).toBe(7);
  });
});

describe('getPullRequests - merged/closed 누적 페이지네이션', () => {
  // merged 여부만 다른 최소 가짜 closed PR
  const mkPull = (number: number, merged: boolean) => ({
    number,
    title: `pr-${number}`,
    state: 'closed',
    draft: false,
    merged_at: merged ? '2026-06-10T00:00:00.000Z' : null,
    user: { login: 'u', avatar_url: null },
    head: { ref: 'h' },
    base: { ref: 'develop' },
    assignees: [],
    labels: [],
    created_at: '2026-06-10T00:00:00.000Z',
    updated_at: '2026-06-10T00:00:00.000Z',
    html_url: `https://github.com/owner/repo/pull/${number}`,
  });

  // 실제 GitHub 처럼 닫힌 PR 전체를 요청한 page/per_page 로 잘라 준다 (캐시는 미스)
  const mockClosedPulls = (all: ReturnType<typeof mkPull>[]) => {
    r.get.mockResolvedValue(null);
    ghList.mockImplementation(
      (
        _token: string,
        _owner: string,
        _repo: string,
        _state: string,
        page: number,
        perPage: number,
      ) => Promise.resolve(all.slice((page - 1) * perPage, page * perPage)),
    );
  };

  // 1번부터 count 번까지의 닫힌 PR. merged 에 든 번호만 머지된 것으로 만든다
  const closedPulls = (count: number, merged: (number: number) => boolean) =>
    Array.from({ length: count }, (_, i) => mkPull(i + 1, merged(i + 1)));

  beforeEach(() => {
    vi.clearAllMocks();
    db.roomMember.findFirst.mockResolvedValue({ id: 'membership-1' });
    db.room.findUnique.mockResolvedValue({
      id: ROOM_ID,
      repos: [{ id: 'repo-1', fullName: 'owner/repo' }],
    });
    db.user.findUnique.mockResolvedValue({ accessToken: 'gho_token' });
  });

  it('merged: closed 여러 페이지를 누적해 정확히 limit 개를 채운다 (+ has_more)', async () => {
    // GitHub 1쪽(1~100번)에 머지된 PR 이 1개뿐이라 2쪽까지 봐야 2개가 찬다
    const merged = [1, 101, 102];
    mockClosedPulls(closedPulls(150, number => merged.includes(number)));

    const res = await getPullRequests(USER_ID, ROOM_ID, {
      state: 'merged',
      page: 1,
      limit: 2,
    });

    expect(res.pull_requests.map(p => p.number)).toEqual([1, 101]);
    // 세 번째 merged(102)가 남아 다음 페이지 존재
    expect(res.pagination.has_more).toBe(true);
    expect(ghList).toHaveBeenCalledTimes(2);
  });

  it('merged: GitHub 가 소진되면 has_more=false', async () => {
    const merged = [1, 101];
    mockClosedPulls(closedPulls(150, number => merged.includes(number)));

    const res = await getPullRequests(USER_ID, ROOM_ID, {
      state: 'merged',
      page: 1,
      limit: 2,
    });

    expect(res.pull_requests.map(p => p.number)).toEqual([1, 101]);
    expect(res.pagination.has_more).toBe(false);
  });

  it('closed(미머지): merged_at=null 만 추려 반환', async () => {
    mockClosedPulls(closedPulls(3, number => number === 2));

    const res = await getPullRequests(USER_ID, ROOM_ID, {
      state: 'closed',
      page: 1,
      limit: 10,
    });

    expect(res.pull_requests.map(p => p.number)).toEqual([1, 3]);
    expect(res.pagination.has_more).toBe(false);
  });

  it.each(['merged', 'closed'] as const)(
    '%s: has_more 를 따라가면 빠짐없이 받고 끝난다 (닫힌 PR 222개, limit 20)',
    async state => {
      const unmerged = [3, 8, 15, 30, 215];
      const all = closedPulls(222, number => !unmerged.includes(number));
      mockClosedPulls(all);

      const received: number[] = [];
      let page = 1;
      let hasMore = true;
      while (hasMore && page <= 20) {
        const res = await getPullRequests(USER_ID, ROOM_ID, {
          state,
          page,
          limit: 20,
        });
        received.push(...res.pull_requests.map(p => p.number));
        hasMore = res.pagination.has_more;
        page += 1;
      }

      expect(hasMore).toBe(false);
      expect(received).toEqual(
        all
          .filter(pr => (pr.merged_at !== null) === (state === 'merged'))
          .map(pr => pr.number),
      );
    },
  );

  it('스캔 상한(10쪽)에서 멈추면 더 줄 것이 없으므로 has_more=false', async () => {
    // 머지된 PR 이 상한(최근 1,000개) 밖에만 있다. 다음 페이지를 요청해도 같은 곳까지만 본다
    mockClosedPulls(closedPulls(1_100, number => number > 1_000));

    const res = await getPullRequests(USER_ID, ROOM_ID, {
      state: 'merged',
      page: 1,
      limit: 2,
    });

    expect(ghList).toHaveBeenCalledTimes(10);
    expect(res.pull_requests).toHaveLength(0);
    expect(res.pagination.has_more).toBe(false);
  });
});

describe('invalidatePullRequestListCache', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('레포 접두사로 SCAN 해 찾은 키들을 삭제한다', async () => {
    // SCAN: 1회 순회로 cursor '0' 반환 + 키 2개
    r.scan.mockResolvedValue([
      '0',
      ['pr:list:owner/repo:open:p1:l30', 'pr:list:owner/repo:closed:p1:l30'],
    ]);
    r.del.mockResolvedValue(2);

    await invalidatePullRequestListCache('owner', 'repo');

    expect(r.scan).toHaveBeenCalledWith(
      '0',
      'MATCH',
      'pr:list:owner/repo:*',
      'COUNT',
      100,
    );
    expect(r.del).toHaveBeenCalledWith(
      'pr:list:owner/repo:open:p1:l30',
      'pr:list:owner/repo:closed:p1:l30',
    );
  });

  it('매칭되는 키가 없으면 del 을 호출하지 않는다', async () => {
    r.scan.mockResolvedValue(['0', []]);

    await invalidatePullRequestListCache('owner', 'repo');

    expect(r.del).not.toHaveBeenCalled();
  });
});
