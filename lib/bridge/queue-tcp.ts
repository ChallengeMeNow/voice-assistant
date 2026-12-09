// Démon (Mac): TCP cez ioredis, blokujúce BRPOP. Nikdy z Vercel kódu.
import { Redis, type RedisOptions } from "ioredis";
import { makeBridge, type DropInfo, type Ops } from "./queue.js";
import type { BridgeStore } from "./types.js";

export type TcpBridge = BridgeStore & {
  /**
   * Zahodí spojenie pre claim/putResult a otvorí nové. Pri odpojenej sieti ioredis drží príkazy
   * v offline fronte a nikdy neodmietne (maxRetriesPerRequest: null), takže visiaci BRPOP sa
   * sám neukončí; démon ho po tvrdom strope odpíše a zavolá toto.
   */
  reset(): void;
  close(): void;
};

function opsFor(r: Redis): Ops {
  const getRedis = () => r;
  return {
    async lpush(key, val) {
      await getRedis().lpush(key, val);
    },
    async brpop(key, sec) {
      const res = await getRedis().brpop(key, sec);
      return res ? res[1] : null;
    },
    async lrange(key, a, b) {
      return getRedis().lrange(key, a, b);
    },
    async lrem(key, val) {
      return getRedis().lrem(key, 0, val); // 0 = všetky kópie, pozri Ops.lrem v queue.ts
    },
    async set(key, val, ex) {
      await getRedis().set(key, val, "EX", ex);
    },
    async setnx(key, val, ex) {
      return (await getRedis().set(key, val, "EX", ex, "NX")) === "OK";
    },
    async get(key) {
      return getRedis().get(key);
    },
    async getdel(key) {
      return getRedis().getdel(key);
    },
    async exists(key) {
      return (await getRedis().exists(key)) > 0;
    },
    async del(key) {
      await getRedis().del(key);
    },
  };
}

export type RedisFactory = (url: string, options: RedisOptions) => Redis;
const realFactory: RedisFactory = (url, options) => new Redis(url, options);

export function tcpBridge(
  tcpUrl: string,
  onDrop?: (info: DropInfo) => void,
  createRedis: RedisFactory = realFactory,
): TcpBridge {
  const quiet = (r: Redis) => {
    r.on("error", () => {
      /* reconnect rieši ioredis; visiace spojenie rieši watchdog démona */
    });
    return r;
  };
  // Spojenie pre blokujúci BRPOP: príkazy sa držia v offline fronte (nikdy neodmietnu).
  const makeMain = () =>
    quiet(createRedis(tcpUrl, { lazyConnect: true, keepAlive: 10_000, maxRetriesPerRequest: null }));
  // Vyhradené spojenie pre heartbeat: BRPOP drží svoje spojenie celých 60 s, takže SET na tom
  // istom by čakal za ním a liveness by nesel 60 s cyklus BRPOP namiesto 30 s intervalu.
  // Príkazy tu majú ohraničený čas (odmietnu sa), aby sa pri odpojenej sieti nehromadili.
  const hb = quiet(
    createRedis(tcpUrl, { lazyConnect: true, keepAlive: 10_000, maxRetriesPerRequest: 1, commandTimeout: 10_000 }),
  );
  // Ops sa viažu na ZACHYTENÚ instanciu (nie na premennú `main`): opustený claim po reset() musí
  // dobehnúť na starom, odpojenom spojení a tam zlyhať. Keby pokračoval na novom, mohol by
  // zapísať značku 'prevzaté' a vrátiť úlohu promisu, ktorý už nikto nečíta (tichá strata),
  // alebo vystreliť BRPOP a pohltiť čerstvú úlohu. Nové volania idú cez `current`.
  const bridgeFor = (r: Redis) => makeBridge(opsFor(r), "daemon", undefined, onDrop);
  let main = makeMain();
  let current = bridgeFor(main);
  const beatBridge = makeBridge(opsFor(hb), "daemon");
  const delegated = Object.fromEntries(
    (Object.keys(current) as (keyof BridgeStore)[]).map((k) => [
      k,
      (...args: unknown[]) => (current[k] as (...a: unknown[]) => unknown)(...args),
    ]),
  ) as unknown as BridgeStore;
  return {
    ...delegated,
    beat: (now) => beatBridge.beat(now),
    reset() {
      const old = main;
      main = makeMain();
      current = bridgeFor(main);
      old.disconnect();
    },
    close() {
      main.disconnect();
      hb.disconnect();
    },
  };
}
