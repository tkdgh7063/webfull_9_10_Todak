/*
 * 측정용 시드 고정 시뮬레이션 대화. 실제 회의 데이터가 아니다.
 * 같은 seed 면 항상 같은 대화가 나와 Before/After 비교 조건이 같다.
 */
export interface Msg {
  createdAt: Date;
  content: string | null;
  user: { githubUsername: string };
}

function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const USERS = ['alice-dev', 'bob1234', 'charlie-kim', 'dana-park'];
const TEXTS = [
  '소켓 연결 끊김 재현됐어요',
  '이 부분 PR 올려둘게요',
  'Redis 캐시 TTL은 30초로 할까요?',
  '응',
  'ㅇㅋ',
  '좋아요 그렇게 가죠',
  '웹훅 중복 이벤트는 delivery id로 거르면 될 것 같아요',
  '마이그레이션 충돌 나서 rebase 다시 했습니다',
  '오늘 할 일: 회의록 재생성 경합 테스트 추가',
  'BullMQ 재시도 3회, 백오프는 지수로 설정했어요',
  '프론트에서 409 받으면 토스트만 띄우면 됩니다',
  '확인했습니다',
  '이슈 #120 담당은 제가 할게요',
  '배포는 금요일 오후 말고 목요일에 하죠',
];
const NOISE = ['', '   ', '👍', '😂😂', '!!', '…', '🙏', null];

export function simulate(
  count: number,
  noiseRatio: number,
  seed: number,
): Msg[] {
  const rand = mulberry32(seed);
  const start = Date.parse('2026-06-17T04:00:00.000Z');
  return Array.from({ length: count }, (_, i) => {
    const noisy = rand() < noiseRatio;
    const content = noisy
      ? NOISE[Math.floor(rand() * NOISE.length)]
      : TEXTS[Math.floor(rand() * TEXTS.length)];
    return {
      createdAt: new Date(start + i * 15_000),
      content,
      user: { githubUsername: USERS[Math.floor(rand() * USERS.length)] },
    };
  });
}
