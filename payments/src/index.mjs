import { HttpError, hash, safeEqual, syncTokenFor, json, readBytes, parseJSON } from './common.mjs';
import { verifyWebhook } from './mono.mjs';
import { createPayment, applyBankEvent, getOrder, scheduledReconcile } from './payments.mjs';
import { processOutbox, syncProjection } from './outbox.mjs';
async function rateLimit(request, env, bucket, limit, duration) {
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  const window = Math.floor(Date.now()/duration);
  const key = hash(`${env.ORDER_TOKEN_SECRET}:${bucket}:${ip}:${window}`);
  const result = await env.DB.prepare(`INSERT INTO rate_limits(key,hits,expires_at) VALUES(?,1,?)
    ON CONFLICT(key) DO UPDATE SET hits=hits+1 RETURNING hits`).bind(key,(window+2)*duration).first();
  if (result.hits > limit) throw new HttpError(429,'rate_limited');
}
function configured(env) {
  if (!env.DB || !env.ORDER_TOKEN_SECRET || env.ORDER_TOKEN_SECRET.length < 32 || !env.MONOBANK_API_TOKEN || env.PAYMENTS_ENABLED !== 'true') throw new HttpError(503,'payments_not_configured');
  for (const key of ['FRONTEND_URL','PUBLIC_API_URL']) {
    try { if (new URL(env[key]).protocol !== 'https:') throw new Error(); } catch { throw new HttpError(503,'payments_not_configured'); }
  }
}
function syncSoon(env,ctx) {
  if(env.SHEETS_SYNC_URL)ctx.waitUntil(processOutbox(env).catch(()=>console.warn('Payment sync deferred')));
}
export default {
  async fetch(request,env,ctx) {
    const path = new URL(request.url).pathname;
    const origin = request.headers.get('Origin');
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(x=>x.trim()).filter(Boolean);
    const cors = origin && allowed.includes(origin) ? {'Access-Control-Allow-Origin':origin,'Vary':'Origin'} : {};
    try {
      if (path === '/' && env.ASSETS && request.method === 'GET') return new Response(null,{status:302,headers:{Location:'/index.html','Cache-Control':'no-store'}});
      if (path === '/api/health' && request.method === 'GET') return json({ok:true,enabled:env.PAYMENTS_ENABLED==='true'},200,cors);
      if (request.method === 'OPTIONS') {
        if (!origin || !allowed.includes(origin)) throw new HttpError(403,'origin_not_allowed');
        return new Response(null,{status:204,headers:{...cors,'Access-Control-Allow-Methods':'GET,POST,OPTIONS',
          'Access-Control-Allow-Headers':'Content-Type,Authorization,Idempotency-Key','Access-Control-Max-Age':'600'}});
      }
      if (path === '/api/payments/webhook' && request.method === 'POST') {
        configured(env);
        const bytes = await readBytes(request,16384);
        await verifyWebhook(env,bytes,request.headers.get('x-sign'));
        const result = await applyBankEvent(env,parseJSON(bytes),hash(bytes));
        syncSoon(env,ctx);
        return json(result);
      }
      if (origin && !allowed.includes(origin)) throw new HttpError(403,'origin_not_allowed');
      const syncMatch = path.match(/^\/api\/payments\/sync\/([a-f0-9-]{36})$/);
      if (syncMatch && request.method === 'GET') {
        configured(env);
        if(origin)throw new HttpError(403,'server_only');
        await rateLimit(request,env,'sync',120,60000);
        const token=request.headers.get('Authorization')?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
        if(!token || !safeEqual(token,syncTokenFor(env,syncMatch[1])))throw new HttpError(404,'order_not_found');
        const order=await getOrder(env,syncMatch[1]);if(!order)throw new HttpError(404,'order_not_found');
        return json({ok:true,...syncProjection(order)});
      }
      if (path === '/api/products' && request.method === 'GET') {
        await rateLimit(request,env,'products',60,60000);
        const result = await env.DB.prepare('SELECT id,name,amount,currency,kind,access_months FROM products WHERE enabled=1 ORDER BY id').all();
        return json({products:result.results},200,cors);
      }
      if (path === '/api/payments/create' && request.method === 'POST') {
        configured(env);
        if (!origin || !allowed.includes(origin)) throw new HttpError(403,'origin_not_allowed');
        await rateLimit(request,env,'create',8,600000);
        if (!(request.headers.get('content-type') || '').startsWith('application/json')) throw new HttpError(415,'json_required');
        const input = parseJSON(await readBytes(request,8192));
        if (!input || typeof input!=='object' || Array.isArray(input)) throw new HttpError(400,'invalid_order');
        const created = await createPayment(env,input,request.headers.get('Idempotency-Key'));
        syncSoon(env,ctx);
        return json(created,created.pageUrl ? 200 : 202,cors);
      }
      const match = path.match(/^\/api\/payments\/status\/([a-f0-9-]{36})$/);
      if (match && request.method === 'GET') {
        configured(env);
        await rateLimit(request,env,'status',120,60000);
        const token = request.headers.get('Authorization')?.match(/^Bearer ([A-Za-z0-9_-]{40,100})$/)?.[1];
        const order = await getOrder(env,match[1]);
        if (!token || !order || !safeEqual(hash(token),order.access_token_hash)) throw new HttpError(404,'order_not_found');
        syncSoon(env,ctx);
        // No personal data or bearer token in the response, URL query or logs.
        return json({orderId:order.id,status:order.status,amount:order.expected_amount,currency:order.currency,
          productName:order.product_name,paidAt:order.paid_at,accessUntil:order.access_until,
          fulfillmentStatus:order.fulfillment_status,refund:order.status==='reversed'||(order.status==='success'&&order.final_amount!==null&&order.final_amount<order.expected_amount)},200,cors);
      }
      throw new HttpError(404,'not_found');
    } catch (error) {
      if (!(error instanceof HttpError)) console.error('Payment API temporary internal failure');
      return json({ok:false,error:error instanceof HttpError ? error.code : 'temporary_error'},error instanceof HttpError ? error.status : 503,cors);
    }
  },
  async scheduled(controller,env,ctx) {
    await scheduledReconcile(env);
    await processOutbox(env);
  }
};
