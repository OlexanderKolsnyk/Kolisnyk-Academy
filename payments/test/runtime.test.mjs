import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { generateKeyPairSync, sign, randomUUID } from 'node:crypto';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { fileURLToPath } from 'node:url';
test('real workerd + D1: create -> signed webhook -> authenticated success, with no external network',async t=>{
 const keys=generateKeyPairSync('ec',{namedCurve:'prime256v1'});let invoice=null;
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,scriptPath:fileURLToPath(new URL('../.wrangler/build/index.js',import.meta.url)),
   compatibilityDate:'2026-12-09',compatibilityFlags:['nodejs_compat'],d1Databases:{DB:'test-runtime-db'},
   bindings:{ORDER_TOKEN_SECRET:'runtime-test-secret-at-least-32-characters',MONOBANK_API_TOKEN:'mock-never-real',PAYMENTS_ENABLED:'true',
     ALLOWED_ORIGINS:'https://olexanderkolsnyk.github.io',FRONTEND_URL:'https://olexanderkolsnyk.github.io/Kolisnyk-Academy/',PUBLIC_API_URL:'https://api.test'},
   outboundService:async request=>{
     assert.equal(new URL(request.url).hostname,'api.monobank.ua');assert.equal(request.headers.get('X-Token'),'mock-never-real');
     if(request.url.endsWith('/pubkey'))return Response.json({key:Buffer.from(keys.publicKey.export({type:'spki',format:'pem'})).toString('base64')});
     if(request.url.endsWith('/invoice/create')){
       const body=await request.json();invoice={invoiceId:'runtime_invoice',reference:body.merchantPaymInfo.reference,amount:body.amount,ccy:body.ccy,status:'success',modifiedDate:new Date().toISOString()};
       return Response.json({invoiceId:invoice.invoiceId,pageUrl:'https://pay.mbnk.biz/runtime_invoice'});
     }
     throw new Error('Blocked non-mocked outbound request');
   }}));
 t.after(()=>mf.dispose());
 const db=await mf.getD1Database('DB');
 for(const sql of readFileSync(new URL('../migrations/0001_payments.sql',import.meta.url),'utf8').split(';').filter(x=>x.trim()))await db.prepare(sql).run();
 const response=await mf.dispatchFetch('https://api.test/api/payments/create',{method:'POST',headers:{Origin:'https://olexanderkolsnyk.github.io','Content-Type':'application/json','Idempotency-Key':randomUUID()},
   body:JSON.stringify({product_id:'bloom-club',customer:{name:'Runtime test',telegram:'@runtime_test'}})});
 assert.equal(response.status,200,await response.clone().text());const created=await response.json();
 const raw=Buffer.from(JSON.stringify(invoice));const signature=sign('sha256',raw,{key:keys.privateKey,dsaEncoding:'der'}).toString('base64');
 const webhook=await mf.dispatchFetch('https://api.test/api/payments/webhook',{method:'POST',headers:{'x-sign':signature},body:raw});
 assert.equal(webhook.status,200,await webhook.clone().text());
 const status=await mf.dispatchFetch('https://api.test/api/payments/status/'+created.orderId,{headers:{Authorization:'Bearer '+created.accessToken}});
 const result=await status.json();assert.equal(result.status,'success');assert.ok(result.paidAt);assert.ok(result.accessUntil);
 const duplicate=await mf.dispatchFetch('https://api.test/api/payments/webhook',{method:'POST',headers:{'x-sign':signature},body:raw});assert.equal(duplicate.status,200);
 const jobs=await db.prepare("SELECT count(*) AS n FROM fulfillment_jobs WHERE kind='grant_access'").first();assert.equal(jobs.n,1);
 const forged=await mf.dispatchFetch('https://api.test/api/payments/webhook',{method:'POST',headers:{'x-sign':signature},body:Buffer.concat([raw,Buffer.from(' ')])});assert.equal(forged.status,401);
});
