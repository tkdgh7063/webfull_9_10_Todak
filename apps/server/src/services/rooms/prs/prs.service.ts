import type {
  CreatePullRequestReviewBody,
  GetPullRequestsQuery,
  MergePullRequestBody,
} from '../../../api/rooms/prs/prs.schema.js';
import { redis } from '../../../lib/redis.js';
import {
  createPullRequestReview as createPullRequestReviewOnGithub,
  getPullRequest,
  listPullRequestReviews,
  listPullRequests,
  mergePullRequest as mergePullRequestOnGithub,
} from '../../github/github.service.js';
import { getRoomRepoContext } from '../repo/room-repo-context.service.js';

/*
 * PR 목록은 매 요청 GitHub 라이브 호출이라 단기 TTL 캐시로 호출수·지연을 줄인다.
 * 캐시는 레포+상태+GitHub페이지 단위(토큰 무관) — 같은 레포 PR 목록은 어느 멤버가 봐도 동일하므로
 * 한 명의 조회가 다른 멤버의 캐시도 데워준다. merged/closed 는 동일하게 githubState='closed'
 * 를 받아오므로 같은 캐시 엔트리를 공유한다(필터만 다름).
 */
const PR_LIST_CACHE_TTL_SEC = 30;

/*
 * merged/closed 는 GitHub closed 목록을 받아 merged_at 으로 가르므로, 한 클라이언트
 * 페이지(limit)를 채우려면 closed 를 여러 장 당겨야 할 수 있다. 같은 호출 수로 더 멀리
 * 보도록 limit 과 상관없이 GitHub 최대치인 100개씩 훑고, 무한 스캔은 장수로 막는다
 * (= 최근에 만든 closed PR 1,000개까지만 보여준다).
 */
const CLOSED_SCAN_PAGE_SIZE = 100;
const MAX_CLOSED_PAGES_SCAN = 10;

type RawPull = Awaited<ReturnType<typeof listPullRequests>>[number];

// PR 목록 캐시 키 접두사 (레포 단위) — 무효화 시 이 접두사로 SCAN 한다.
const prListCacheKeyPrefix = (owner: string, repoName: string) =>
  `pr:list:${owner}/${repoName}:`;

/*
 * 특정 레포의 PR 목록 캐시를 모두 무효화한다(웹훅으로 PR 변경 감지 시 호출).
 * 키가 상태/페이지별로 여러 개라 접두사로 SCAN 해 일괄 삭제한다.
 * (KEYS 는 운영에서 블로킹되므로 SCAN 사용)
 */
export async function invalidatePullRequestListCache(
  owner: string,
  repoName: string,
): Promise<void> {
  const pattern = `${prListCacheKeyPrefix(owner, repoName)}*`;
  const keys: string[] = [];
  let cursor = '0';

  do {
    const [next, found] = await redis.scan(
      cursor,
      'MATCH',
      pattern,
      'COUNT',
      100,
    );
    cursor = next;
    keys.push(...found);
  } while (cursor !== '0');

  if (keys.length > 0) {
    await redis.del(...keys);
  }
}

// GitHub PR 한 페이지를 캐시(레포+상태+페이지 단위)를 거쳐 조회한다.
async function fetchPullsPage(
  accessToken: string,
  owner: string,
  repoName: string,
  githubState: 'open' | 'closed' | 'all',
  page: number,
  limit: number,
): Promise<RawPull[]> {
  const cacheKey = `${prListCacheKeyPrefix(owner, repoName)}${githubState}:p${page}:l${limit}`;

  const cached = await redis.get(cacheKey);
  if (cached !== null) {
    return JSON.parse(cached) as RawPull[];
  }

  const pulls = await listPullRequests(
    accessToken,
    owner,
    repoName,
    githubState,
    page,
    limit,
  );
  await redis.set(cacheKey, JSON.stringify(pulls), 'EX', PR_LIST_CACHE_TTL_SEC);

  return pulls;
}

function formatPullRequest(pr: RawPull) {
  return {
    number: pr.number,
    title: pr.title,
    state: pr.state,
    is_draft: pr.draft ?? false,
    is_merged: pr.merged_at !== null,
    author: pr.user
      ? {
          github_username: pr.user.login,
          avatar_url: pr.user.avatar_url,
        }
      : null,
    branch: {
      head: pr.head.ref,
      base: pr.base.ref,
    },
    assignees:
      pr.assignees?.map(assignee => ({
        github_username: assignee.login,
        avatar_url: assignee.avatar_url,
      })) ?? [],
    labels: pr.labels.map(label => label.name),
    created_at: pr.created_at,
    updated_at: pr.updated_at,
    merged_at: pr.merged_at,
    html_url: pr.html_url,
  };
}

// 룸(프로젝트) 레포의 PR 목록 조회
export async function getPullRequests(
  userId: string,
  roomId: string,
  query: GetPullRequestsQuery,
) {
  const { accessToken, owner, repoName } = await getRoomRepoContext(
    roomId,
    userId,
  );

  const { state, page, limit } = query;

  /*
   * open/all 은 GitHub 가 그대로 필터해 주므로 단일 페이지 조회로 충분하다.
   * has_more 는 원본 페이지가 가득 찼는지(다음 페이지 존재 가능성)로 판단한다.
   */
  if (state === 'open' || state === 'all') {
    const pulls = await fetchPullsPage(
      accessToken,
      owner,
      repoName,
      state,
      page,
      limit,
    );

    return {
      pull_requests: pulls.map(formatPullRequest),
      pagination: { page, limit, has_more: pulls.length === limit },
    };
  }

  /*
   * merged/closed: GitHub 는 merged 필터를 지원하지 않아 closed 를 받아 merged_at 으로 가른다.
   * closed 한 페이지를 필터하면 limit 보다 짧아지므로, 필터 후 절대 오프셋
   * [(page-1)*limit, page*limit) 구간이 찰 때까지 closed 페이지를 누적해 정확히 limit 개를
   * 반환한다. (빈/짧은 페이지 + has_more 불일치 문제 해소)
   */
  const matches = (pr: RawPull) =>
    state === 'merged' ? pr.merged_at !== null : pr.merged_at === null;

  const wantFrom = (page - 1) * limit;
  const wantTo = page * limit;

  const collected: RawPull[] = [];

  for (let ghPage = 1; ghPage <= MAX_CLOSED_PAGES_SCAN; ghPage += 1) {
    const raw = await fetchPullsPage(
      accessToken,
      owner,
      repoName,
      'closed',
      ghPage,
      CLOSED_SCAN_PAGE_SIZE,
    );
    collected.push(...raw.filter(matches));

    // 이번 구간 너머까지 모았거나, GitHub 가 요청보다 적게 반환(= 마지막 페이지)하면 멈춘다
    if (collected.length > wantTo || raw.length < CLOSED_SCAN_PAGE_SIZE) {
      break;
    }
  }

  /*
   * 더 있는지: 이번 구간 너머로 모은 것이 있을 때만 true.
   * 다음 요청도 처음부터 같은 상한까지만 훑으므로, 상한에 걸려 멈췄다고 true 로 두면
   * 클라이언트가 빈 페이지를 끝없이 요청하게 된다.
   */
  return {
    pull_requests: collected.slice(wantFrom, wantTo).map(formatPullRequest),
    pagination: { page, limit, has_more: collected.length > wantTo },
  };
}

// 룸(프로젝트) 레포의 PR 단건 상세 조회
export async function getPullRequestDetail(
  userId: string,
  roomId: string,
  pullNumber: number,
) {
  const { accessToken, owner, repoName } = await getRoomRepoContext(
    roomId,
    userId,
  );

  const pr = await getPullRequest(accessToken, owner, repoName, pullNumber);

  const reviews = await listPullRequestReviews(
    accessToken,
    owner,
    repoName,
    pullNumber,
  );

  /*
   * 한 리뷰어가 여러 번 리뷰할 수 있으므로, 리뷰어별 최신 1건만 남겨 현재 상태를 보여준다.
   * (submitted_at 이 가장 늦은 리뷰 기준)
   */
  const toTime = (value: string | null | undefined): number =>
    typeof value === 'string' ? Date.parse(value) : 0;

  const latestByReviewer = new Map<string, (typeof reviews)[number]>();
  for (const review of reviews) {
    const login = review.user?.login;
    if (login === undefined || login === null) {
      continue;
    }

    const prev = latestByReviewer.get(login);
    if (
      prev === undefined ||
      toTime(review.submitted_at) >= toTime(prev.submitted_at)
    ) {
      latestByReviewer.set(login, review);
    }
  }

  const reviewers = [...latestByReviewer.values()].map(review => ({
    github_username: review.user!.login,
    avatar_url: review.user?.avatar_url ?? null,
    state: review.state,
    submitted_at: review.submitted_at ?? null,
  }));

  return {
    number: pr.number,
    title: pr.title,
    state: pr.state,
    is_draft: pr.draft ?? false,
    is_merged: pr.merged_at !== null,
    // 상세 전용(pulls.get 에만 존재)
    body: pr.body ?? null,
    mergeable: pr.mergeable ?? null,
    // pulls.get 은 user 를 항상 반환(목록의 pulls.list 와 달리 non-null)
    author: {
      github_username: pr.user.login,
      avatar_url: pr.user.avatar_url,
    },
    branch: {
      head: pr.head.ref,
      base: pr.base.ref,
    },
    assignees:
      pr.assignees?.map(assignee => ({
        github_username: assignee.login,
        avatar_url: assignee.avatar_url,
      })) ?? [],
    reviewers,
    labels: pr.labels.map(label => label.name),
    changes: {
      additions: pr.additions,
      deletions: pr.deletions,
      changed_files: pr.changed_files,
      commits: pr.commits,
    },
    created_at: pr.created_at,
    updated_at: pr.updated_at,
    merged_at: pr.merged_at,
    html_url: pr.html_url,
  };
}

// 룸(프로젝트) 레포의 PR 머지
export async function mergePullRequest(
  userId: string,
  roomId: string,
  pullNumber: number,
  body: MergePullRequestBody,
) {
  const { accessToken, owner, repoName } = await getRoomRepoContext(
    roomId,
    userId,
  );

  const result = await mergePullRequestOnGithub(
    accessToken,
    owner,
    repoName,
    pullNumber,
    body.merge_method,
    body.commit_title,
    body.commit_message,
  );

  return {
    merged: result.merged,
    pull_number: pullNumber,
    merge_commit_sha: result.sha,
  };
}

// 룸(프로젝트) 레포의 PR 리뷰 생성 (승인/변경요청/코멘트)
export async function createPullRequestReview(
  userId: string,
  roomId: string,
  pullNumber: number,
  body: CreatePullRequestReviewBody,
) {
  const { accessToken, owner, repoName } = await getRoomRepoContext(
    roomId,
    userId,
  );

  const result = await createPullRequestReviewOnGithub(
    accessToken,
    owner,
    repoName,
    pullNumber,
    body.event,
    body.body,
  );

  return {
    pull_number: pullNumber,
    review_id: result.id,
    state: result.state,
    submitted_at: result.submittedAt,
  };
}
