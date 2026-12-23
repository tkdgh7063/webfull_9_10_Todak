/*
 * GitHub 웹훅 → 연결된 룸 찾기 통합테스트
 * - 레포 이름은 GitHub 에서 바꾸거나 다른 계정으로 옮기면 달라지고, 번호(repository.id)는 그대로다.
 * - 이름이 달라진 뒤에도 카드와 알림이 이어지는지 실제 DB(unique 제약 포함)로 확인한다.
 */
import crypto from 'node:crypto';

import { beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '@/lib/prisma.js';

import {
  addMember,
  createUserWithToken,
  request,
  seedRoom,
  type TestUser,
} from '../app-harness.js';

const REPO_NUMBER = 1_234_567_890;

function repository(fullName: string, id = REPO_NUMBER) {
  const [login, name] = fullName.split('/');

  return { id, name, owner: { login } };
}

// GitHub 처럼 본문을 WEBHOOK_SECRET 으로 서명해 보낸다
function sendWebhook(event: string, payload: object) {
  const body = JSON.stringify(payload);
  const signature = crypto
    .createHmac('sha256', process.env.WEBHOOK_SECRET ?? '')
    .update(body)
    .digest('hex');

  return request()
    .post('/webhooks/github')
    .set('Content-Type', 'application/json')
    .set('X-Hub-Signature-256', `sha256=${signature}`)
    .set('X-GitHub-Event', event)
    .set('X-GitHub-Delivery', crypto.randomUUID())
    .send(body);
}

function closeIssue(fullName: string, repoNumber?: number) {
  return sendWebhook('issues', {
    action: 'closed',
    issue: { number: 7, title: '로그인 버그', state: 'closed' },
    repository: repository(fullName, repoNumber),
  });
}

function openPullRequest(fullName: string) {
  return sendWebhook('pull_request', {
    action: 'opened',
    pull_request: { number: 8, title: '수정', state: 'open', merged: false },
    repository: repository(fullName),
  });
}

describe('POST /webhooks/github - 연결된 룸 찾기', () => {
  let host: TestUser;
  let roomId: string;

  // 룸에 octo/app 을 연결하고, 7번 이슈의 카드를 하나 둔다
  async function connect(githubRepoId: string | null) {
    const repo = await prisma.repo.create({
      data: { roomId, fullName: 'octo/app', githubRepoId },
    });
    await prisma.todo.create({
      data: {
        roomId,
        repoId: repo.id,
        githubIssueNumber: 7,
        title: '로그인 버그',
      },
    });

    return repo;
  }

  const isCardDone = async () => {
    const card = await prisma.todo.findFirstOrThrow({ where: { roomId } });

    return card.isDone;
  };

  beforeEach(async () => {
    host = await createUserWithToken();
    ({ roomId } = await seedRoom(host.id));
  });

  it.each([
    ['레포 이름을 바꿔도', 'octo/app-v2'],
    ['레포를 다른 계정으로 옮겨도', 'octo-team/app'],
  ])('%s 카드와 알림이 이어진다', async (_, renamed) => {
    const repo = await connect(String(REPO_NUMBER));

    const closed = await closeIssue(renamed);
    const opened = await openPullRequest(renamed);

    expect([closed.status, opened.status]).toEqual([200, 200]);
    expect(await isCardDone()).toBe(true);
    expect(await prisma.notification.count({ where: { roomId } })).toBe(1);
    // 앱이 GitHub 을 부를 때 쓰는 이름도 새 이름으로 바뀐다
    expect(
      await prisma.repo.findUniqueOrThrow({ where: { id: repo.id } }),
    ).toMatchObject({ fullName: renamed });
  });

  it('번호를 아직 모르면 이름으로 찾고, 번호를 저장해 다음 이름 변경에 대비한다', async () => {
    const repo = await connect(null);

    await sendWebhook('ping', { repository: repository('octo/app') });
    expect(
      await prisma.repo.findUniqueOrThrow({ where: { id: repo.id } }),
    ).toMatchObject({ githubRepoId: String(REPO_NUMBER) });

    await closeIssue('octo/app-v2');
    expect(await isCardDone()).toBe(true);
  });

  it('새 이름을 다른 룸이 이미 쓰고 있어도 이벤트는 처리한다', async () => {
    const repo = await connect(String(REPO_NUMBER));
    const other = await seedRoom(host.id);
    await prisma.repo.create({
      data: { roomId: other.roomId, fullName: 'octo/app-v2' },
    });

    const res = await closeIssue('octo/app-v2');

    expect(res.status).toBe(200);
    expect(await isCardDone()).toBe(true);
    expect(
      await prisma.repo.findUniqueOrThrow({ where: { id: repo.id } }),
    ).toMatchObject({ fullName: 'octo/app' });
  });

  it('옛 이름으로 새로 만든 레포를 다시 연결하면 새 레포를 따라간다', async () => {
    await connect(String(REPO_NUMBER));

    const res = await request()
      .put(`/api/rooms/${roomId}/repo`)
      .set('Authorization', host.auth)
      .send({ repo_full_name: 'octo/app' });
    expect(res.status).toBe(200);

    // 이름이 바뀐 옛 레포의 이벤트는 더 이상 이 룸의 것이 아니다
    await closeIssue('octo/app-v2');
    expect(await isCardDone()).toBe(false);

    await closeIssue('octo/app', REPO_NUMBER + 1);
    expect(await isCardDone()).toBe(true);
  });

  it('연결하지 않은 레포의 이벤트는 200 으로 받고 아무것도 바꾸지 않는다', async () => {
    await connect(String(REPO_NUMBER));

    const res = await closeIssue('someone/else', REPO_NUMBER + 1);

    expect(res.status).toBe(200);
    expect(await isCardDone()).toBe(false);
  });
});
