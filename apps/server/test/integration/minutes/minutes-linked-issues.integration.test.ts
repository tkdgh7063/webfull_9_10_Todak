/*
 * [영역 8] 회의록에서 발행한 이슈 번호 (HTTP 통합)
 * - 발행한 이슈는 Todo(minutesId + githubIssueNumber)로만 남는다.
 * - 목록·상세·수정·재생성 응답의 linked_issue_numbers 가 그 Todo 와 일치하는지 확인한다.
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '@/lib/prisma.js';

import { createUserWithToken, request, seedRoom } from '../app-harness.js';

describe('회의록에 연결된 이슈 번호 (integration)', () => {
  let auth: string;
  let roomId: string;
  let meetingId: string;
  let minutesId: string;

  beforeEach(async () => {
    const host = await createUserWithToken();
    const room = await seedRoom(host.id);
    auth = host.auth;
    roomId = room.roomId;

    const meeting = await prisma.meeting.create({
      data: {
        roomId,
        privateRoomId: room.privateRoomIds[0],
        hostId: host.id,
        status: 'ended',
        endedAt: new Date(),
      },
    });
    meetingId = meeting.id;

    const repo = await prisma.repo.create({
      data: { roomId, fullName: 'acme/app' },
    });
    const minutes = await prisma.minutes.create({
      data: {
        roomId,
        meetingId,
        authorId: host.id,
        title: '스프린트 회의',
        type: 'meeting',
      },
    });
    const other = await prisma.minutes.create({
      data: { roomId, authorId: host.id, title: '다른 회의', type: 'meeting' },
    });
    minutesId = minutes.id;

    await prisma.todo.createMany({
      data: [
        { title: '나중 이슈', minutesId, githubIssueNumber: 15 },
        { title: '먼저 이슈', minutesId, githubIssueNumber: 12 },
        { title: '발행하지 않은 할 일', minutesId, githubIssueNumber: null },
        { title: '다른 회의', minutesId: other.id, githubIssueNumber: 13 },
        { title: '회의와 무관', minutesId: null, githubIssueNumber: 14 },
      ].map(todo => ({ ...todo, roomId, repoId: repo.id })),
    });
  });

  const getListed = async () => {
    const res = await request()
      .get(`/api/rooms/${roomId}/minutes`)
      .set('Authorization', auth);
    expect(res.status).toBe(200);
    return (
      res.body.data.minutes as Array<{
        id: string;
        linked_issue_numbers: number[];
      }>
    ).find(m => m.id === minutesId);
  };

  it('목록과 상세에 이 회의록에서 발행한 이슈만 번호순으로 나온다', async () => {
    const detail = await request()
      .get(`/api/rooms/${roomId}/minutes/${minutesId}`)
      .set('Authorization', auth);

    expect((await getListed())?.linked_issue_numbers).toEqual([12, 15]);
    expect(detail.body.data.linked_issue_numbers).toEqual([12, 15]);
  });

  it('회의록을 수정한 응답에도 같은 번호가 나온다', async () => {
    const res = await request()
      .patch(`/api/rooms/${roomId}/minutes/${minutesId}`)
      .set('Authorization', auth)
      .send({ status: 'confirmed' });

    expect(res.status).toBe(200);
    expect(res.body.data.linked_issue_numbers).toEqual([12, 15]);
  });

  it('회의록을 재생성하는 응답에도 같은 번호가 나온다', async () => {
    const res = await request()
      .post(`/api/rooms/${roomId}/minutes/generate`)
      .set('Authorization', auth)
      .send({ meeting_id: meetingId });

    expect(res.status).toBe(202);
    expect(res.body.data.linked_issue_numbers).toEqual([12, 15]);
  });

  it('카드를 지우면 번호도 빠진다', async () => {
    await prisma.todo.deleteMany({ where: { githubIssueNumber: 12 } });

    expect((await getListed())?.linked_issue_numbers).toEqual([15]);
  });
});
