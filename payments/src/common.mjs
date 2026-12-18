import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';
export class HttpError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}
export const hash = value => createHash('sha256').update(value).digest('hex');
export const tokenFor = (env, id) => createHmac('sha256', env.ORDER_TOKEN_SECRET).update(`order:${id}`).digest('base64url');
// Separate server-only capability for one order's Sheets sync. Never sent to frontend.
export const syncTokenFor = (env, id) => createHmac('sha256', env.ORDER_TOKEN_SECRET).update(`sheets-sync:${id}`).digest('base64url');
export function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}
export const nowISO = () => new Date().toISOString();
export function json(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), { status, headers: {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy':'no-referrer',
    'Strict-Transport-Security':'max-age=31536000', 'X-Frame-Options':'DENY',
    'Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'", ...headers
  }});
}
export async function readBytes(request, max = 16384) {
  if (Number(request.headers.get('content-length')) > max) throw new HttpError(413, 'body_too_large');
  const reader = request.body?.getReader();
  if (!reader) throw new HttpError(400, 'empty_body');
  const chunks = []; let size = 0;
  while (true) {
    const { value, done } = await reader.read(); if (done) break;
    size += value.length;
    if (size > max) { await reader.cancel(); throw new HttpError(413, 'body_too_large'); }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}
export function parseJSON(bytes) {
  try { return JSON.parse(bytes.toString('utf8')); } catch { throw new HttpError(400, 'invalid_json'); }
}
export function validateCustomer(input, product) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'invalid_customer');
  if (Object.keys(input).some(key => !['name','email','phone','telegram','delivery'].includes(key))) throw new HttpError(400,'invalid_field');
  const text = (key, max, source=input) => {
    const value = source[key] ?? '';
    if (typeof value !== 'string' || value.length > max || /[\x00-\x1f]/.test(value)) throw new HttpError(400,'invalid_field');
    return value.trim();
  };
  const name = text('name', 120), email = text('email', 160), phone = text('phone', 30);
  let telegram = text('telegram', 80).replace(/^https?:\/\/(?:www\.)?t\.me\//i, '').replace(/^@/, '').replace(/\/$/, '');
  if (name.length < 2) throw new HttpError(400, 'invalid_name');
  if (telegram && !/^[a-zA-Z][a-zA-Z0-9_]{4,31}$/.test(telegram)) throw new HttpError(400, 'invalid_telegram');
  if (telegram) telegram = '@' + telegram;
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'invalid_email');
  if (phone && !/^\+?\d[\d ()-]{8,22}$/.test(phone)) throw new HttpError(400, 'invalid_phone');
  if (!email && !phone && !telegram) throw new HttpError(400, 'contact_required');
  let delivery = null;
  if (product.kind === 'physical') {
    if (!phone || !input.delivery || typeof input.delivery !== 'object') throw new HttpError(400, 'delivery_required');
    if (Object.keys(input.delivery).some(key => !['city','branch'].includes(key))) throw new HttpError(400,'invalid_delivery');
    const city = text('city',100,input.delivery);
    const branch = text('branch',160,input.delivery);
    if (city.length < 2 || branch.length < 1) throw new HttpError(400, 'delivery_required');
    delivery = { city, branch, carrier: 'Нова пошта', recipient: name, phone };
  }
  return { name, email, phone, telegram, delivery };
}
// Calendar months in Kyiv, including month-end clamping and DST. Gap times move forward.
export function addKyivMonths(iso, months) {
  const formatter = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const parts = value => Object.fromEntries(formatter.formatToParts(new Date(value)).filter(x => x.type !== 'literal').map(x => [x.type, Number(x.value)]));
  const p = parts(iso), target = new Date(Date.UTC(p.year, p.month - 1 + months, 1));
  const year = target.getUTCFullYear(), month = target.getUTCMonth();
  const day = Math.min(p.day, new Date(Date.UTC(year, month + 1, 0)).getUTCDate());
  const wall = Date.UTC(year, month, day, p.hour, p.minute, p.second);
  const offset = value => { const q = parts(value); return Date.UTC(q.year, q.month - 1, q.day, q.hour, q.minute, q.second) - value; };
  const candidates = [wall - offset(wall - 86400000), wall - offset(wall + 86400000)];
  const matching = candidates.filter(value => { const q = parts(value); return q.year === year && q.month === month + 1 && q.day === day && q.hour === p.hour && q.minute === p.minute; });
  return new Date(matching.length ? Math.min(...matching) : Math.max(...candidates)).toISOString();
}
