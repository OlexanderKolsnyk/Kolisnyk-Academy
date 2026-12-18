import { seal } from './security.mjs';
import { randomUUID } from 'node:crypto';
import { HttpError, hash, tokenFor, nowISO, validateCustomer, addKyivMonths } from './common.mjs';
import { monoRequest, invoiceRequest } from './mono.mjs';
import { bankStatements, PERIOD } from './academy-store.mjs';
export const BANK_STATUSES = new Set(['created','processing','hold','success','failure','reversed','expired']);
export async function getOrder(env, id) {
  return env.DB.prepare(`SELECT o.*,p.invoice_id,p.page_url,p.status AS payment_status,p.final_amount,p.modified_ms,p.modified_date,
    p.last_checked_at,p.valid_until,p.next_check_at,p.check_attempts,pr.access_months,pr.kind
    FROM orders o JOIN payments p ON p.order_id=o.id JOIN products pr ON pr.id=o.product_id WHERE o.id=?`).bind(id).first();
}
export async function createPayment(env, input, idempotencyKey) {
  if (!/^[a-zA-Z0-9_-]{16,100}$/.test(idempotencyKey || '')) throw new HttpError(400, 'idempotency_key_required');
  if (typeof input.product_id !== 'string' || Object.keys(input).some(key => !['product_id','customer','amount','price','currency'].includes(key))) throw new HttpError(400,'invalid_field');
  const product = await env.DB.prepare('SELECT * FROM products WHERE id=? AND enabled=1').bind(input.product_id || '').first();
  if (!product) throw new HttpError(404, 'product_unavailable');
  if ('amount' in input || 'currency' in input || 'price' in input) throw new HttpError(400, 'client_price_not_allowed');
  const customer = validateCustomer(input.customer, product);
  const requestHash = hash(JSON.stringify({ product: product.id, customer }));
  const id = randomUUID(), token = tokenFor(env, id), now = nowISO();
  const values = [customer.name,customer.email,customer.phone,customer.telegram,customer.delivery ? JSON.stringify(customer.delivery) : null];
  const stored = env.FIELD_ENCRYPTION === 'true' ? [await seal(env,id,values),null,null,null,null] : values;
  // Insert both records in one transaction before contacting the bank. Only the winning insert calls invoice/create.
  const inserted = await env.DB.batch([
    env.DB.prepare(`INSERT INTO orders(id,idempotency_key,request_hash,access_token_hash,product_id,product_name,
      customer_name,customer_email,customer_phone,customer_telegram,delivery_json,expected_amount,currency,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(idempotency_key) DO NOTHING`).bind(id,idempotencyKey,requestHash,hash(token),product.id,product.name,
        ...stored,product.amount,product.currency,now,now),
    env.DB.prepare(`INSERT INTO payments(id,order_id,reference,amount,currency,created_at,updated_at,valid_until,next_check_at)
      SELECT ?,id,id,expected_amount,currency,?,?,?,? FROM orders WHERE id=?`).bind(randomUUID(),now,now,new Date(Date.now()+3600000).toISOString(),now,id),
    env.DB.prepare(`INSERT OR IGNORE INTO fulfillment_jobs(id,order_id,kind,dedupe_key,next_attempt_at,created_at,updated_at)
      SELECT ?,id,'sheets_sync',?,?,?,? FROM orders WHERE id=?`).bind(randomUUID(),`created:${id}`,now,now,now,id)
  ]);
  let order;
  if (!inserted[0].meta.changes) {
    const existing = await env.DB.prepare('SELECT id,request_hash FROM orders WHERE idempotency_key=?').bind(idempotencyKey).first();
    if (existing.request_hash !== requestHash) throw new HttpError(409, 'idempotency_conflict');
    order = await getOrder(env, existing.id);
    return publicCreation(env, order);
  }
  order = await getOrder(env, id);
  let invoice;
  try {
    invoice = await monoRequest(env, '/api/merchant/invoice/create', invoiceRequest(env, order, product, token));
    const url = new URL(invoice.pageUrl);
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(invoice.invoiceId) || url.protocol !== 'https:' || !['pay.mbnk.biz','pay.monobank.ua'].includes(url.hostname)) throw new HttpError(503, 'bank_invalid_response');
  } catch (error) {
    // An ambiguous timeout may have created a bank invoice: never automatically issue another one for this key.
    const state = error.status === 422 ? 'create_failed' : 'invoice_unknown';
    await env.DB.batch([
      env.DB.prepare("UPDATE orders SET status=?,updated_at=? WHERE id=? AND status='initializing'").bind(state,nowISO(),id),
      env.DB.prepare("UPDATE payments SET status=?,updated_at=? WHERE order_id=? AND invoice_id IS NULL").bind(state,nowISO(),id)
    ]);
    return publicCreation(env, await getOrder(env,id));
  }
  await env.DB.batch([
    env.DB.prepare(`UPDATE payments SET invoice_id=COALESCE(invoice_id,?),page_url=?,
      status=CASE WHEN status='initializing' THEN 'created' ELSE status END,updated_at=?
      WHERE order_id=? AND (invoice_id IS NULL OR invoice_id=?)`).bind(invoice.invoiceId,invoice.pageUrl,nowISO(),id,invoice.invoiceId),
    env.DB.prepare("UPDATE orders SET status='created',updated_at=? WHERE id=? AND status='initializing'").bind(nowISO(),id),
    jobStatement(env,id,'sheets_sync',`created:${id}`)
  ]);
  return publicCreation(env, await getOrder(env,id));
}
function publicCreation(env, order) {
  return { orderId: order.id, accessToken: tokenFor(env,order.id), pageUrl: order.page_url,
    status: order.status, product: { id: order.product_id, name: order.product_name, amount: order.expected_amount, currency: order.currency } };
}
function jobStatement(env, orderId, kind, key) {
  const now = nowISO();
  return env.DB.prepare(`INSERT OR IGNORE INTO fulfillment_jobs(id,order_id,kind,dedupe_key,next_attempt_at,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?)`).bind(randomUUID(),orderId,kind,key,now,now,now);
}
export async function applyBankEvent(env, event, eventHash, source = 'webhook') {
  if (!event || !BANK_STATUSES.has(event.status) || typeof event.invoiceId !== 'string' || event.invoiceId.length > 100) throw new HttpError(422, 'invalid_bank_event');
  const ms = Date.parse(event.modifiedDate);
  if (!Number.isFinite(ms) || ms > Date.now()+300000 || ms < Date.UTC(2020,0,1)) throw new HttpError(422, 'invalid_bank_date');
  let payment = await env.DB.prepare('SELECT order_id,invoice_id FROM payments WHERE invoice_id=?').bind(event.invoiceId).first();
  // A verified webhook can arrive before invoice/create responds. Only bind to our existing, still-unbound reference.
  if (!payment && typeof event.reference === 'string') payment = await env.DB.prepare(`SELECT order_id,invoice_id FROM payments
    WHERE reference=? AND invoice_id IS NULL AND status IN ('initializing','invoice_unknown')`).bind(event.reference).first();
  if (!payment) throw new HttpError(404, 'unknown_invoice');
  const order = await getOrder(env,payment.order_id);
  if (event.reference !== order.id || event.amount !== order.expected_amount || event.ccy !== order.currency ||
      (event.finalAmount !== undefined && (!Number.isSafeInteger(event.finalAmount) || event.finalAmount < 0 || event.finalAmount > event.amount))) throw new HttpError(422, 'payment_mismatch');
  const finalAmount = event.finalAmount ?? event.amount;
  const canTransition = !(order.payment_status === 'reversed' && event.status !== 'reversed') &&
    !(order.payment_status === 'success' && !['success','reversed'].includes(event.status));
  const conflict = ms === order.modified_ms && (event.status!==order.payment_status || finalAmount!==order.final_amount);
  const outcome = ms < order.modified_ms ? 'stale' : ms === order.modified_ms && !(source==='poll' && conflict && canTransition) ? 'duplicate_or_conflict' : !canTransition ? 'invalid_transition' : 'applied';
  const now = nowISO(), modified = new Date(ms).toISOString();
  const statements = [env.DB.prepare(`INSERT OR IGNORE INTO payment_events(id,invoice_id,status,event_hash,modified_date,received_at,processed_at,processing_result)
    VALUES(?,?,?,?,?,?,?,?)`).bind(randomUUID(),event.invoiceId,event.status,eventHash,modified,now,now,`${source}:${outcome}`)];
  if(conflict && source==='webhook')statements.push(env.DB.prepare('UPDATE payments SET next_check_at=? WHERE order_id=?').bind(now,order.id));
  if (outcome === 'applied') {
    const fullSuccess = event.status === 'success' && finalAmount === order.expected_amount;
    const paidAt = fullSuccess ? (order.paid_at || modified) : order.paid_at;
    const until = fullSuccess && order.access_months ? (env.ACADEMY_ENABLED==='true' && order.product_id==='bloom-club' ? new Date(Date.parse(paidAt)+PERIOD).toISOString() : addKyivMonths(paidAt,order.access_months)) : order.access_until;
    const fulfillment = event.status === 'reversed' ? 'revoke_pending' : event.status === 'success' && !fullSuccess ? 'refund_review' : fullSuccess ? (order.fulfillment_status === 'fulfilled' ? 'fulfilled' : 'pending_manual') : 'unpaid';
    // Every subsequent write is conditional on this exact payment version, protecting against concurrent newer events.
    statements.push(env.DB.prepare(`UPDATE payments SET invoice_id=COALESCE(invoice_id,?),status=?,final_amount=?,
      failure_reason=?,modified_date=?,modified_ms=?,last_event_hash=?,updated_at=?,last_checked_at=?,next_check_at=?
      WHERE order_id=? AND (invoice_id IS NULL OR invoice_id=?) AND (modified_ms<? OR (?='poll' AND modified_ms=?))
      AND NOT(status='reversed' AND ?<>'reversed') AND NOT(status='success' AND ? NOT IN ('success','reversed'))`)
      .bind(event.invoiceId,event.status,finalAmount,String(event.failureReason || '').slice(0,200),modified,ms,eventHash,now,now,
        new Date(Date.now()+(event.status==='success'?86400000:300000)).toISOString(),order.id,event.invoiceId,ms,source,ms,event.status,event.status));
    statements.push(env.DB.prepare(`UPDATE orders SET status=?,paid_at=COALESCE(paid_at,?),access_until=COALESCE(access_until,?),fulfillment_status=?,updated_at=?
      WHERE id=? AND EXISTS(SELECT 1 FROM payments WHERE order_id=orders.id AND last_event_hash=?)`)
      .bind(event.status,paidAt,until,fulfillment,now,order.id,eventHash));
    if (fullSuccess) statements.push(env.DB.prepare(`INSERT OR IGNORE INTO fulfillment_jobs(id,order_id,kind,dedupe_key,next_attempt_at,created_at,updated_at)
      SELECT ?,id,'grant_access',?,?,?,? FROM orders WHERE id=? AND status='success' AND fulfillment_status IN ('pending_manual','fulfilled')
      AND EXISTS(SELECT 1 FROM payments WHERE order_id=orders.id AND last_event_hash=?)`)
      .bind(randomUUID(),`grant:${order.id}`,now,now,now,order.id,eventHash));
    if (event.status === 'reversed' || (event.status === 'success' && !fullSuccess)) statements.push(env.DB.prepare(`INSERT OR IGNORE INTO fulfillment_jobs(id,order_id,kind,dedupe_key,next_attempt_at,created_at,updated_at)
      SELECT ?,id,'revoke_or_review',?,?,?,? FROM orders WHERE id=? AND EXISTS(SELECT 1 FROM payments WHERE order_id=orders.id AND last_event_hash=?)`)
      .bind(randomUUID(),`refund:${order.id}:${modified}`,now,now,now,order.id,eventHash));
    statements.push(env.DB.prepare(`INSERT OR IGNORE INTO fulfillment_jobs(id,order_id,kind,dedupe_key,next_attempt_at,created_at,updated_at)
      SELECT ?,id,'sheets_sync',?,?,?,? FROM orders WHERE id=? AND EXISTS(SELECT 1 FROM payments WHERE order_id=orders.id AND last_event_hash=?)`)
      .bind(randomUUID(),`sheets:${order.id}:${modified}`,now,now,now,order.id,eventHash));
  }
  statements.push(...bankStatements(env,order.id));
  await env.DB.batch(statements);
  return { ok:true, result:outcome };
}
export async function reconcileOne(env, order) {
  const now = nowISO();
  const lease = await env.DB.prepare(`UPDATE payments SET last_checked_at=?,next_check_at=?,check_attempts=check_attempts+1
    WHERE order_id=? AND next_check_at<=? RETURNING invoice_id`).bind(now,new Date(Date.now()+300000).toISOString(),order.id,now).first();
  if (!lease?.invoice_id) return;
  try {
    const event = await monoRequest(env, '/api/merchant/invoice/status?invoiceId='+encodeURIComponent(lease.invoice_id));
    if(env.APPLY_BANK_EVENT)await env.APPLY_BANK_EVENT(event,hash(JSON.stringify(event)));
    else await applyBankEvent(env,event,hash(JSON.stringify(event)),'poll');
    if (event.status === 'success') await env.DB.prepare('UPDATE payments SET next_check_at=? WHERE order_id=?')
      .bind(new Date(Date.now()+86400000).toISOString(),order.id).run();
  } catch {
    await env.DB.prepare('UPDATE payments SET next_check_at=? WHERE order_id=?').bind(new Date(Date.now()+900000).toISOString(),order.id).run();
    console.warn('Bank reconciliation deferred');
  }
}
export async function scheduledReconcile(env) {
  if (env.PAYMENTS_ENABLED !== 'true' || !env.MONOBANK_API_TOKEN) return;
  const pending = await env.DB.prepare(`SELECT o.id FROM orders o JOIN payments p ON p.order_id=o.id WHERE p.invoice_id IS NOT NULL
    AND p.status IN ('created','processing','hold') AND p.next_check_at<=? AND p.valid_until>? ORDER BY p.next_check_at LIMIT 8`)
    .bind(nowISO(),new Date(Date.now()-259200000).toISOString()).all();
  const refunds = await env.DB.prepare(`SELECT o.id FROM orders o JOIN payments p ON p.order_id=o.id WHERE p.status='success'
    AND p.next_check_at<=? AND o.paid_at>? ORDER BY p.next_check_at LIMIT 4`).bind(nowISO(),new Date(Date.now()-180*86400000).toISOString()).all();
  for (const order of [...pending.results,...refunds.results]) await reconcileOne(env,order);
  // Unresolved old invoices stay unpaid and explicitly require review; never manufacture a bank-confirmed status.
  await env.DB.prepare(`UPDATE orders SET fulfillment_status='review_required' WHERE status IN ('initializing','invoice_unknown','created','processing','hold')
    AND created_at<? AND fulfillment_status='unpaid'`).bind(new Date(Date.now()-4*86400000).toISOString()).run();
  await env.DB.prepare('DELETE FROM rate_limits WHERE expires_at<?').bind(Date.now()).run();
}
