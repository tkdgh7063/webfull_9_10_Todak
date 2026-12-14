/*
 * 측정용 인메모리 Redis (웹훅 dedup·닫힘 표식에 쓰는 set/get/del 만).
 * 통합테스트 setup 은 Redis 를 "아무것도 안 하는 가짜"로 바꾸는데, 웹훅 순서 보정은
 * Redis 표식에 의존하므로 측정에서는 실제처럼 값을 기억하는 가짜가 필요하다.
 * 같은 프로세스·단일 스레드라 각 명령은 원자적이다(실제 Redis 와 같은 성질).
 */
export function createMemoryRedis() {
  const store = new Map<string, { value: string; expiresAt: number | null }>();

  const alive = (key: string) => {
    const entry = store.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      store.delete(key);
      return undefined;
    }
    return entry;
  };

  return {
    async get(key: string): Promise<string | null> {
      return alive(key)?.value ?? null;
    },
    async set(key: string, value: string, ...args: Array<string | number>) {
      let expiresAt: number | null = null;
      let nx = false;
      for (let i = 0; i < args.length; i++) {
        const a = String(args[i]).toUpperCase();
        if (a === 'EX') expiresAt = Date.now() + Number(args[++i]) * 1000;
        else if (a === 'NX') nx = true;
      }
      if (nx && alive(key) !== undefined) return null;
      store.set(key, { value, expiresAt });
      return 'OK';
    },
    async del(...keys: string[]): Promise<number> {
      let n = 0;
      for (const k of keys) if (store.delete(k)) n += 1;
      return n;
    },
    async flushall() {
      store.clear();
      return 'OK';
    },
  };
}
