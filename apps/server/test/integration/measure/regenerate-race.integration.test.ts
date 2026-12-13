/*
 * [측정 1-3] 회의록 동시 재생성 경합 (#356)
 *
 * 시나리오: 같은 회의의 회의록이 failed(또는 draft) 상태일 때
 *           POST /minutes/generate 를 동시에 CONCURRENCY 개 보낸다.
 * 측정값:   라운드마다 addJob('minutes-generation') 호출 수(= 큐 enqueue 건수)와
 *           202 응답 수. 정상이면 라운드당 1건이어야 한다.
 *
 * 조건: 실제 Postgres(임베디드 PG 18) + Express 앱을 supertest 로 같은 프로세스에서 호출.
 *       BullMQ addJob 은 setup.ts 에서 모킹(호출 횟수만 센다).
 *
 * #356 이전 커밋(fa47f2d^)에 이 파일을 복사해 돌리면 Before 값을 얻는다.
 *   MEASURE_ROUNDS, MEASURE_CONCURRENCY 환경변수로 조건을 바꿀 수 있다.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { addJob } from '@/jobs/queues/index.js';
import { prisma } from '@/lib/prisma.js';

import { createUserWithToken, request, seedRoom } from '../app-harness.js';
import { report } from '../../measure/report.js';

const ROUNDS = Number(process.env.MEASURE_ROUNDS ?? 30);
const CONCURRENCY = Number(process.env.MEASURE_CONCURRENCY ?? 10);

describe('[측정] 회의록 동시 재생성 경합', () => {
  let auth: string;
  let roomId: string;
  let meetingId: string;
  let minutesId: string;
  let userId: string;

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

    const minutes = await prisma.minutes.create({
      data: {
        roomId,
        authorId: userId,
        meetingId,
        title: '실패한 회의록',
        type: 'meeting',
        status: 'failed',
        actionItems: [],
      },
    });
    minutesId = minutes.id;
  });

  it(`동시 ${CONCURRENCY}회 재생성 요청 × ${ROUNDS}라운드 → 라운드당 enqueue 건수`, async () => {
    const enqueuedPerRound: number[] = [];
    const acceptedPerRound: number[] = [];

    for (let round = 0; round < ROUNDS; round++) {
      // 매 라운드 failed 상태로 되돌린 뒤 동시에 요청
      await prisma.minutes.update({
        where: { id: minutesId },
        data: { status: 'failed' },
      });
      vi.mocked(addJob).mockClear();

      const responses = await Promise.all(
        Array.from({ length: CONCURRENCY }, () =>
          request()
            .post(`/api/rooms/${roomId}/minutes/generate`)
            .set('Authorization', auth)
            .send({ meeting_id: meetingId }),
        ),
      );

      enqueuedPerRound.push(
        vi
          .mocked(addJob)
          .mock.calls.filter(([name]) => name === 'minutes-generation').length,
      );
      acceptedPerRound.push(responses.filter(r => r.status === 202).length);
    }

    const sum = enqueuedPerRound.reduce((a, b) => a + b, 0);
    const summary = {
      rounds: ROUNDS,
      concurrency: CONCURRENCY,
      enqueue_avg: +(sum / ROUNDS).toFixed(2),
      enqueue_min: Math.min(...enqueuedPerRound),
      enqueue_max: Math.max(...enqueuedPerRound),
      rounds_with_duplicate: enqueuedPerRound.filter(n => n > 1).length,
      accepted_202_avg: +(
        acceptedPerRound.reduce((a, b) => a + b, 0) / ROUNDS
      ).toFixed(2),
      enqueued_per_round: enqueuedPerRound.join(','),
    };
    report('regenerate-race', summary);

    expect(Math.max(...enqueuedPerRound)).toBe(1);
  });
});
