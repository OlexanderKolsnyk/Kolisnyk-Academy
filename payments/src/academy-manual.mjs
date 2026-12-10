import { HttpError,hash } from './common.mjs';
import { DAY,one,stmt,subscription,claimToken } from './academy-store.mjs';
import { apps } from './academy-nmt.mjs';
const SOURCE='1KYgRHGSY1Kt1QIXqt87_RyDLj2_BONipPfyq4hnT-ww';
export async function applyManualAccess(env,record) {
  const reference=String(record.reference||''),uid=Number(record.telegram_id),paid=Number(record.paid_ms),end=Number(record.end_ms),amount=Number(record.amount);
  if(record.source!==SOURCE||!/^[-\w]{1,80}$/.test(reference)||!Number.isSafeInteger(uid)||uid<=0||
    ![paid,end,amount].every(Number.isSafeInteger)||paid<Date.UTC(2020,0,1)||paid>Date.now()+300000||end<=paid||end-paid>366*DAY||amount<=0||amount>100000000)throw new HttpError(400,'manual_invalid_fields');
  const fingerprint=hash(JSON.stringify({uid,paid,end,amount}));
  const previous=await one(env,'SELECT * FROM ka_manual_access WHERE reference=?',reference);
  if(previous) {
    if(previous.fingerprint!==fingerprint)throw new HttpError(409,'manual_already_applied_different_fields');
    return {reference,telegram_id:uid,status:'done',end_ms:(await subscription(env,uid))?.end_ms};
  }
  if(!await one(env,'SELECT telegram_id FROM ka_users WHERE telegram_id=?',uid))throw new HttpError(409,'manual_user_not_started');
  const order=await one(env,'SELECT o.product_id,p.invoice_id FROM orders o LEFT JOIN payments p ON p.order_id=o.id WHERE o.id=?',reference);
  if(order&&order.product_id!=='bloom-club')throw new HttpError(400,'manual_wrong_product');
  const link=await one(env,'SELECT telegram_id FROM ka_order_links WHERE order_id=?',reference);
  if(link?.telegram_id&&link.telegram_id!==uid)throw new HttpError(409,'manual_order_bound_to_other_user');
  const bankCredit=order?.invoice_id?await one(env,"SELECT id,telegram_id FROM ka_credits WHERE provider='mono' AND refunded=0 AND transaction_id=?",order.invoice_id):null;
  if(bankCredit&&bankCredit.telegram_id!==uid)throw new HttpError(409,'manual_order_bound_to_other_user');
  if(!bankCredit&&await one(env,"SELECT id FROM ka_credits WHERE telegram_id=? AND provider='admin' AND kind IN('adjust','free') AND refunded=0 LIMIT 1",uid))throw new HttpError(409,'manual_existing_admin_access_review');
  const credit=bankCredit?.id||`sheet:${reference}`,now=Date.now();
  const batch=[stmt(env,'INSERT INTO ka_manual_access VALUES(?,?,?,?,?,?,?,?)',reference,uid,paid,end,amount,fingerprint,credit,now)];
  if(order)batch.push(
    stmt(env,'INSERT OR IGNORE INTO ka_order_links(order_id,claim_hash) VALUES(?,?)',reference,hash(claimToken(env,reference))),
    stmt(env,'UPDATE ka_order_links SET telegram_id=? WHERE order_id=? AND (telegram_id IS NULL OR telegram_id=?)',uid,reference,uid));
  if(!bankCredit)batch.push(stmt(env,`INSERT INTO ka_credits(id,telegram_id,provider,transaction_id,paid_ms,duration_ms,kind,amount,currency)
    VALUES(?,?,'admin',?,?,?,'payment',?,'UAH')`,credit,uid,`sheet:${reference}`,paid,end-paid,amount),
    stmt(env,"UPDATE ka_jobs SET status='done' WHERE id=? AND status='pending'",`payment:${credit}`));
  batch.push(stmt(env,'INSERT INTO ka_audit VALUES(?,NULL,?,?,?,?)',`manual:${reference}`,uid,'sheet_payment_confirmed',JSON.stringify({reference,source:SOURCE,paid_ms:paid,end_ms:end,bank_credit_reused:!!bankCredit}),now),
    stmt(env,"INSERT OR IGNORE INTO ka_jobs(id,telegram_id,kind,payload,due_ms,created_ms) VALUES(?,?,'manual_access',?,?,?)",`manual-invite:${reference}`,uid,JSON.stringify({reference}),now,now));
  await env.DB.batch(batch);
  return {reference,telegram_id:uid,status:bankCredit?'already_bank':'done',end_ms:(await subscription(env,uid))?.end_ms};
}
export async function syncManualAccess(env) {
  // Google round trips run outside the coordinator's 30-second input gate.
  const data=await apps(env,'get_manual_access');
  if(!Array.isArray(data.records)||data.records.length>100)throw new HttpError(503,'manual_source_invalid');
  const reports=[];
  for(let i=0;i<data.records.length;i+=5) {
    const response=await env.ACADEMY_COORDINATOR.getByName('academy').fetch(new Request('https://internal/internal/academy/manual-access',{
      method:'POST',body:JSON.stringify({records:data.records.slice(i,i+5)})}));
    if(!response.ok)throw new HttpError(503,'manual_sync_deferred');
    reports.push(...(await response.json()).reports);
  }
  if(reports.length)await apps(env,'report_manual_access',{reports});
}
