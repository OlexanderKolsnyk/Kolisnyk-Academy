import { createHmac, randomUUID } from 'node:crypto';
import { HttpError, hash } from './common.mjs';
export const DAY = 86400000, PERIOD = 30 * DAY, GRACE = 3 * DAY;
export const stmt = (env, sql, ...args) => env.DB.prepare(sql).bind(...args);
export const one = (env, sql, ...args) => stmt(env, sql, ...args).first();
export const rows = async (env, sql, ...args) => (await stmt(env, sql, ...args).all()).results;
export const run = (env, sql, ...args) => stmt(env, sql, ...args).run();
export function id(value) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(400, 'invalid_telegram_id');
  return n;
}
export const admins = env => (env.ADMIN_CHAT_IDS || '').split(',').map(Number).filter(n=>Number.isSafeInteger(n)&&n>0);
export const isAdmin = (env, actor) => admins(env).includes(Number(actor));
export function requireAdmin(env, actor) { if (!isAdmin(env, actor)) throw new HttpError(403, 'admin_only'); }
export const setting = async (env,key,fallback='') => (await one(env,'SELECT value FROM ka_settings WHERE key=?',key))?.value ?? fallback;
export const audit = (env,actor,target,action,detail={}) => run(env,'INSERT INTO ka_audit VALUES(?,?,?,?,?,?)',randomUUID(),actor??null,target??null,action,JSON.stringify(detail),Date.now());
export function status(sub, now = Date.now()) {
  if (sub?.lifetime) return 'lifetime';
  if (!sub?.end_ms) return 'inactive';
  if (now < sub.end_ms) return 'active';
  if (now < sub.end_ms + GRACE) return 'grace_period';
  return 'expired';
}
export const allowed = sub => ['active','grace_period','lifetime'].includes(status(sub));
export async function seedConfiguredLifetime(env,uid) {
  if(!(env.LIFETIME_TELEGRAM_IDS||'').split(',').map(Number).includes(uid))return;
  const key=`config:${uid}`;
  if(await one(env,'SELECT id FROM ka_audit WHERE id=?',key))return;
  await env.DB.batch([
    stmt(env,'INSERT OR IGNORE INTO ka_users(telegram_id,first_seen,last_seen) VALUES(?,?,?)',uid,Date.now(),Date.now()),
    stmt(env,'INSERT OR IGNORE INTO ka_subscriptions(telegram_id,updated_ms) VALUES(?,?)',uid,Date.now())
  ]);
  await setLifetime(env,uid,true,0,key);
}
export async function subscription(env,userId) {
  const uid=id(userId);
  await seedConfiguredLifetime(env,uid);
  return one(env,'SELECT * FROM ka_subscriptions WHERE telegram_id=?',uid);
}
export async function upsertUser(env, user, source = null) {
  const uid=id(user.id), now=Date.now();
  const src=typeof source==='string' && /^[A-Za-z0-9_-]{1,64}$/.test(source) ? source : null;
  await env.DB.batch([
    stmt(env,`INSERT INTO ka_users(telegram_id,username,name,first_source,last_source,first_seen,last_seen)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(telegram_id) DO UPDATE SET username=excluded.username,name=excluded.name,
      last_seen=excluded.last_seen,blocked=0,first_source=COALESCE(ka_users.first_source,excluded.first_source),
      last_source=COALESCE(excluded.last_source,ka_users.last_source)`,uid,user.username||'',[user.first_name,user.last_name].filter(Boolean).join(' ').slice(0,120),src,src,now,now),
    stmt(env,'INSERT OR IGNORE INTO ka_subscriptions(telegram_id,updated_ms) VALUES(?,?)',uid,now)
  ]);
  await seedConfiguredLifetime(env,uid);
}
export async function setLifetime(env,uid,value,actor,key=randomUUID()) {
  await env.DB.batch([
    stmt(env,`UPDATE ka_subscriptions SET lifetime=?,version=version+1,updated_ms=? WHERE telegram_id=? AND lifetime<>?`,value?1:0,Date.now(),uid,value?1:0),
    stmt(env,`INSERT OR IGNORE INTO ka_jobs(id,telegram_id,kind,due_ms,created_ms) VALUES(?,?,'access',?,?)`,`lifetime:${key}`,uid,Date.now(),Date.now()),
    stmt(env,'INSERT OR IGNORE INTO ka_audit VALUES(?,?,?,?,?,?)',key,actor,uid,'lifetime',JSON.stringify({enabled:value}),Date.now())
  ]);
}
export const claimToken = (env,orderId) => createHmac('sha256',env.ORDER_TOKEN_SECRET).update(`academy-claim:${orderId}`).digest('base64url').slice(0,32);
export async function claimLink(env,order) {
  if(env.ACADEMY_ENABLED!=='true' || order.product_id!=='bloom-club' || order.status!=='success' || order.final_amount!==order.expected_amount || !env.BOT_USERNAME) return null;
  const token=claimToken(env,order.id);
  await run(env,'INSERT OR IGNORE INTO ka_order_links(order_id,claim_hash) VALUES(?,?)',order.id,hash(token));
  return `https://t.me/${env.BOT_USERNAME}?start=claim_${token}`;
}
// Called in the SAME batch as bank state changes. The trigger rebuilds entitlement atomically.
export function bankStatements(env,orderId) {
  if(env.ACADEMY_ENABLED!=='true') return [];
  return [
    stmt(env,`INSERT OR IGNORE INTO ka_credits(id,telegram_id,provider,transaction_id,paid_ms,duration_ms,amount,currency)
      SELECT 'mono:'||p.invoice_id,l.telegram_id,'mono',p.invoice_id,
       CAST(ROUND((julianday(o.paid_at)-2440587.5)*86400000) AS INTEGER),
       COALESCE(CAST(ROUND((julianday(o.access_until)-julianday(o.paid_at))*86400000) AS INTEGER),?),o.expected_amount,'UAH'
      FROM orders o JOIN payments p ON p.order_id=o.id JOIN ka_order_links l ON l.order_id=o.id
      WHERE o.id=? AND l.telegram_id IS NOT NULL AND o.product_id='bloom-club'
       AND p.status='success' AND p.final_amount=o.expected_amount AND o.paid_at IS NOT NULL
       AND NOT EXISTS(SELECT 1 FROM ka_manual_access m WHERE m.reference=o.id)`,PERIOD,orderId),
    stmt(env,`UPDATE ka_credits SET refunded=1 WHERE provider='mono' AND transaction_id IN
      (SELECT invoice_id FROM payments WHERE order_id=? AND (status='reversed' OR (status='success' AND final_amount=0)))`,orderId),
    stmt(env,`UPDATE ka_credits SET refunded=1 WHERE provider='admin' AND transaction_id='sheet:'||?
      AND EXISTS(SELECT 1 FROM payments p WHERE p.order_id=? AND (p.status='reversed' OR (p.status='success' AND p.final_amount=0)))`,orderId,orderId),
    stmt(env,`INSERT OR IGNORE INTO ka_jobs(id,telegram_id,kind,payload,due_ms,created_ms)
      SELECT 'refund-review:'||p.invoice_id||':'||p.modified_ms,l.telegram_id,'alert',?, ?,?
      FROM payments p JOIN ka_order_links l ON l.order_id=p.order_id
      WHERE p.order_id=? AND l.telegram_id IS NOT NULL AND p.status='success' AND p.final_amount>0 AND p.final_amount<p.amount`,
      JSON.stringify({code:'partial_refund_review',orderId}),Date.now(),Date.now(),orderId),
    stmt(env,`UPDATE orders SET fulfillment_status='fulfilled' WHERE id=? AND status='success'
      AND EXISTS(SELECT 1 FROM ka_order_links l JOIN ka_credits c ON c.telegram_id=l.telegram_id
        JOIN payments p ON p.invoice_id=c.transaction_id AND c.provider='mono' WHERE l.order_id=orders.id AND p.order_id=orders.id AND c.refunded=0 AND p.final_amount=p.amount)`,orderId)
  ];
}
export async function claimOrder(env,uid,token) {
  if(!/^[A-Za-z0-9_-]{32}$/.test(token)) throw new HttpError(400,'invalid_claim');
  const link=await one(env,'SELECT * FROM ka_order_links WHERE claim_hash=?',hash(token));
  if(!link || (link.telegram_id && link.telegram_id!==uid)) throw new HttpError(403,'claim_unavailable');
  const results=await env.DB.batch([
    stmt(env,'UPDATE ka_order_links SET telegram_id=? WHERE claim_hash=? AND (telegram_id IS NULL OR telegram_id=?)',uid,hash(token),uid),
    ...bankStatements(env,link.order_id)
  ]);
  if(!results[0].meta.changes) throw new HttpError(409,'claim_already_used');
  await audit(env,uid,uid,'claim_order',{orderId:link.order_id});
  return subscription(env,uid);
}
export async function addCredit(env,{uid,key,days,actor,kind='free'}) {
  id(uid);
  if(!Number.isSafeInteger(days)||days===0||Math.abs(days)>36500) throw new HttpError(400,'invalid_days');
  if(!await one(env,'SELECT telegram_id FROM ka_users WHERE telegram_id=?',uid)) throw new HttpError(404,'user_not_started');
  await env.DB.batch([
    stmt(env,`INSERT OR IGNORE INTO ka_credits(id,telegram_id,provider,transaction_id,paid_ms,duration_ms,kind,currency)
     VALUES(?,?,'admin',?,?,?,?, 'NONE')`,key,uid,key,Date.now(),days*DAY,kind),
    stmt(env,'INSERT OR IGNORE INTO ka_audit VALUES(?,?,?,?,?,?)',key,actor,uid,'days',JSON.stringify({days,kind}),Date.now())
  ]);
}
export async function enqueue(env,key,uid,kind,payload={},due=Date.now()) {
  await run(env,'INSERT OR IGNORE INTO ka_jobs(id,telegram_id,kind,payload,due_ms,created_ms) VALUES(?,?,?,?,?,?)',key,uid,kind,JSON.stringify(payload),due,Date.now());
}
