// Sonda: funguje BRPOP cez Redis protokol na Upstashi? (Task 1, mostík na Mac)
// Spustenie: node --env-file=.env scripts/probe-brpop.mjs
// Potrebuje UPSTASH_REDIS_TCP_URL (rediss://). Hodnotu nikdy nevypisuje.
// Overuje len krátke blokovanie (5 s a 10 s), NIE 60 s nečinnosti ani uspanie Macu.
import { Redis } from 'ioredis';

const url = process.env.UPSTASH_REDIS_TCP_URL;
if (!url) { console.error('chýba UPSTASH_REDIS_TCP_URL'); process.exit(1); }

const opt = { connectTimeout: 8000, retryStrategy: () => null, maxRetriesPerRequest: 0 };
const key = `bridge:probe:${Date.now()}`;
const r = new Redis(url, opt);
r.on('error', (e) => console.log('chyba spojenia:', e.code ?? 'neznáma'));

try {
  console.log('ping', await r.ping());
  let t = Date.now();
  console.log('brpop prázdny (5 s) ->', await r.brpop(key, 5), 'ms', Date.now() - t);
  const w = new Redis(url, opt);
  t = Date.now();
  setTimeout(() => w.lpush(key, 'job1'), 2000);
  console.log('brpop + lpush po 2 s ->', await r.brpop(key, 10), 'ms', Date.now() - t);
  await w.quit();
} catch (e) {
  console.log('FAIL', e.message.replace(/\S*upstash\S*/g, '<host>'));
} finally {
  try { await r.del(key); console.log('exists po cleanupe', await r.exists(key)); } catch {}
  r.disconnect();
}
