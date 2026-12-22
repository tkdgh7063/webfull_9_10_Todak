import { z } from 'zod';

import { logger } from '../../lib/logger.js';
import { prisma } from '../../lib/prisma.js';
import { redis } from '../../lib/redis.js';
import { toSocketError } from '../socket-error.js';
import { TypedIO, TypedSocket } from '../socket.types.js';

/*
 * ────────────────────────────────────────────────────────────
 * 회의록 편집 잠금(advisory) 소켓 핸들러
 *
 * 동시 편집 방지를 위해 minutes 별 lock 을 Redis 에 원자적으로 잡고(SET NX EX),
 * 룸 멤버에게 현황을 브로드캐스트한다.
 *   - 서버는 PATCH 를 강제하지 않는다(협조적) — 입력칸 잠금은 프론트가 처리
 *   - 자동 해제: 명시적 release / 연결이 끊기고 돌아오지 않음 / TTL 만료
 * ────────────────────────────────────────────────────────────
 */

// 편집 잠금 TTL(초) — disconnect 누락·프리징 대비 안전망. 재요청 시 갱신.
const LOCK_TTL_SEC = 300;

/*
 * 연결이 끊긴 뒤 같은 사용자가 돌아오기를 기다리는 시간.
 * 클라이언트(socket.io-client)는 최대 5초 간격으로 재연결하므로 서너 번 시도할 수 있다.
 */
const RECONNECT_GRACE_MS = 15_000;

const lockKey = (minutesId: string) => `minutes:lock:${minutesId}`;

const LockSchema = z.object({ minutes_id: z.string().uuid() });

/*
 * 보유자 본인일 때만 삭제하는 원자적 해제(compare-and-del).
 * get→del 사이에 만료 후 타인이 재획득한 lock 을 잘못 지우지 않도록 Lua 로 처리.
 */
const RELEASE_SCRIPT =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

/*
 * 연결이 끊긴 사용자의 lock 해제 예약 (userId → 해제할 회의록들과 타이머).
 * 편집 화면은 잠깐 끊겨도 그대로라서, 바로 해제하면 편집 중인데 다른 사람이 lock 을 잡는다.
 * socket-session 과 마찬가지로 단일 서버 프로세스 기준이다.
 */
const pendingReleases = new Map<
  string,
  { minutesIds: string[]; timer: NodeJS.Timeout }
>();

// 예약된 해제를 취소하고, 이전 소켓이 쥐고 있던 lock 을 넘겨받는다.
function takeOverPendingRelease(userId: string): string[] {
  const pending = pendingReleases.get(userId);
  if (pending === undefined) {
    return [];
  }

  clearTimeout(pending.timer);
  pendingReleases.delete(userId);

  return pending.minutesIds;
}

export function registerMinutesLockHandlers(io: TypedIO, socket: TypedSocket) {
  const { user } = socket.data;

  // 이 소켓이 보유한 lock 들 — 연결 끊김 시 자동 해제용. 다시 연결됐다면 이전 소켓의 것을 이어받는다
  const heldLocks = new Set<string>(takeOverPendingRelease(user.id));

  // minutes 가 속한 룸을 찾고, 호출자가 그 룸 멤버인지 검증. 멤버면 roomId 반환, 아니면 null.
  const resolveAuthorizedRoomId = async (
    minutesId: string,
  ): Promise<string | null> => {
    const minutes = await prisma.minutes.findUnique({
      where: { id: minutesId },
      select: { roomId: true },
    });
    if (minutes === null) {
      return null;
    }

    const membership = await prisma.roomMember.findFirst({
      where: { roomId: minutes.roomId, userId: user.id },
      select: { id: true },
    });

    return membership === null ? null : minutes.roomId;
  };

  // 보유자 본인 lock 을 해제하고 룸에 알린다.
  const releaseLock = async (minutesId: string): Promise<void> => {
    const removed = await redis.eval(
      RELEASE_SCRIPT,
      1,
      lockKey(minutesId),
      user.id,
    );
    heldLocks.delete(minutesId);

    // 실제로 내 lock 을 지운 경우에만 브로드캐스트(이미 만료/타인 소유면 0)
    if (removed === 1) {
      const minutes = await prisma.minutes.findUnique({
        where: { id: minutesId },
        select: { roomId: true },
      });
      if (minutes !== null) {
        io.to(minutes.roomId).emit('minutes:lock-released', {
          minutes_id: minutesId,
          user_id: user.id,
        });
      }
    }
  };

  socket.on('minutes:request-lock', async raw => {
    try {
      const { minutes_id } = LockSchema.parse(raw);

      const roomId = await resolveAuthorizedRoomId(minutes_id);
      if (roomId === null) {
        return; // 없는 회의록이거나 룸 멤버 아님 — 조용히 무시
      }

      const key = lockKey(minutes_id);
      const acquired = await redis.set(key, user.id, 'EX', LOCK_TTL_SEC, 'NX');

      // 본인이 이미 보유 중이면 재획득으로 간주(TTL 갱신)
      if (acquired === null && (await redis.get(key)) === user.id) {
        await redis.expire(key, LOCK_TTL_SEC);
      } else if (acquired === null) {
        // 타인이 편집 중 — 요청자에게만 거절
        socket.emit('minutes:lock-denied', {
          minutes_id,
          reason: 'already_locked',
        });
        return;
      }

      // 위에서 기다리는 사이 나갔으면 disconnect 처리가 이 lock 을 모르므로 여기서 해제한다
      if (!socket.connected && !heldLocks.has(minutes_id)) {
        await releaseLock(minutes_id);
        return;
      }

      heldLocks.add(minutes_id);
      io.to(roomId).emit('minutes:lock-acquired', {
        minutes_id,
        user_id: user.id,
        login: user.login,
      });
    } catch (err) {
      const payload = toSocketError(
        err,
        'MINUTES_LOCK_ERROR',
        '편집 잠금 처리에 실패했습니다.',
      );
      logger.error({ err }, `[minutes:request-lock] ${user.login} error`);
      socket.emit('error', payload);
    }
  });

  socket.on('minutes:release-lock', async raw => {
    try {
      const { minutes_id } = LockSchema.parse(raw);
      await releaseLock(minutes_id);
    } catch (err) {
      const payload = toSocketError(
        err,
        'MINUTES_LOCK_ERROR',
        '편집 잠금 해제에 실패했습니다.',
      );
      logger.error({ err }, `[minutes:release-lock] ${user.login} error`);
      socket.emit('error', payload);
    }
  });

  // 연결 끊김 시 이 소켓이 쥔 lock 전부 해제(영구 잠금 방지)
  socket.on('disconnect', reason => {
    const minutesIds = [...heldLocks];
    if (minutesIds.length === 0) {
      return;
    }

    const releaseAll = () => {
      for (const minutesId of minutesIds) {
        void releaseLock(minutesId);
      }
    };

    /*
     * 사용자가 직접 나갔거나 서버가 내려가며 끊은 경우는 돌아오지 않으므로 바로 해제한다.
     * 새 세션에 밀려난 소켓도 서버가 끊지만, 같은 사용자의 새 소켓이 곧바로 이어받는다.
     */
    const leftForGood =
      reason === 'client namespace disconnect' ||
      (reason === 'server namespace disconnect' &&
        socket.data.replacedByNewSession !== true);
    if (leftForGood) {
      releaseAll();
      return;
    }

    const timer = setTimeout(() => {
      pendingReleases.delete(user.id);
      releaseAll();
    }, RECONNECT_GRACE_MS);
    timer.unref();
    pendingReleases.set(user.id, { minutesIds, timer });
  });
}
