import { checkProof, forms, protectOlderOrders, reveal } from './security.mjs';
import { HttpError, hash, safeEqual, syncTokenFor, json, readBytes, parseJSON } from './common.mjs';
import { verifyWebhook } from './mono.mjs';
import { createPayment, applyBankEvent, getOrder, scheduledReconcile } from './payments.mjs';
import { processOutbox, syncProjection } from './outbox.mjs';
import { academyWebhook, academyTick } from './academy.mjs';
import { applyManualAccess,syncManualAccess } from './academy-manual.mjs';
import { claimLink, one, subscription } from './academy-store.mjs';
// The same gate serializes bank events, user actions and access expiry across I/O.
// No second Telegram bot and no separate user/subscription database are created.
export class AcademyCoordinator {
  constructor(ctx,env) { this.ctx=ctx; this.env=env; }
  async fetch(request) {
    return this.ctx.blockConcurrencyWhile(async()=>{
      const env={...this.env,ACADEMY_COORDINATED:true};
      if(new URL(request.url).pathname==='/internal/academy/bank-event') {
        const {event,eventHash}=await request.json();
        return json(await applyBankEvent(env,event,eventHash,'poll'));
      }
      if(new URL(request.url).pathname==='/internal/academy/manual-access') {
        const data=await request.json(),reports=[];
        if(!Array.isArray(data.records)||data.records.length>5)return json({ok:false},400);
        for(const record of data.records) {
          try { reports.push(await applyManualAccess(env,record)); }
          catch(error) { if(!(error instanceof HttpError)||error.status>=500)throw error;reports.push({reference:record.reference,telegram_id:record.telegram_id,status:error.code}); }
        }
        return json({ok:true,reports});
      }
      if(new URL(request.url).pathname==='/internal/academy/tick') {
        await academyTick(env);
        return json({ok:true});
      }
      return paymentWorker.fetch(request,env,{waitUntil:promise=>this.ctx.waitUntil(promise)});
    });
  }
}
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
const paymentWorker = {
  async fetch(request,env,ctx) {
    const path = new URL(request.url).pathname;
    if(path.startsWith('/internal/'))return json({ok:false,error:'not_found'},404);
    if (new URL(request.url).protocol !== 'https:' && !['localhost','127.0.0.1'].includes(new URL(request.url).hostname)) return json({ok:false},403);
    if(!path.startsWith('/api/forms/') && env.ACADEMY_ENABLED==='true' && !env.ACADEMY_COORDINATED) {
      // Reject unauthenticated Telegram traffic before it can occupy the shared gate.
      if(path==='/telegram' && (!env.TELEGRAM_WEBHOOK_SECRET || !safeEqual(request.headers.get('X-Telegram-Bot-Api-Secret-Token')||'',env.TELEGRAM_WEBHOOK_SECRET)))return json({ok:false,error:'invalid_telegram_secret'},401);
      if(path==='/api/health' && request.method==='GET')return json({ok:true,enabled:env.PAYMENTS_ENABLED==='true',academyEnabled:true});
      if(!env.ACADEMY_COORDINATOR) return json({ok:false,error:'academy_coordinator_not_configured'},503);
      return env.ACADEMY_COORDINATOR.getByName('academy').fetch(request);
    }
    const origin = request.headers.get('Origin');
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(x=>x.trim()).filter(Boolean);
    const cors = origin && allowed.includes(origin) ? {'Access-Control-Allow-Origin':origin,'Vary':'Origin'} : {};
    try {
      if(env.ACADEMY_ENABLED==='true' && path==='/telegram' && request.method==='POST')return await academyWebhook(request,env);
      if (path === '/' && env.ASSETS && request.method === 'GET') return new Response(null,{status:302,headers:{Location:'/index.html','Cache-Control':'no-store'}});
      if (path === '/api/health' && request.method === 'GET') return json({ok:true,enabled:env.PAYMENTS_ENABLED==='true'},200,cors);
      if (request.method === 'OPTIONS') {
        if (!origin || !allowed.includes(origin)) throw new HttpError(403,'origin_not_allowed');
        return new Response(null,{status:204,headers:{...cors,'Access-Control-Allow-Methods':'GET,POST,OPTIONS',
          'Access-Control-Allow-Headers':'Content-Type,Authorization,Idempotency-Key','Access-Control-Max-Age':'600'}});
      }
      if (path.startsWith('/api/forms/')) return await forms(request,env,path,cors);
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
        return json({ok:true,...syncProjection(await reveal(env,order))});
      }
      if (path === '/api/products' && request.method === 'GET') {
        await rateLimit(request,env,'products',60,60000);
        const result = await env.DB.prepare('SELECT id,name,amount,currency,kind,access_months FROM products WHERE enabled=1 ORDER BY id').all();
        return json({products:result.results.map(p=>env.ACADEMY_ENABLED==='true'&&p.id==='bloom-club'?{...p,durationDays:30}:p)},200,cors);
      }
      if (path === '/api/payments/create' && request.method === 'POST') {
        configured(env);
        if (!origin || !allowed.includes(origin)) throw new HttpError(403,'origin_not_allowed');
        await rateLimit(request,env,'create',8,600000);
        if (!(request.headers.get('content-type') || '').startsWith('application/json')) throw new HttpError(415,'json_required');
        const input = parseJSON(await readBytes(request,8192));
        if (!input || typeof input!=='object' || Array.isArray(input)) throw new HttpError(400,'invalid_order');
        if (env.BROWSER_CHECK === 'true') await checkProof(env,request,input.proof);
        delete input.proof;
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
        const bloomClaimUrl=await claimLink(env,order);
        let subscriptionUntil=null;
        if(env.ACADEMY_ENABLED==='true' && order.product_id==='bloom-club') {
          const link=await one(env,'SELECT telegram_id FROM ka_order_links WHERE order_id=?',order.id);
          if(link?.telegram_id) { const sub=await subscription(env,link.telegram_id);subscriptionUntil=sub?.lifetime?'lifetime':sub?.end_ms?new Date(sub.end_ms).toISOString():null; }
        }
        return json({orderId:order.id,status:order.status,amount:order.expected_amount,currency:order.currency,
          productName:order.product_name,paidAt:order.paid_at,accessUntil:order.access_until,
          ...(env.ACADEMY_ENABLED==='true'?{bloomClaimUrl,subscriptionUntil}:{}),
          fulfillmentStatus:order.fulfillment_status,refund:order.status==='reversed'||(order.status==='success'&&order.final_amount!==null&&order.final_amount<order.expected_amount)},200,cors);
      }
      throw new HttpError(404,'not_found');
    } catch (error) {
      if (!(error instanceof HttpError)) console.error('Payment API temporary internal failure');
      return json({ok:false,error:error instanceof HttpError ? error.code : 'temporary_error'},error instanceof HttpError ? error.status : 503,cors);
    }
  },
  async scheduled(controller,env,ctx) {
    if (env.FIELD_ENCRYPTION === 'true') ctx.waitUntil(protectOlderOrders(env));
    if(env.ACADEMY_ENABLED==='true') {
      if(!env.ACADEMY_COORDINATOR)throw new Error('academy_coordinator_not_configured');
      const coordinator=env.ACADEMY_COORDINATOR.getByName('academy');
      // Bank polling can take more than the DO input gate's 30-second limit. Fetch
      // outside the gate, then serialize only each verified result's transaction.
      await scheduledReconcile({...env,APPLY_BANK_EVENT:async(event,eventHash)=>{
        const response=await coordinator.fetch(new Request('https://internal/internal/academy/bank-event',{method:'POST',body:JSON.stringify({event,eventHash})}));
        if(!response.ok)throw new Error('bank_reconciliation_deferred');
      }});
      await coordinator.fetch(new Request('https://internal/internal/academy/tick',{method:'POST'}));
      await processOutbox(env);
      if(env.MANUAL_SHEETS_ENABLED==='true') { try { await syncManualAccess(env); } catch { console.warn('Manual access sync deferred'); } }
      return;
    }
    await scheduledReconcile(env);
    await processOutbox(env);
  },
  async queue(batch,env,ctx) {
    if(env.ACADEMY_ENABLED!=='true') { batch.ackAll();return; }
    for(const message of batch.messages) {
      try {
        await env.ACADEMY_COORDINATOR.getByName('academy').fetch(new Request('https://internal/internal/academy/tick',{method:'POST'}));
        message.ack();
      } catch { message.retry({delaySeconds:30}); }
    }
  }
};
export default paymentWorker;
