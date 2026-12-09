import { createHmac } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { getOrder } from './payments.mjs';
import { nowISO } from './common.mjs';
export async function processOutbox(env) {
  // Grant/revoke adapters deliberately remain manual until a real Telegram integration is configured.
  await env.DB.prepare("UPDATE fulfillment_jobs SET status='manual_required',updated_at=? WHERE status='pending' AND kind IN ('grant_access','revoke_or_review')").bind(nowISO()).run();
  if (!env.SHEETS_SYNC_SECRET || !env.SHEETS_SYNC_URL) return;
  const jobs = await env.DB.prepare(`SELECT id,order_id FROM fulfillment_jobs WHERE kind='sheets_sync' AND status IN ('pending','retry','sending')
    AND next_attempt_at<=? AND (lease_until IS NULL OR lease_until<?) ORDER BY created_at LIMIT 5`).bind(nowISO(),nowISO()).all();
  for (const job of jobs.results) {
    const claim = await env.DB.prepare(`UPDATE fulfillment_jobs SET status='sending',lease_until=?,attempts=attempts+1
      WHERE id=? AND (lease_until IS NULL OR lease_until<?) RETURNING attempts`)
      .bind(new Date(Date.now()+120000).toISOString(),job.id,nowISO()).first();
    if (!claim) continue;
    try {
      const order = await getOrder(env,job.order_id);
      const payload = Buffer.from(JSON.stringify({orderId:order.id,invoiceId:order.invoice_id,productId:order.product_id,
        name:order.customer_name,telegram:order.customer_telegram,email:order.customer_email,phone:order.customer_phone,
        delivery:order.delivery_json?JSON.parse(order.delivery_json):null,
        amount:order.expected_amount,currency:order.currency,status:order.status,paidAt:order.paid_at,
        accessUntil:order.access_until,createdAt:order.created_at,updatedAt:order.updated_at,
        modifiedMs:order.modified_ms,refund:order.status==='reversed'||(order.status==='success'&&order.final_amount!==null&&order.final_amount<order.expected_amount)})).toString('base64');
      const sentAt = Date.now();
      const signature = createHmac('sha256',env.SHEETS_SYNC_SECRET).update(`${sentAt}.${payload}`).digest('base64');
      const response = await (env.SYNC_FETCH || fetch)(env.SHEETS_SYNC_URL,{method:'POST',headers:{'Content-Type':'text/plain;charset=utf-8'},
        body:JSON.stringify({type:'payment_sync',sentAt,payload,signature}),signal:AbortSignal.timeout(20000)});
      const result = await response.json();
      if (!response.ok || result.ok!==true || result.orderId!==order.id) throw new Error('not_confirmed');
      await env.DB.prepare("UPDATE fulfillment_jobs SET status='done',lease_until=NULL,last_error=NULL,updated_at=? WHERE id=?").bind(nowISO(),job.id).run();
    } catch {
      const delay = Math.min(86400000,60000*2**Math.min(claim.attempts,10));
      await env.DB.prepare("UPDATE fulfillment_jobs SET status='retry',lease_until=NULL,last_error='sync_not_confirmed',next_attempt_at=?,updated_at=? WHERE id=?")
        .bind(new Date(Date.now()+delay).toISOString(),nowISO(),job.id).run();
    }
  }
}
