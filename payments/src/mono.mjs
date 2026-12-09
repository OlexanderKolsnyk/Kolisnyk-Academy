import { createPublicKey, verify } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { HttpError } from './common.mjs';
const API = 'https://api.monobank.ua';
export async function monoRequest(env, path, body) {
  if (!env.MONOBANK_API_TOKEN) throw new HttpError(503, 'payments_not_configured');
  let response;
  try {
    response = await (env.MONO_FETCH || fetch)(API + path, {
      method: body ? 'POST' : 'GET', headers: { 'X-Token': env.MONOBANK_API_TOKEN, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(12000)
    });
  } catch { throw new HttpError(503, 'bank_unavailable'); }
  if (!response.ok) throw new HttpError(response.status >= 500 || response.status === 429 ? 503 : 422, 'bank_request_failed');
  try { return await response.json(); } catch { throw new HttpError(503, 'bank_invalid_response'); }
}
function validPEM(base64) {
  if (typeof base64 !== 'string' || base64.length > 4096) throw new HttpError(503, 'bank_invalid_key');
  try {
    const pem = Buffer.from(base64, 'base64').toString('utf8');
    if (createPublicKey(pem).asymmetricKeyType !== 'ec') throw new Error();
    return pem;
  } catch { throw new HttpError(503, 'bank_invalid_key'); }
}
const keyLoads = new WeakMap();
async function publicKey(env, force = false) {
  if (keyLoads.has(env.DB)) return keyLoads.get(env.DB);
  const pending = fetchPublicKey(env, force);
  keyLoads.set(env.DB, pending);
  try { return await pending; } finally { keyLoads.delete(env.DB); }
}
async function fetchPublicKey(env, force = false) {
  const cached = await env.DB.prepare('SELECT pem,refresh_after FROM monobank_keys WHERE id=1').first();
  if (cached?.pem && !force) return { pem: cached.pem, fetched: false };
  const now = Date.now();
  const claim = await env.DB.prepare(`INSERT INTO monobank_keys(id,refresh_after) VALUES(1,?)
    ON CONFLICT(id) DO UPDATE SET refresh_after=excluded.refresh_after WHERE monobank_keys.refresh_after<=?
    RETURNING id`).bind(now + 60000, now).first();
  if (!claim) {
    if (cached?.pem) return { pem: cached.pem, fetched: false };
    throw new HttpError(503, 'bank_key_temporarily_unavailable');
  }
  const result = await monoRequest(env, '/api/merchant/pubkey');
  const pem = validPEM(result.key);
  await env.DB.prepare('UPDATE monobank_keys SET pem=? WHERE id=1').bind(pem).run();
  return { pem, fetched: true };
}
export async function verifyWebhook(env, bytes, signature) {
  if (!signature) throw new HttpError(401, 'missing_signature');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(signature) || signature.length > 200) throw new HttpError(401, 'invalid_signature');
  const der = Buffer.from(signature, 'base64');
  if (der.length < 64 || der.length > 80 || der.toString('base64') !== signature) throw new HttpError(401, 'invalid_signature');
  const check = pem => { try { return verify('sha256', bytes, { key: pem, dsaEncoding: 'der' }, der); } catch { return false; } };
  const first = await publicKey(env);
  if (check(first.pem)) return;
  if (!first.fetched && check((await publicKey(env, true)).pem)) return;
  throw new HttpError(401, 'invalid_signature');
}
export function invoiceRequest(env, order, product, token) {
  const redirect = new URL('payment-status.html', env.FRONTEND_URL);
  redirect.hash = new URLSearchParams({ order: order.id, token }).toString();
  return {
    amount: order.expected_amount, ccy: order.currency, paymentType: 'debit', validity: 3600,
    merchantPaymInfo: { reference: order.id, destination: product.name,
      basketOrder: [{ name: product.name, qty: 1, sum: order.expected_amount, unit: 'шт.', code: product.sku }] },
    redirectUrl: redirect.href, webHookUrl: new URL('/api/payments/webhook', env.PUBLIC_API_URL).href
  };
}
