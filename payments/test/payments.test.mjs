import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, randomUUID } from 'node:crypto';
import worker from '../src/index.mjs';
import { hash, addKyivMonths, syncTokenFor } from '../src/common.mjs';
import { applyBankEvent, scheduledReconcile } from '../src/payments.mjs';
import { processOutbox } from '../src/outbox.mjs';
import { LocalD1 } from './d1.mjs';
const ORIGIN='https://olexanderkolsnyk.github.io';
function fixture(t){
  const DB=new LocalD1();t.after(()=>DB.close());
  let keys=generateKeyPairSync('ec',{namedCurve:'prime256v1'}), keyCalls=0,createCalls=0,statusCalls=0,bankFail=false,createHook=null;
  const invoices=new Map();
  const env={DB,ORDER_TOKEN_SECRET:'test-only-random-order-secret-32-characters',MONOBANK_API_TOKEN:'mock-only-not-a-bank-token',PAYMENTS_ENABLED:'true',
    ALLOWED_ORIGINS:ORIGIN,FRONTEND_URL:ORIGIN+'/Kolisnyk-Academy/',PUBLIC_API_URL:'https://payment.test',
    MONO_FETCH:async(url,options)=>{
      assert.equal(options.headers['X-Token'],env.MONOBANK_API_TOKEN);
      if(bankFail)throw new Error('mock bank offline');
      if(url.endsWith('/pubkey')){keyCalls++;return Response.json({key:Buffer.from(keys.publicKey.export({type:'spki',format:'pem'})).toString('base64')});}
      if(url.endsWith('/invoice/create')){
        createCalls++;const body=JSON.parse(options.body);assert.equal(body.paymentType,'debit');assert.equal(body.saveCardData,undefined);
        const id='test_'+randomUUID();invoices.set(id,{invoiceId:id,status:'created',reference:body.merchantPaymInfo.reference,amount:body.amount,ccy:body.ccy,modifiedDate:new Date(Date.now()-5000).toISOString()});
        if(createHook)await createHook(invoices.get(id));
        return Response.json({invoiceId:id,pageUrl:'https://pay.mbnk.biz/'+id});
      }
      if(url.includes('/invoice/status?')){statusCalls++;return Response.json(invoices.get(new URL(url).searchParams.get('invoiceId')));}
      throw new Error('Unexpected bank call');
    }};
  const request=(path,options={})=>worker.fetch(new Request('https://payment.test'+path,{...options,headers:{Origin:ORIGIN,'CF-Connecting-IP':'192.0.2.1',...options.headers}}),env,{waitUntil(){}});
  const body={product_id:'bloom-club',customer:{name:'Тестова покупка',telegram:'@example_test'}};
  const create=async(payload=body,key=randomUUID())=>{const r=await request('/api/payments/create',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify(payload)});return {response:r,data:await r.json(),key};};
  const event=(id,overrides={})=>({...invoices.get(id),status:'success',finalAmount:19900,modifiedDate:new Date(Date.now()-2000).toISOString(),...overrides});
  const webhook=async(payload,{signature=true,mutate=false}={})=>{
    let raw=typeof payload==='string'?payload:JSON.stringify(payload);
    const sig=sign('sha256',Buffer.from(raw),{key:keys.privateKey,dsaEncoding:'der'}).toString('base64');
    if(mutate)raw+=' ';
    return request('/api/payments/webhook',{method:'POST',headers:{'Content-Type':'application/json',...(signature?{'x-sign':sig}:{})},body:raw});
  };
  const count=table=>Number(DB.sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get().n);
  return {env,DB,request,create,body,event,webhook,count,invoices,
    get calls(){return {keyCalls,createCalls,statusCalls};},
    rotate(){keys=generateKeyPairSync('ec',{namedCurve:'prime256v1'});},
    bankFail(value=true){bankFail=value;},onCreate(fn){createHook=fn;}};
}
test('invoice creation uses server product, correct UAH kopecks, reference and unique redirect',async t=>{
  const f=fixture(t),r=await f.create();assert.equal(r.response.status,200);assert.equal(r.data.product.amount,19900);assert.equal(r.data.product.currency,980);
  assert.ok(r.data.accessToken);assert.match(r.data.pageUrl,/^https:\/\/pay\.mbnk\.biz\//);assert.equal(f.count('orders'),1);
  const order=f.DB.sqlite.prepare('SELECT * FROM orders').get();assert.equal(order.status,'created');assert.equal(order.paid_at,null);assert.notEqual(order.access_token_hash,r.data.accessToken);
});
test('public catalog prices come from D1; removed course stays disabled',async t=>{
 const f=fixture(t);f.DB.sqlite.prepare("UPDATE products SET amount=21000 WHERE id='bloom-club'").run();
 const r=await f.request('/api/products');const p=(await r.json()).products;assert.equal(p.find(x=>x.id==='bloom-club').amount,21000);assert.equal(p.some(x=>x.id==='nmt-course'),false);
 assert.equal((await f.create()).data.product.amount,21000);
});
test('client amount and currency rejected; contacts and delivery validated',async t=>{
 const f=fixture(t);assert.equal((await f.create({...f.body,amount:1})).response.status,400);
 assert.equal((await f.create({...f.body,currency:840})).response.status,400);
 assert.equal((await f.create({product_id:'nmt-book',customer:f.body.customer})).response.status,400);
 assert.equal((await f.create({...f.body,customer:{name:'Тест',telegram:'incorrect name'}})).response.status,400);
 assert.equal(f.calls.createCalls,0);
});
test('physical book preserves delivery and uses authoritative 49000 amount',async t=>{
 const f=fixture(t);const r=await f.create({product_id:'nmt-book',customer:{name:'Тест',phone:'+380000000000',delivery:{city:'Київ',branch:'1'}}});
 assert.equal(r.data.product.amount,49000);assert.match(f.DB.sqlite.prepare('SELECT delivery_json FROM orders').get().delivery_json,/Київ/);
});
test('concurrent double click creates exactly one order and one bank invoice; retries return same authorization',async t=>{
 const f=fixture(t),key=randomUUID();const [a,b]=await Promise.all([f.create(f.body,key),f.create(f.body,key)]);
 const c=await f.create(f.body,key);assert.equal(f.count('orders'),1);assert.equal(f.calls.createCalls,1);assert.equal(a.data.orderId,b.data.orderId);assert.equal(c.data.accessToken,a.data.accessToken);
 assert.equal((await f.create({...f.body,customer:{name:'Someone else',telegram:'@different_test'}},key)).response.status,409);
});
test('signed success is atomic and grants one month in Kyiv; status requires token and reveals no PII',async t=>{
 const f=fixture(t),c=await f.create(),invoice=f.DB.sqlite.prepare('SELECT invoice_id FROM payments').get().invoice_id;
 const e=f.event(invoice);assert.equal((await f.webhook(e)).status,200);
 const order=f.DB.sqlite.prepare('SELECT * FROM orders').get();assert.equal(order.status,'success');assert.equal(order.paid_at,e.modifiedDate);assert.equal(order.access_until,addKyivMonths(e.modifiedDate,1));assert.equal(order.fulfillment_status,'pending_manual');
 assert.equal((await f.request('/api/payments/status/'+c.data.orderId)).status,404);
 const r=await f.request('/api/payments/status/'+c.data.orderId,{headers:{Authorization:'Bearer '+c.data.accessToken}});const body=await r.json();assert.equal(body.status,'success');assert.equal(body.customer_name,undefined);assert.equal(body.customer_telegram,undefined);assert.equal(body.accessToken,undefined);assert.equal(r.headers.get('cache-control'),'no-store');
});
test('concurrent conflicting events at the same version cannot diverge order and payment or enqueue a false grant',async t=>{
 const f=fixture(t);await f.create();const id=f.DB.sqlite.prepare('SELECT invoice_id FROM payments').get().invoice_id;
 const full=f.event(id),partial={...full,finalAmount:10000};
 await Promise.all([applyBankEvent(f.env,partial,hash(JSON.stringify(partial))),applyBankEvent(f.env,full,hash(JSON.stringify(full)))]);
 const payment=f.DB.sqlite.prepare('SELECT * FROM payments').get(),order=f.DB.sqlite.prepare('SELECT * FROM orders').get();
 assert.equal(payment.final_amount,10000);assert.equal(order.fulfillment_status,'refund_review');assert.equal(order.paid_at,null);
 assert.equal(f.DB.sqlite.prepare("SELECT count(*) AS n FROM fulfillment_jobs WHERE kind='grant_access'").get().n,0);
});
test('concurrent later events preserve the first committed paid date and calendar expiration',async t=>{
 const f=fixture(t);await f.create();const id=f.DB.sqlite.prepare('SELECT invoice_id FROM payments').get().invoice_id;
 const first=f.event(id),later={...first,modifiedDate:new Date(Date.parse(first.modifiedDate)+1000).toISOString()};
 await Promise.all([applyBankEvent(f.env,first,hash(JSON.stringify(first))),applyBankEvent(f.env,later,hash(JSON.stringify(later)))]);
 const order=f.DB.sqlite.prepare('SELECT * FROM orders').get();assert.equal(order.paid_at,first.modifiedDate);assert.equal(order.access_until,addKyivMonths(first.modifiedDate,1));
});
test('bank failure with finalAmount zero is unpaid, not a refund',async t=>{
 const f=fixture(t),created=await f.create();const id=f.DB.sqlite.prepare('SELECT invoice_id FROM payments').get().invoice_id;
 assert.equal((await f.webhook(f.event(id,{status:'failure',finalAmount:0}))).status,200);
 const response=await f.request('/api/payments/status/'+created.data.orderId,{headers:{Authorization:'Bearer '+created.data.accessToken}});
 const result=await response.json();assert.equal(result.status,'failure');assert.equal(result.refund,false);assert.equal(result.paidAt,null);
 assert.equal(f.DB.sqlite.prepare("SELECT count(*) AS n FROM fulfillment_jobs WHERE kind='grant_access'").get().n,0);
});
for(const status of ['created','processing','hold','failure','expired'])test(`${status} never confirms payment`,async t=>{
 const f=fixture(t);await f.create();const id=f.DB.sqlite.prepare('SELECT invoice_id FROM payments').get().invoice_id;
 assert.equal((await f.webhook(f.event(id,{status}))).status,200);const row=f.DB.sqlite.prepare('SELECT * FROM orders').get();assert.equal(row.status,status);assert.equal(row.paid_at,null);assert.equal(f.DB.sqlite.prepare("SELECT count(*) AS n FROM fulfillment_jobs WHERE kind='grant_access'").get().n,0);
});
test('missing x-sign, wrong signature, modified raw bytes and unsigned success cannot write state',async t=>{
 const f=fixture(t);await f.create();const id=f.DB.sqlite.prepare('SELECT invoice_id FROM payments').get().invoice_id,e=f.event(id);
 assert.equal((await f.webhook(e,{signature:false})).status,401);assert.equal(f.calls.keyCalls,0);
 assert.equal((await f.webhook(e,{mutate:true})).status,401);
 assert.equal((await f.request('/api/payments/webhook',{method:'POST',headers:{'x-sign':'invalid'},body:JSON.stringify(e)})).status,401);
 assert.equal(f.count('payment_events'),0);assert.equal(f.DB.sqlite.prepare('SELECT status FROM orders').get().status,'created');
});
test('valid signature on non-JSON is rejected after verification',async t=>{
 const f=fixture(t);assert.equal((await f.webhook('not json')).status,400);assert.equal(f.count('payment_events'),0);
});
for(const mismatch of [{amount:1},{ccy:840},{reference:'another-order'},{finalAmount:19901}])test('mismatched bank details rejected '+JSON.stringify(mismatch),async t=>{
 const f=fixture(t);await f.create();const id=f.DB.sqlite.prepare('SELECT invoice_id FROM payments').get().invoice_id;
 assert.equal((await f.webhook(f.event(id,mismatch))).status,422);assert.equal(f.DB.sqlite.prepare('SELECT status FROM orders').get().status,'created');
});
test('unknown invoice rejected even with a valid bank signature',async t=>{
 const f=fixture(t);assert.equal((await f.webhook({invoiceId:'not_ours',status:'success',amount:19900,ccy:980,reference:'no-order',modifiedDate:new Date().toISOString()})).status,404);assert.equal(f.count('orders'),0);
});
test('repeated and concurrent identical webhooks persist one event and one grant job',async t=>{
 const f=fixture(t);await f.create();const id=f.DB.sqlite.prepare('SELECT invoice_id FROM payments').get().invoice_id,e=f.event(id);
 const responses=await Promise.all([f.webhook(e),f.webhook(e),f.webhook(e)]);assert.ok(responses.every(r=>r.status===200));assert.equal((await f.webhook(e)).status,200);
 assert.equal(f.count('payment_events'),1);assert.equal(f.DB.sqlite.prepare("SELECT count(*) AS n FROM fulfillment_jobs WHERE kind='grant_access'").get().n,1);
});
test('stale, equal conflicting and newer invalid regressions cannot overwrite success',async t=>{
 const f=fixture(t);await f.create();const id=f.DB.sqlite.prepare('SELECT invoice_id FROM payments').get().invoice_id,e=f.event(id);await f.webhook(e);
 for(const modifiedDate of [new Date(Date.parse(e.modifiedDate)-1000).toISOString(),e.modifiedDate,new Date(Date.parse(e.modifiedDate)+1000).toISOString()])await f.webhook({...e,status:'processing',modifiedDate});
 assert.equal(f.DB.sqlite.prepare('SELECT status FROM orders').get().status,'success');
});
test('full reversal revokes eligibility and partial refund enters review without duplicate fulfillment',async t=>{
 const f=fixture(t);await f.create();const id=f.DB.sqlite.prepare('SELECT invoice_id FROM payments').get().invoice_id,e=f.event(id);await f.webhook(e);
 await f.webhook({...e,finalAmount:10000,modifiedDate:new Date(Date.parse(e.modifiedDate)+100).toISOString()});assert.equal(f.DB.sqlite.prepare('SELECT fulfillment_status FROM orders').get().fulfillment_status,'refund_review');
 await f.webhook({...e,status:'reversed',finalAmount:0,modifiedDate:new Date(Date.parse(e.modifiedDate)+200).toISOString()});
 assert.equal(f.DB.sqlite.prepare('SELECT status FROM orders').get().status,'reversed');assert.equal(f.DB.sqlite.prepare('SELECT paid_at FROM orders').get().paid_at,e.modifiedDate);
 await f.webhook({...e,modifiedDate:new Date(Date.parse(e.modifiedDate)+300).toISOString()});assert.equal(f.DB.sqlite.prepare('SELECT status FROM orders').get().status,'reversed');
});
test('D1 failure during webhook rolls back event/state and returns retryable error',async t=>{
 const f=fixture(t);await f.create();const id=f.DB.sqlite.prepare('SELECT invoice_id FROM payments').get().invoice_id;f.DB.failBatch=true;
 assert.equal((await f.webhook(f.event(id))).status,503);assert.equal(f.count('payment_events'),0);assert.equal(f.DB.sqlite.prepare('SELECT status FROM orders').get().status,'created');
 f.DB.failBatch=false;assert.equal((await f.webhook(f.event(id))).status,200);
});
test('key cache refreshes on rotation and throttles invalid-signature traffic',async t=>{
 const f=fixture(t);await f.create();const id=f.DB.sqlite.prepare('SELECT invoice_id FROM payments').get().invoice_id;
 await f.webhook(f.event(id,{status:'processing'}));assert.equal(f.calls.keyCalls,1);
 f.rotate();f.DB.sqlite.prepare('UPDATE monobank_keys SET refresh_after=0').run();assert.equal((await f.webhook(f.event(id))).status,200);assert.equal(f.calls.keyCalls,2);
 for(let i=0;i<3;i++)await f.webhook(f.event(id),{mutate:true});assert.equal(f.calls.keyCalls,2);
});
test('bank downtime never marks paid or automatically duplicates uncertain invoice creation',async t=>{
 const f=fixture(t);f.bankFail();const key=randomUUID(),r=await f.create(f.body,key);assert.equal(r.response.status,202);assert.equal(r.data.status,'invoice_unknown');
 f.bankFail(false);await f.create(f.body,key);assert.equal(f.calls.createCalls,0);assert.equal(f.count('orders'),1);assert.equal(f.DB.sqlite.prepare('SELECT paid_at FROM orders').get().paid_at,null);
});
test('webhook racing invoice/create safely binds reference and retains paid state',async t=>{
 const f=fixture(t);f.onCreate(async event=>{await applyBankEvent(f.env,{...event,status:'success',modifiedDate:new Date().toISOString()},hash('race'));});
 const result=await f.create();assert.equal(result.data.status,'success');assert.equal(f.count('orders'),1);assert.equal(f.count('payments'),1);
});
test('cron recovers lost webhook, expiry and later refund using same verifier/state updater',async t=>{
 const f=fixture(t);await f.create();const id=f.DB.sqlite.prepare('SELECT invoice_id FROM payments').get().invoice_id;
 f.invoices.set(id,f.event(id));await scheduledReconcile(f.env);assert.equal(f.DB.sqlite.prepare('SELECT status FROM orders').get().status,'success');
 f.invoices.set(id,f.event(id,{status:'reversed',finalAmount:0,modifiedDate:new Date().toISOString()}));f.DB.sqlite.prepare("UPDATE payments SET next_check_at='2020-01-01T00:00:00.000Z'").run();
 await scheduledReconcile(f.env);assert.equal(f.DB.sqlite.prepare('SELECT status FROM orders').get().status,'reversed');assert.equal(f.calls.statusCalls,2);
});
test('cron bank downtime retains prior state and retries later; settled failures are not polled',async t=>{
 const f=fixture(t);await f.create();f.bankFail();await scheduledReconcile(f.env);assert.equal(f.DB.sqlite.prepare('SELECT status FROM orders').get().status,'created');
 f.bankFail(false);const id=f.DB.sqlite.prepare('SELECT invoice_id FROM payments').get().invoice_id;await f.webhook(f.event(id,{status:'failure'}));await scheduledReconcile(f.env);assert.equal(f.calls.statusCalls,0);
});
test('CORS rejects other origins, create rate is bounded, unconfigured API fails closed',async t=>{
 const f=fixture(t);assert.equal((await f.request('/api/payments/create',{method:'OPTIONS',headers:{Origin:'https://evil.invalid'}})).status,403);
 const p=await f.request('/api/payments/create',{method:'OPTIONS'});assert.equal(p.headers.get('Access-Control-Allow-Origin'),ORIGIN);
 for(let i=0;i<8;i++)await f.create({...f.body,amount:1});assert.equal((await f.create()).response.status,429);
 f.env.PAYMENTS_ENABLED='false';assert.equal((await f.create()).response.status,503);
});
test('forged redirect has no effect on server status; status endpoint rejects wrong bearer',async t=>{
 const f=fixture(t),c=await f.create();const r=await f.request('/api/payments/status/'+c.data.orderId+'?success=true&status=success',{headers:{Authorization:'Bearer '+c.data.accessToken}});
 assert.equal((await r.json()).status,'created');assert.equal((await f.request('/api/payments/status/'+c.data.orderId,{headers:{Authorization:'Bearer '+'a'.repeat(43)}})).status,404);
});
test('outbox retries with a server-only per-order capability, without bank token or contact data in notification',async t=>{
 const f=fixture(t);const created=await f.create();let attempts=0;f.env.SHEETS_SYNC_URL='https://sheets.invalid';
 f.env.SYNC_FETCH=async(url,options)=>{attempts++;const body=JSON.parse(options.body);assert.equal(body.syncToken,syncTokenFor(f.env,body.orderId));assert.notEqual(body.syncToken,created.data.accessToken);assert.equal(body.name,undefined);assert.equal(body.amount,undefined);return Response.json({ok:attempts>1,orderId:body.orderId});};
 await processOutbox(f.env);assert.equal(f.DB.sqlite.prepare("SELECT status FROM fulfillment_jobs WHERE kind='sheets_sync'").get().status,'retry');
 f.DB.sqlite.prepare("UPDATE fulfillment_jobs SET next_attempt_at='2020-01-01'").run();await processOutbox(f.env);assert.equal(f.DB.sqlite.prepare("SELECT status FROM fulfillment_jobs WHERE kind='sheets_sync'").get().status,'done');
});
test('Sheets data requires a different server-only capability; frontend bearer and another order cannot read it',async t=>{
 const f=fixture(t),created=await f.create(),id=created.data.orderId;
 const read=(order,token,origin)=>worker.fetch(new Request('https://payment.test/api/payments/sync/'+order,{headers:{Authorization:'Bearer '+token,...(origin?{Origin:ORIGIN}:{})}}),f.env,{});
 assert.equal((await read(id,created.data.accessToken)).status,404);
 assert.equal((await read(id,syncTokenFor(f.env,randomUUID()))).status,404);
 assert.equal((await read(id,syncTokenFor(f.env,id),true)).status,403);
 const response=await read(id,syncTokenFor(f.env,id));assert.equal(response.status,200);const data=await response.json();
 assert.equal(data.name,f.body.customer.name);assert.equal(data.amount,19900);assert.equal(data.status,'created');assert.equal(data.accessToken,undefined);assert.equal(data.syncToken,undefined);
 assert.equal(response.headers.get('cache-control'),'no-store');
});
test('Kyiv calendar-month expiration clamps month ends and preserves wall time across DST',()=>{
 assert.equal(addKyivMonths('2027-01-31T13:45:00.000Z',1),'2027-02-28T13:45:00.000Z');
 assert.equal(addKyivMonths('2027-03-01T13:45:00.000Z',1),'2027-04-01T12:45:00.000Z');
});
