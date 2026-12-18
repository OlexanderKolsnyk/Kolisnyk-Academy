import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { generateKeyPairSync, sign, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
const { Miniflare, convertV4MiniflareOptions } = createRequire(createRequire(import.meta.url).resolve('wrangler/package.json'))('miniflare');
import { fileURLToPath } from 'node:url';
function migrationStatements(sql) {
 const statements=[];let current='';
 for(const part of sql.replace(/--[^\n]*/g,'').split(';')) {
  current+=part+';';
  if(/CREATE TRIGGER/i.test(current)&&!current.trim().endsWith('END;'))continue;
  if(current.replace(/--[^\n]*/g,'').replaceAll(';','').trim())statements.push(current);
  current='';
 }
 return statements;
}
test('real workerd + D1: create -> signed webhook -> authenticated success, with no external network',async t=>{
 const keys=generateKeyPairSync('ec',{namedCurve:'prime256v1'});let invoice=null;
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,scriptPath:fileURLToPath(new URL('../.wrangler/build/index.js',import.meta.url)),
   compatibilityDate:'2026-12-09',compatibilityFlags:['nodejs_compat'],d1Databases:{DB:'test-runtime-db'},
   bindings:{FIELD_ENCRYPTION:'true',CUSTOMER_DATA_KEY:Buffer.alloc(32,1).toString('base64'),ORDER_TOKEN_SECRET:'runtime-test-secret-at-least-32-characters',MONOBANK_API_TOKEN:'mock-never-real',PAYMENTS_ENABLED:'true',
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
test('real workerd + D1 + Durable Object: bot, claim, concurrent duplicate bank events and cron access gate',async t=>{
 const keys=generateKeyPairSync('ec',{namedCurve:'prime256v1'}), calls=[];
 let bank=null;
 const bindings={ORDER_TOKEN_SECRET:'runtime-test-secret-at-least-32-characters',MONOBANK_API_TOKEN:'mock-never-real',PAYMENTS_ENABLED:'true',
   ACADEMY_ENABLED:'true',ACCESS_ENFORCEMENT_ENABLED:'true',BOT_TOKEN:'mock-token',BOT_USERNAME:'test_academy_bot',BLOOM_CHANNEL_ID:'-1001234567890',ADMIN_CHAT_IDS:'99',
   TELEGRAM_WEBHOOK_SECRET:'test-webhook-secret-at-least-32-characters',APPS_SCRIPT_URL:'https://script.example.invalid',API_SECRET:'mock-script-secret',
   ALLOWED_ORIGINS:'https://site.test',FRONTEND_URL:'https://site.test/',PUBLIC_API_URL:'https://api.test'};
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,scriptPath:fileURLToPath(new URL('../.wrangler/build/index.js',import.meta.url)),
   compatibilityDate:'2026-12-09',compatibilityFlags:['nodejs_compat'],d1Databases:{DB:'academy-runtime-db'},
   durableObjects:{ACADEMY_COORDINATOR:{className:'AcademyCoordinator',useSQLite:true}},bindings,
   outboundService:async request=>{
    const url=new URL(request.url);
    if(url.hostname==='api.monobank.ua') {
      if(url.pathname.endsWith('/pubkey'))return Response.json({key:Buffer.from(keys.publicKey.export({type:'spki',format:'pem'})).toString('base64')});
      if(url.pathname.endsWith('/invoice/create')) {
       const body=await request.json();bank={invoiceId:'academy_runtime_invoice',reference:body.merchantPaymInfo.reference,amount:body.amount,ccy:body.ccy,status:'success',modifiedDate:new Date().toISOString()};
       return Response.json({invoiceId:bank.invoiceId,pageUrl:'https://pay.mbnk.biz/academy_runtime_invoice'});
      }
      if(url.pathname.endsWith('/invoice/status'))return Response.json(bank);
    }
    if(url.hostname==='api.telegram.org') {
      const payload=await request.json(),method=url.pathname.split('/').at(-1);calls.push({method,payload});
      return Response.json({ok:true,result:method==='getChatMember'?{status:'member'}:{message_id:calls.length}});
    }
    if(url.hostname==='script.example.invalid')return Response.json({ok:true,participant:{RegistrationID:'test',Notifications:true}});
    throw new Error('Unexpected real network request');
   }}));
 t.after(()=>mf.dispose());const db=await mf.getD1Database('DB');
 for(const name of ['0001_payments.sql','0002_academy.sql','0003_manual_access.sql'])for(const sql of migrationStatements(readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8')))await db.prepare(sql).run();
 const sendUpdate=(update,secret=bindings.TELEGRAM_WEBHOOK_SECRET)=>mf.dispatchFetch('https://api.test/telegram',{method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':secret},body:JSON.stringify(update)});
 const start={update_id:1,message:{message_id:1,chat:{id:123,type:'private'},from:{id:123,first_name:'Test'},text:'/start source'}};
 assert.equal((await sendUpdate(start,'forged')).status,401);assert.equal((await sendUpdate(start)).status,200);
 const createdResponse=await mf.dispatchFetch('https://api.test/api/payments/create',{method:'POST',headers:{Origin:'https://site.test','Content-Type':'application/json','Idempotency-Key':randomUUID()},body:JSON.stringify({product_id:'bloom-club',customer:{name:'Test',telegram:'@runtime_test'}})});
 assert.equal(createdResponse.status,200,await createdResponse.clone().text());const created=await createdResponse.json();
 const raw=JSON.stringify(bank),signature=sign('sha256',Buffer.from(raw),{key:keys.privateKey,dsaEncoding:'der'}).toString('base64');
 const webhook=()=>mf.dispatchFetch('https://api.test/api/payments/webhook',{method:'POST',headers:{'x-sign':signature},body:raw});
 const responses=await Promise.all([webhook(),webhook()]);for(const response of responses)assert.equal(response.status,200,await response.clone().text());
 const statusResponse=await mf.dispatchFetch('https://api.test/api/payments/status/'+created.orderId,{headers:{Authorization:'Bearer '+created.accessToken}});
 const state=await statusResponse.json();assert.ok(state.bloomClaimUrl);assert.equal(Date.parse(state.accessUntil)-Date.parse(state.paidAt),30*86400000);
 const claim={...start,update_id:2,message:{...start.message,text:'/start '+state.bloomClaimUrl.split('start=')[1]}};
 const claimResponse=await sendUpdate(claim);assert.equal(claimResponse.status,200,await claimResponse.clone().text());assert.equal((await sendUpdate(claim)).status,200);
 assert.equal((await db.prepare('SELECT COUNT(*) n FROM ka_credits').first()).n,1);
 const sub=await db.prepare('SELECT * FROM ka_subscriptions WHERE telegram_id=123').first();assert.equal(sub.end_ms-Date.parse(bank.modifiedDate),30*86400000);
 await db.prepare('UPDATE ka_subscriptions SET member=1 WHERE telegram_id=123').run();
 await (await mf.getWorker()).scheduled({cron:'* * * * *'});
 assert.equal(calls.filter(x=>x.method==='banChatMember').length,0);
 assert.equal((await mf.dispatchFetch('https://api.test/internal/academy/tick')).status,404);
});
