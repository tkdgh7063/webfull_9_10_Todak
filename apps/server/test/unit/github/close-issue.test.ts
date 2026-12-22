/*
 * closeIssue 가 GitHub 의 410/404 를 구분하는지 검증한다.
 * - 410: 이슈가 GitHub 에서 삭제됨 → 이미 열려 있지 않으므로 성공
 * - 404: 이슈가 없을 때뿐 아니라 이 토큰으로 볼 수 없거나 고칠 권한이 없을 때도 온다
 *        → 레포에서 이슈를 고칠 권한이 확인될 때만 성공
 */
import { RequestError } from '@octokit/request-error';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockUpdateIssue = vi.fn();
const mockGetRepo = vi.fn();

vi.mock('@octokit/rest', () => ({
  Octokit: class {
    issues = { update: mockUpdateIssue };
    repos = { get: mockGetRepo };
  },
}));

import { closeIssue } from '@/services/github/github.service.js';

function ghError(status: number) {
  return new RequestError('boom', status, {
    request: { method: 'PATCH', url: 'https://api.github.com', headers: {} },
  });
}

function repoWithPermissions(permissions: { push: boolean; triage: boolean }) {
  return {
    data: { permissions: { admin: false, pull: true, ...permissions } },
  };
}

const close = () => closeIssue('gho_token', 'octo', 'app', 7);

describe('closeIssue', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('이슈를 닫으면 레포를 따로 조회하지 않는다', async () => {
    mockUpdateIssue.mockResolvedValue({});

    await expect(close()).resolves.toBeUndefined();
    expect(mockUpdateIssue).toHaveBeenCalledWith({
      owner: 'octo',
      repo: 'app',
      issue_number: 7,
      state: 'closed',
    });
    expect(mockGetRepo).not.toHaveBeenCalled();
  });

  it('410(삭제된 이슈) → 이미 없는 이슈이므로 성공', async () => {
    mockUpdateIssue.mockRejectedValue(ghError(410));

    await expect(close()).resolves.toBeUndefined();
  });

  it.each([
    ['쓰기', { push: true, triage: true }],
    ['triage', { push: false, triage: true }],
  ])(
    '404 이고 레포에 %s 권한이 있음 → 이슈가 없는 것이므로 성공',
    async (_name, permissions) => {
      mockUpdateIssue.mockRejectedValue(ghError(404));
      mockGetRepo.mockResolvedValue(repoWithPermissions(permissions));

      await expect(close()).resolves.toBeUndefined();
    },
  );

  it('404 이고 레포도 보이지 않음 → REPO_NOT_FOUND', async () => {
    mockUpdateIssue.mockRejectedValue(ghError(404));
    mockGetRepo.mockRejectedValue(ghError(404));

    await expect(close()).rejects.toMatchObject({ code: 'REPO_NOT_FOUND' });
  });

  it('404 이고 레포를 읽을 수만 있음 → REPO_ADMIN_REQUIRED', async () => {
    mockUpdateIssue.mockRejectedValue(ghError(404));
    mockGetRepo.mockResolvedValue(
      repoWithPermissions({ push: false, triage: false }),
    );

    await expect(close()).rejects.toMatchObject({
      code: 'REPO_ADMIN_REQUIRED',
    });
  });

  it.each([
    [401, 'GITHUB_REAUTH_REQUIRED'],
    [500, 'GITHUB_API_ERROR'],
  ])('%i → %s', async (status, code) => {
    mockUpdateIssue.mockRejectedValue(ghError(status));

    await expect(close()).rejects.toMatchObject({ code });
  });
});
