import { createHmac, randomUUID, randomBytes } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { HttpError, hash, safeEqual, json, parseJSON, readBytes } from './common.mjs';

function sign(env, value) {
  if (!env.ORDER_TOKEN_SECRET || env.ORDER_TOKEN_SECRET.length < 32) throw new HttpError(503, 'missing_secret');
  return createHmac('sha256', env.ORDER_TOKEN_SECRET).update(value).digest('hex');
}

export async function countAttempt(env, scope, identity, duration) {
  const window = Math.floor(Date.now() / duration);
  const key = sign(env, JSON.stringify([scope, identity, window]));
  const row = await env.DB.prepare(`INSERT INTO rate_limits(key,hits,expires_at) VALUES(?,1,?)
    ON CONFLICT(key) DO UPDATE SET hits=hits+1 RETURNING hits`).bind(key, (window+2)*duration).first();
  return row.hits;
}

async function limit(env, request, scope, maximum) {
  const hits = await countAttempt(env, scope, request.headers.get('CF-Connecting-IP') || 'local', 600000);
  if (hits > maximum) throw new HttpError(429, 'rate_limited');
}

// The browser searches a small bounded space. Verification costs one digest.
function signature(env, request, salt, target) {
  return sign(env, JSON.stringify(['browser', request.headers.get('CF-Connecting-IP'), salt, target]));
}

export async function challenge(env, request) {
  await limit(env, request, 'challenge', 30);
  const salt = Date.now() + '.' + randomUUID();
  const target = hash(salt + ':' + (crypto.getRandomValues(new Uint16Array(1))[0] % 8192));
  return { salt, target, signature: signature(env, request, salt, target) };
}

export async function checkProof(env, request, proof) {
  const { salt, answer, signature: mac } = proof || {};
  const age = Date.now() - Number(String(salt).split('.')[0]);
  if (typeof salt !== 'string' || !/^\d{13}\.[a-f0-9-]{36}$/.test(salt) || age < 0 || age > 180000 ||
      !Number.isInteger(answer) || answer < 0 || answer >= 8192 || typeof mac !== 'string' ||
      !safeEqual(mac, signature(env, request, salt, hash(salt + ':' + answer)))) {
    throw new HttpError(403, 'invalid_proof');
  }
  const consumed = await env.DB.prepare('INSERT OR IGNORE INTO rate_limits(key,hits,expires_at) VALUES(?,1,?)')
    .bind('used:' + mac, Date.now()+240000).run();
  if (!consumed.meta.changes) throw new HttpError(403, 'used_proof');
}

export async function forms(request, env, path, cors) {
  if (path === '/api/forms/verify' && request.method === 'POST') {
    await limit(env, request, 'verify', 1200);
    const { receipt, digest } = parseJSON(await readBytes(request, 512)) || {};
    if (!/^[a-f0-9]{64}$/.test(receipt) || !/^[a-f0-9]{64}$/.test(digest)) throw new HttpError(400,'invalid_receipt');
    const result = await env.DB.prepare('DELETE FROM rate_limits WHERE key=? AND expires_at>?')
      .bind('receipt:' + hash(receipt + ':' + digest), Date.now()).run();
    return json({ok: result.meta.changes === 1});
  }
  if (!cors['Access-Control-Allow-Origin']) throw new HttpError(403,'origin_not_allowed');
  if (path === '/api/forms/challenge' && request.method === 'GET') return json(await challenge(env, request), 200, cors);
  if (request.method !== 'POST' || !['/api/forms/lead','/api/forms/analytics'].includes(path)) throw new HttpError(404,'not_found');
  const lead = path.endsWith('/lead');
  await limit(env, request, lead ? 'lead' : 'analytics', lead ? 6 : 180);
  const data = parseJSON(await readBytes(request, lead ? 16850000 : 16384));
  if (data?.type !== (lead ? 'lead' : 'analytics')) throw new HttpError(400,'invalid_type');
  if (lead) await checkProof(env, request, data.proof);
  delete data.proof;
  if (!env.SHEETS_SYNC_URL?.startsWith('https://script.google.com/')) throw new HttpError(503,'missing_forms');
  const payload = JSON.stringify(data);
  const receipt = randomBytes(32).toString('hex');
  await env.DB.prepare('INSERT INTO rate_limits(key,hits,expires_at) VALUES(?,1,?)')
    .bind('receipt:' + hash(receipt + ':' + hash(payload)), Date.now()+120000).run();
  const response = await (env.FORM_FETCH || fetch)(env.SHEETS_SYNC_URL, {
    method:'POST', body:JSON.stringify({payload,receipt}), signal:AbortSignal.timeout(50000)
  });
  if (!response.ok || (await response.json()).ok !== true) throw new HttpError(502,'form_failed');
  return json({ok:true},200,cors);
}

const columns = ['customer_name','customer_email','customer_phone','customer_telegram','delivery_json'];
function dataKey(env) {
  const key = Buffer.from(env.CUSTOMER_DATA_KEY || '', 'base64');
  if (key.length !== 32) throw new HttpError(503,'missing_data_key');
  return crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt','decrypt']);
}

export async function seal(env, id, values) {
  const iv = randomBytes(12);
  const cipher = await crypto.subtle.encrypt(
    {name:'AES-GCM', iv, additionalData:Buffer.from(id)}, await dataKey(env), Buffer.from(JSON.stringify(values))
  );
  const bytes = Buffer.from(cipher);
  return 'ka1:' + Buffer.concat([iv,bytes.subarray(-16),bytes.subarray(0,-16)]).toString('base64');
}

export async function reveal(env, order) {
  if (!order.customer_name?.startsWith('ka1:') || order.customer_email !== null) return order;
  const bytes = Buffer.from(order.customer_name.slice(4), 'base64');
  const clear = await crypto.subtle.decrypt(
    {name:'AES-GCM', iv:bytes.subarray(0,12), additionalData:Buffer.from(order.id)},
    await dataKey(env), Buffer.concat([bytes.subarray(28),bytes.subarray(12,28)])
  );
  const values = JSON.parse(Buffer.from(clear).toString());
  return {...order, ...Object.fromEntries(columns.map((name,i) => [name, values[i]]))};
}

export async function protectOlderOrders(env) {
  const rows = await env.DB.prepare("SELECT * FROM orders WHERE customer_email IS NOT NULL OR substr(customer_name,1,4) <> 'ka1:' LIMIT 25").all();
  if (!rows.results.length) return;
  const updates = await Promise.all(rows.results.map(async row => env.DB.prepare(`UPDATE orders SET customer_name=?,
    customer_email=NULL,customer_phone=NULL,customer_telegram=NULL,delivery_json=NULL
    WHERE id=? AND customer_name=?`).bind(await seal(env,row.id,columns.map(key=>row[key])),row.id,row.customer_name)));
  await env.DB.batch(updates);
}
