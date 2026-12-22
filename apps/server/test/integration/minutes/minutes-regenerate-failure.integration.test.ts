/*
 * [영역 8] 재생성에 실패한 회의록 (HTTP 통합)
 * - 재생성에 실패해도 이전 초안은 기본 목록에 남고 제목도 유지된다.
 * - 첫 생성부터 실패해 본문이 없는 회의록은 전처럼 기본 목록에서 빠진다.
 *
 * 워커의 최종 실패 처리(status='failed')는 DB 에 직접 만들어 재현한다.
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '@/lib/prisma.js';

import { createUserWithToken, request, seedRoom } from '../app-harness.js';

describe('재생성에 실패한 회의록 (integration)', () => {
  let auth: string;
  let userId: string;
  let roomId: string;
  let meetingId: string;

  beforeEach(async () => {
    const host = await createUserWithToken();
    const room = await seedRoom(host.id);
    auth = host.auth;
    userId = host.id;
    roomId = room.roomId;

    const meeting = await prisma.meeting.create({
      data: {
        roomId,
        privateRoomId: room.privateRoomIds[0],
        hostId: userId,
        status: 'ended',
        endedAt: new Date(),
      },
    });
    meetingId = meeting.id;
  });

  const generate = (body: { title?: string } = {}) =>
    request()
      .post(`/api/rooms/${roomId}/minutes/generate`)
      .set('Authorization', auth)
      .send({ meeting_id: meetingId, ...body });

  const failGeneration = () =>
    prisma.minutes.update({
      where: { meetingId },
      data: { status: 'failed' },
    });

  const getList = async () => {
    const res = await request()
      .get(`/api/rooms/${roomId}/minutes`)
      .set('Authorization', auth);
    expect(res.status).toBe(200);
    return res.body.data as {
      minutes: Array<{ title: string; status: string }>;
      pagination: { total_count: number };
    };
  };

  const createDraft = () =>
    prisma.minutes.create({
      data: {
        roomId,
        authorId: userId,
        meetingId,
        title: '5월 23일 스프린트 회의',
        type: 'meeting',
        contentMd: '# 고쳐 둔 초안',
      },
    });

  it('이전 초안은 기본 목록에 제목 그대로 남는다', async () => {
    await createDraft();
    expect((await generate()).status).toBe(202);
    await failGeneration();

    const { minutes, pagination } = await getList();
    expect(minutes).toMatchObject([
      { title: '5월 23일 스프린트 회의', status: 'failed' },
    ]);
    expect(pagination.total_count).toBe(1);
  });

  it('제목을 지정한 재생성은 지정한 제목을 쓴다', async () => {
    await createDraft();

    const res = await generate({ title: '새 제목' });

    expect(res.body.data).toMatchObject({
      title: '새 제목',
      status: 'generating',
    });
  });

  it('첫 생성부터 실패한 회의록은 기본 목록에서 빠진다', async () => {
    expect((await generate()).status).toBe(202);
    await failGeneration();

    const { minutes, pagination } = await getList();
    expect(minutes).toEqual([]);
    expect(pagination.total_count).toBe(0);
  });
});
