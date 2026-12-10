import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LocalD1 } from './d1.mjs';
import { DAY,PERIOD,GRACE,upsertUser,subscription,status,addCredit,setLifetime,claimLink,claimOrder,bankStatements,enqueue,run,rows } from '../src/academy-store.mjs';
import { joinRequest,invite,memberUpdate,scheduleReminders,processAcademyJobs,recipients,telegram } from '../src/academy-jobs.mjs';
import { applyManualAccess } from '../src/academy-manual.mjs';
import { academyWebhook,menu,processTelegramUpdate } from '../src/academy.mjs';
import { renderResult,handleNmt,subjects,config,nmtSetting } from '../src/academy-nmt.mjs';
import { adminAction,analytics } from '../src/academy-admin.mjs';
import { applyBankEvent } from '../src/payments.mjs';
import { importSQL } from '../scripts/import-bot-users.mjs';
const epoch=Date.UTC(2026,11,9,10,0,0,123);
function fixture(t) {
 const DB=new LocalD1();DB.sqlite.exec(readFileSync(new URL('../migrations/0002_academy.sql',import.meta.url),'utf8'));DB.sqlite.exec(readFileSync(new URL('../migrations/0003_manual_access.sql',import.meta.url),'utf8'));
 let now=epoch;const clock=Date.now;Date.now=()=>now;t.after(()=>{Date.now=clock;DB.close();});
 const calls=[],members=new Map();let fail=null;
 const env={DB,ACADEMY_ENABLED:'true',ACCESS_ENFORCEMENT_ENABLED:'true',BOT_TOKEN:'test-only',BOT_USERNAME:'test_academy_bot',BLOOM_CHANNEL_ID:'-1001234567890',ADMIN_CHAT_IDS:'99',
  ORDER_TOKEN_SECRET:'test-order-secret-at-least-32-characters',TELEGRAM_WEBHOOK_SECRET:'test-webhook-secret-at-least-32-characters',
  APPS_SCRIPT_URL:'https://script.example.invalid',API_SECRET:'test-only',
  TELEGRAM_FETCH:async(url,options)=>{
   const method=url.split('/').at(-1),payload=JSON.parse(options.body);calls.push({method,payload});
   if(fail) { const value=fail(method,payload);if(value)return value; }
   if(method==='getChatMember')return Response.json({ok:true,result:{status:members.get(payload.user_id)||'left'}});
   if(method==='banChatMember')members.set(payload.user_id,'kicked');
   if(method==='unbanChatMember'&&members.get(payload.user_id)==='kicked')members.set(payload.user_id,'left');
   if(method==='approveChatJoinRequest')members.set(payload.user_id,'member');
   return Response.json({ok:true,result:method==='createChatInviteLink'?{invite_link:'https://t.me/+test-owned-link'}:{message_id:calls.length}});
  },APPS_FETCH:async(url,options)=>{
   const body=JSON.parse(options.body);calls.push({method:'apps:'+body.action,payload:body});
   return Response.json({ok:true,settings:{},participant:null,results:{}});
  }};
 const user=async(uid=123)=>upsertUser(env,{id:uid,first_name:'Тест',username:'test_user'});
 const credit=(key,paid=now,{uid=123,amount=19900,refunded=0}={})=>run(env,`INSERT OR IGNORE INTO ka_credits(id,telegram_id,provider,transaction_id,paid_ms,duration_ms,amount,currency,refunded) VALUES(?,?,'mono',?,?,?,?, 'UAH',?)`,key,uid,key,paid,PERIOD,amount,refunded);
 const order=async(key='order1',state='success',paid=now)=>{
  DB.sqlite.prepare(`INSERT INTO orders(id,idempotency_key,request_hash,access_token_hash,product_id,product_name,customer_name,expected_amount,currency,status,created_at,updated_at,paid_at)
    VALUES(?,?, 'hash','hash','bloom-club','Bloom','Test',19900,980,?,?,?,?)`).run(key,key,state,new Date(paid).toISOString(),new Date(paid).toISOString(),new Date(paid).toISOString());
  DB.sqlite.prepare(`INSERT INTO payments(id,order_id,invoice_id,reference,amount,final_amount,currency,status,created_at,updated_at,valid_until,next_check_at,modified_ms)
    VALUES(?,?,?,?,19900,19900,980,?,?,?,?,?,?)`).run('p'+key,key,'invoice'+key,key,state,new Date(paid).toISOString(),new Date(paid).toISOString(),new Date(paid+DAY).toISOString(),new Date(paid).toISOString(),paid);
  return {...DB.sqlite.prepare('SELECT * FROM orders WHERE id=?').get(key),final_amount:19900};
 };
 return {env,DB,user,credit,order,calls,members,set now(value){now=value;},set fail(value){fail=value;}};
}
test('first purchase: exact UTC timestamp plus 30 days, no calendar/DST drift',async t=>{
 const f=fixture(t);await f.user();await f.credit('first');assert.equal((await subscription(f.env,123)).end_ms,epoch+PERIOD);
 assert.equal(status(await subscription(f.env,123),epoch),'active');
});
for(const [name,paid,expected] of [['early',10*DAY,60*DAY],['grace',31*DAY,60*DAY],['exact end of grace',33*DAY,63*DAY],['expired',40*DAY,70*DAY]]) {
 test(`${name} renewal uses the correct base`,async t=>{const f=fixture(t);await f.user();await f.credit('first');await f.credit('next',epoch+paid);assert.equal((await subscription(f.env,123)).end_ms,epoch+expected);});
}
test('status boundaries and inactive/lifetime states',()=>{
 assert.equal(status(null,epoch),'inactive');const sub={end_ms:epoch};
 assert.equal(status(sub,epoch-1),'active');assert.equal(status(sub,epoch),'grace_period');
 assert.equal(status(sub,epoch+GRACE-1),'grace_period');assert.equal(status(sub,epoch+GRACE),'expired');assert.equal(status({...sub,lifetime:1},epoch+999*DAY),'lifetime');
});
test('duplicate and concurrent credits cannot extend twice; late events replay chronologically',async t=>{
 const f=fixture(t);await f.user();await Promise.all([f.credit('second',epoch+31*DAY),f.credit('second',epoch+31*DAY)]);await f.credit('first');
 assert.equal((await subscription(f.env,123)).end_ms,epoch+60*DAY);assert.equal((await rows(f.env,'SELECT * FROM ka_credits')).length,2);
});
test('refund of earlier purchase recomputes later purchase; refund all clears paid access',async t=>{
 const f=fixture(t);await f.user();await f.credit('first');await f.credit('second',epoch+10*DAY);
 await run(f.env,"UPDATE ka_credits SET refunded=1 WHERE id='first'");assert.equal((await subscription(f.env,123)).end_ms,epoch+40*DAY);
 await run(f.env,"UPDATE ka_credits SET refunded=1 WHERE id='second'");assert.equal((await subscription(f.env,123)).end_ms,null);
});
test('admin day adjustment and lifetime are idempotent; paid refunds do not revoke lifetime',async t=>{
 const f=fixture(t);await f.user();await f.credit('first');await addCredit(f.env,{uid:123,key:'subtract',days:-5,actor:99,kind:'adjust'});
 assert.equal((await subscription(f.env,123)).end_ms,epoch+25*DAY);await addCredit(f.env,{uid:123,key:'subtract',days:-5,actor:99,kind:'adjust'});
 assert.equal((await subscription(f.env,123)).end_ms,epoch+25*DAY);await setLifetime(f.env,123,true,99,'life');await run(f.env,"UPDATE ka_credits SET refunded=1 WHERE id='first'");
 assert.equal(status(await subscription(f.env,123)),'lifetime');
});
test('website claim binds a verified purchase to one actual Telegram ID and activates once',async t=>{
 const f=fixture(t);await f.user();await f.user(456);const order=await f.order();const link=await claimLink(f.env,order),token=link.split('claim_')[1];
 assert.ok(token.length<58);await claimOrder(f.env,123,token);await claimOrder(f.env,123,token);
 assert.equal((await subscription(f.env,123)).end_ms,epoch+PERIOD);await assert.rejects(claimOrder(f.env,456,token),/claim_unavailable/);
 assert.equal((await rows(f.env,'SELECT * FROM ka_credits')).length,1);
});
test('unpaid/partial/refunded/non-Bloom orders cannot generate a valid claim',async t=>{
 const f=fixture(t);const order=await f.order();for(const patch of [{status:'processing'},{status:'reversed'},{final_amount:100},{product_id:'nmt-book'}])assert.equal(await claimLink(f.env,{...order,...patch}),null);
});
test('bank refund and subscription change roll back together on database failure',async t=>{
 const f=fixture(t);await f.user();const order=await f.order();const token=(await claimLink(f.env,order)).split('claim_')[1];await claimOrder(f.env,123,token);
 f.now=epoch+1000;f.DB.failBatch=true;
 await assert.rejects(applyBankEvent(f.env,{invoiceId:'invoiceorder1',reference:'order1',amount:19900,finalAmount:0,ccy:980,status:'reversed',modifiedDate:new Date(epoch+1000).toISOString()},'hashnew'));
 assert.equal((await subscription(f.env,123)).end_ms,epoch+PERIOD);assert.equal(f.DB.sqlite.prepare('SELECT status FROM payments').get().status,'success');
 f.DB.failBatch=false;await applyBankEvent(f.env,{invoiceId:'invoiceorder1',reference:'order1',amount:19900,finalAmount:0,ccy:980,status:'reversed',modifiedDate:new Date(epoch+1000).toISOString()},'hashnew');
 assert.equal((await subscription(f.env,123)).end_ms,null);
});
test('personal invite approves only owner, rejects forwarded invitation',async t=>{
 const f=fixture(t);await f.user();await f.user(456);await f.credit('first');await f.credit('other',epoch,{uid:456});
 const link=await invite(f.env,123),chat={id:Number(f.env.BLOOM_CHANNEL_ID)};
 await joinRequest(f.env,{chat,from:{id:456},invite_link:{invite_link:link}});
 assert.ok(f.calls.some(c=>c.method==='declineChatJoinRequest'&&c.payload.user_id===456));
 await joinRequest(f.env,{chat,from:{id:123},invite_link:{invite_link:link}});
 assert.ok(f.calls.some(c=>c.method==='approveChatJoinRequest'&&c.payload.user_id===123));
 assert.ok(f.calls.some(c=>c.method==='revokeChatInviteLink'));
});
test('expired users cannot obtain or use invites',async t=>{
 const f=fixture(t);await f.user();await f.credit('first');f.now=epoch+34*DAY;
 await assert.rejects(invite(f.env,123),/subscription_required/);
 await joinRequest(f.env,{chat:{id:Number(f.env.BLOOM_CHANNEL_ID)},from:{id:123},invite_link:{invite_link:'https://t.me/+untrusted'}});
 assert.equal(f.calls.at(-1).method,'declineChatJoinRequest');
});
test('expiry rechecks current payment before banning, and renewed users are unbanned',async t=>{
 const f=fixture(t);await f.user();await f.credit('first');f.members.set(123,'member');await run(f.env,'UPDATE ka_subscriptions SET member=1 WHERE telegram_id=123');
 f.now=epoch+34*DAY;await scheduleReminders(f.env);await f.credit('renewed',epoch+34*DAY);
 await processAcademyJobs(f.env);assert.equal(f.calls.filter(c=>c.method==='banChatMember').length,0);
 assert.equal(status(await subscription(f.env,123)),'active');
});
test('membership updates evict a bypassing outsider and never auto-ban lifetime users',async t=>{
 const f=fixture(t);await f.user();await setLifetime(f.env,123,true,99,'life');f.members.set(456,'member');
 await memberUpdate(f.env,{chat:{id:Number(f.env.BLOOM_CHANNEL_ID)},new_chat_member:{user:{id:456},status:'member'},date:1});
 await processAcademyJobs(f.env);await processAcademyJobs(f.env);
 assert.ok(f.calls.some(c=>c.method==='banChatMember'&&c.payload.user_id===456));assert.ok(!f.calls.some(c=>c.method==='banChatMember'&&c.payload.user_id===123));
});
test('reminders deduplicate by subscription version and suppress outdated stages after renewal',async t=>{
 const f=fixture(t);await f.user();await f.credit('first');await run(f.env,"DELETE FROM ka_jobs");f.now=epoch+27*DAY;
 await scheduleReminders(f.env);await scheduleReminders(f.env);assert.equal((await rows(f.env,"SELECT * FROM ka_jobs WHERE kind='reminder'")).length,1);
 await f.credit('renew',epoch+27*DAY);await processAcademyJobs(f.env);await processAcademyJobs(f.env);
 assert.equal(f.calls.filter(c=>c.method==='sendMessage'&&c.payload.text.includes('3 дні')).length,0);
});
test('lifetime is excluded from reminders and expiry',async t=>{
 const f=fixture(t);await f.user();await f.credit('first');await setLifetime(f.env,123,true,99,'life');await run(f.env,'DELETE FROM ka_jobs');f.now=epoch+34*DAY;
 await scheduleReminders(f.env);assert.equal((await rows(f.env,'SELECT * FROM ka_jobs')).length,0);
});
test('Telegram 429 respects retry_after, 403 marks blocked, ambiguous sends are held',async t=>{
 const f=fixture(t);await f.user();await enqueue(f.env,'notify',123,'payment');
 f.fail=()=>Response.json({ok:false,error_code:429,parameters:{retry_after:120}},{status:429});await processAcademyJobs(f.env);
 let job=f.DB.sqlite.prepare("SELECT * FROM ka_jobs WHERE id='notify'").get();assert.equal(job.status,'retry');assert.ok(job.due_ms>=epoch+120000);
 f.now=epoch+120001;f.fail=()=>Response.json({ok:false,error_code:403},{status:403});await processAcademyJobs(f.env);
 assert.equal(f.DB.sqlite.prepare('SELECT blocked FROM ka_users').get().blocked,1);
 await enqueue(f.env,'uncertain',123,'payment');f.fail=()=>{throw new Error('lost response');};await processAcademyJobs(f.env);
 assert.equal(f.DB.sqlite.prepare("SELECT status FROM ka_jobs WHERE id='uncertain'").get().status,'uncertain');
});
test('webhook authenticates raw update; forged/duplicate requests cannot repeat actions',async t=>{
 const f=fixture(t),update={update_id:1,message:{message_id:1,chat:{id:123,type:'private'},from:{id:123,first_name:'Тест'},text:'/start campaign'}};
 const request=(secret)=>new Request('https://test/telegram',{method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':secret},body:JSON.stringify(update)});
 await assert.rejects(academyWebhook(request('forged'),f.env),/invalid_telegram_secret/);
 await academyWebhook(request(f.env.TELEGRAM_WEBHOOK_SECRET),f.env);await academyWebhook(request(f.env.TELEGRAM_WEBHOOK_SECRET),f.env);
 assert.equal(f.calls.filter(c=>c.method==='sendMessage').length,1);assert.equal(f.DB.sqlite.prepare('SELECT first_source FROM ka_users').get().first_source,'campaign');
});
test('admin menu hidden, callbacks forged by non-admin denied, mutations require confirmation',async t=>{
 const f=fixture(t);await f.user();assert.ok(!menu(f.env,123).flat().some(b=>b.callback_data==='academy_admin'));
 await assert.rejects(adminAction(f.env,{uid:123},'ka_stats'),/admin_only/);
 await adminAction(f.env,{uid:99},'ka_command',{text:'/ka days 123 10'});assert.equal((await subscription(f.env,123)).end_ms,null);
 const draft=f.DB.sqlite.prepare('SELECT id FROM ka_drafts').get().id;
 await assert.rejects(adminAction(f.env,{uid:123},`ka_confirm:${draft}`),/admin_only/);
 await adminAction(f.env,{uid:99},`ka_confirm:${draft}`);await adminAction(f.env,{uid:99},`ka_confirm:${draft}`);
 assert.equal((await subscription(f.env,123)).end_ms,epoch+10*DAY);
});
test('broadcast segments allow overlaps, respect opt-outs and sources',async t=>{
 const f=fixture(t);await f.user();await f.user(456);await f.credit('first');await run(f.env,"UPDATE ka_users SET nmt=1,student=1,first_source='school' WHERE telegram_id=123");
 await run(f.env,'UPDATE ka_users SET marketing=0 WHERE telegram_id=456');
 for(const segment of ['all','active','nmt','students','source:school'])assert.deepEqual((await recipients(f.env,segment)).map(x=>x.telegram_id),[123]);
 await assert.rejects(recipients(f.env,'unknown'),/unknown_segment/);
});
test('media broadcast has preview and confirmation; repeated confirmation creates one recipient job',async t=>{
 const f=fixture(t);await f.user();await adminAction(f.env,{uid:99},'ka_command',{text:'/ka broadcast all now',reply_to_message:{message_id:8}});
 assert.equal((await rows(f.env,"SELECT * FROM ka_jobs WHERE kind='broadcast'")).length,0);
 assert.ok(f.calls.some(c=>c.method==='copyMessage'&&c.payload.chat_id===99));
 const key=f.DB.sqlite.prepare('SELECT id FROM ka_drafts').get().id;await adminAction(f.env,{uid:99},`ka_confirm:${key}`);await adminAction(f.env,{uid:99},`ka_confirm:${key}`);
 await processAcademyJobs(f.env);await processAcademyJobs(f.env);
 assert.equal(f.calls.filter(c=>c.method==='copyMessage'&&c.payload.chat_id===123).length,1);
});
test('NMT biology, zero scores, historical dates, HTML escaping and original scales preserved',()=>{
 const biology=renderResult({ukr:0,math:0,history:0,english:32,biology:11,fourth_subject:'biology',exam_date:'2026-10-31'});
 assert.match(biology,/11 з 44 тестових балів/);assert.doesNotMatch(biology,/Англійська/);assert.match(biology,/31 жовтня 2026/);assert.match(biology,/0 з 45/);
 assert.match(renderResult({english:32}),/200 балів НМТ/);assert.match(renderResult({english:0,recommendations:'<script>'}),/&lt;script&gt;/);
 assert.match(renderResult({}),/ще не з’явилися/);
});
test('NMT results and credentials are requested only for authenticated update sender',async t=>{
 const f=fixture(t);await f.user();await handleNmt(f.env,{uid:123},'my_results',{id:123});await handleNmt(f.env,{uid:123},'credentials',{id:123});
 for(const call of f.calls.filter(c=>['apps:get_results','apps:get_credentials'].includes(c.method)))assert.equal(call.payload.telegram_id,123);
});
test('analytics produces separate currency totals, subscriptions and NMT conversion',async t=>{
 const f=fixture(t);await f.user();await f.credit('first');await run(f.env,'UPDATE ka_users SET nmt=1 WHERE telegram_id=123');const a=await analytics(f.env);
 assert.equal(a.subscriptions.active_paid,1);assert.equal(a.nmt_conversion,1);assert.equal(a.turnover[0].currency,'UAH');
});
test('existing user import is additive, repeatable and preserves expiry and opt-outs',async t=>{
 const f=fixture(t);const sql=importSQL([{telegram_id:123,first_seen:epoch-DAY,last_seen:epoch,Notifications:false,RegistrationID:'old',access_until:new Date(epoch+10*DAY).toISOString(),member:true}]);
 f.DB.sqlite.exec(sql);f.DB.sqlite.exec(sql);assert.equal((await subscription(f.env,123)).end_ms,epoch+10*DAY);
 assert.equal(f.DB.sqlite.prepare('SELECT COUNT(*) n FROM ka_credits').get().n,1);assert.equal(f.DB.sqlite.prepare('SELECT marketing,nmt FROM ka_users').get().marketing,0);
 assert.throws(()=>importSQL([{telegram_id:'@username'}]),/Invalid/);
 assert.throws(()=>importSQL([{telegram_id:456,first_seen:'2026-12-09',last_seen:epoch}]),/UTC/);
});
test('admin can revoke configured lifetime without it reappearing on next interaction',async t=>{
 const f=fixture(t);f.env.LIFETIME_TELEGRAM_IDS='123';await f.user();assert.equal((await subscription(f.env,123)).lifetime,1);
 await setLifetime(f.env,123,false,99,'revoke');await f.user();assert.equal((await subscription(f.env,123)).lifetime,0);
});
test('conflicting equal-version bank webhook schedules API reconciliation; authoritative poll can settle refund',async t=>{
 const f=fixture(t);await f.user();const order=await f.order();await claimOrder(f.env,123,(await claimLink(f.env,order)).split('claim_')[1]);
 const event={invoiceId:'invoiceorder1',reference:'order1',amount:19900,finalAmount:0,ccy:980,status:'reversed',modifiedDate:new Date(epoch).toISOString()};
 await applyBankEvent(f.env,event,'conflict','webhook');assert.equal((await subscription(f.env,123)).end_ms,epoch+PERIOD);
 await applyBankEvent(f.env,event,'poll','poll');assert.equal((await subscription(f.env,123)).end_ms,null);
});
test('partial refund retains access and creates a review alert; full refund revokes it',async t=>{
 const f=fixture(t);await f.user();const order=await f.order();await claimOrder(f.env,123,(await claimLink(f.env,order)).split('claim_')[1]);
 f.now=epoch+1000;const event={invoiceId:'invoiceorder1',reference:'order1',amount:19900,finalAmount:10000,ccy:980,status:'success',modifiedDate:new Date(epoch+1000).toISOString()};
 await applyBankEvent(f.env,event,'partial');assert.equal((await subscription(f.env,123)).end_ms,epoch+PERIOD);
 assert.equal((await rows(f.env,"SELECT * FROM ka_jobs WHERE kind='alert'")).length,1);
});
test('bot permission errors during access changes do not mark the user as blocked',async t=>{
 const f=fixture(t);await f.user();await enqueue(f.env,'access',123,'access');
 f.fail=()=>Response.json({ok:false,error_code:403},{status:403});await processAcademyJobs(f.env);
 assert.equal(f.DB.sqlite.prepare('SELECT blocked FROM ka_users').get().blocked,0);
 assert.equal(f.DB.sqlite.prepare('SELECT status FROM ka_jobs').get().status,'retry');
});
test('webhook outgoing delivery reservation prevents duplicate sends after interrupted acknowledgment',async t=>{
 const f=fixture(t);const env={...f.env,CURRENT_UPDATE_ID:101};
 await telegram(env,'sendMessage',{chat_id:123,text:'Test'});await telegram(env,'sendMessage',{chat_id:123,text:'Test'});
 assert.equal(f.calls.length,1);f.fail=()=>{throw new Error('lost response');};
 await assert.rejects(telegram(env,'sendMessage',{chat_id:123,text:'Ambiguous'}),/ambiguous/);
 f.fail=null;await assert.rejects(telegram(env,'sendMessage',{chat_id:123,text:'Ambiguous'}),/ambiguous/);
 assert.equal(f.calls.length,2);
});
test('expired member removal queues exactly one closure notification, renewal suppresses it',async t=>{
 const f=fixture(t);await f.user();await f.credit('first');await run(f.env,'DELETE FROM ka_jobs');f.now=epoch+34*DAY;f.members.set(123,'member');await run(f.env,'UPDATE ka_subscriptions SET member=1 WHERE telegram_id=123');
 await scheduleReminders(f.env);await processAcademyJobs(f.env);assert.equal(f.members.get(123),'kicked');
 await f.credit('renewal',f.env.now||Date.now());await processAcademyJobs(f.env);await processAcademyJobs(f.env);
 assert.equal(f.calls.filter(c=>c.method==='sendMessage'&&c.payload.text.includes('Доступ до Bloom Club закрито')).length,0);
});
test('original /broadcast flow keeps media preview, explicit send and unique delivery jobs',async t=>{
 const f=fixture(t);let updateId=1;
 const message=text=>({update_id:updateId++,message:{message_id:updateId,chat:{id:99,type:'private'},from:{id:99,first_name:'Admin'},text}});
 await processTelegramUpdate(f.env,message('/broadcast'));await processTelegramUpdate(f.env,message('123, 123 456'));
 await processTelegramUpdate(f.env,message('Test content'));assert.equal((await rows(f.env,"SELECT * FROM ka_jobs WHERE kind='broadcast' AND status='draft'")).length,2);
 assert.equal(f.calls.filter(c=>c.method==='copyMessage').length,1);
 await processTelegramUpdate(f.env,message('/send'));await processAcademyJobs(f.env);await processAcademyJobs(f.env);
 assert.equal(f.calls.filter(c=>c.method==='copyMessage'&&c.payload.chat_id===123).length,1);
 assert.equal(f.calls.filter(c=>c.method==='copyMessage'&&c.payload.chat_id===456).length,1);
});
test('original /personalized uses source opt-outs, deduplication and safe bold formatting',async t=>{
 const f=fixture(t);f.env.APPS_FETCH=async()=>Response.json({ok:true,recipients:[
  {telegram_id:'123',message:'**Hello** <i>unsafe</i>',notifications:true,bot_started:true},
  {telegram_id:'123',message:'duplicate'}, {telegram_id:'456',message:'disabled',notifications:false},
  {telegram_id:'789',message:'not started',bot_started:false}]});
 const message=(update_id,text)=>({update_id,message:{message_id:update_id,chat:{id:99,type:'private'},from:{id:99,first_name:'Admin'},text}});
 await processTelegramUpdate(f.env,message(1,'/personalized'));assert.equal((await rows(f.env,"SELECT * FROM ka_jobs WHERE kind='broadcast'")).length,1);
 await processTelegramUpdate(f.env,message(2,'/personalized_send'));await processAcademyJobs(f.env);
 const delivered=f.calls.find(c=>c.method==='sendMessage'&&c.payload.chat_id===123);assert.equal(delivered.payload.text,'<b>Hello</b> &lt;i&gt;unsafe&lt;/i&gt;');
});
test('Bloom links to the academy website and exposes no Stars or direct bank checkout',async t=>{
 const f=fixture(t);await processTelegramUpdate(f.env,{update_id:1,callback_query:{id:'test-callback',data:'menu_bloom',from:{id:123,first_name:'Test'},message:{message_id:1,chat:{id:123,type:'private'}}}});
 const reply=f.calls.find(c=>c.method==='editMessageText').payload;
 const links=reply.reply_markup.inline_keyboard.flat().filter(b=>b.url);
 assert.deepEqual(links.map(b=>b.url),['https://olexanderkolsnyk.github.io/Kolisnyk-Academy/']);
 assert.ok(!f.calls.some(c=>c.method==='sendInvoice'));assert.ok(!links.some(b=>b.url.includes('mbnk')||b.url.includes('monobank')));
});
test('configured lifetime members are protected before their first private bot conversation',async t=>{
 const f=fixture(t);f.env.BLOOM_CHANNEL_ID='-1005649318010';f.env.LIFETIME_TELEGRAM_IDS='8313825231,388355264,8382095972';
 for(const uid of [8313825231,388355264,8382095972]) {
  f.members.set(uid,'member');
  await memberUpdate(f.env,{chat:{id:-1005649318010},new_chat_member:{user:{id:uid,first_name:'Member'},status:'member'},date:1});
  assert.equal(status(await subscription(f.env,uid)),'lifetime');
 }
 for(let i=0;i<3;i++)await processAcademyJobs(f.env);
 assert.ok(!f.calls.some(c=>c.method==='banChatMember'));
 assert.equal((await rows(f.env,"SELECT * FROM ka_jobs WHERE id LIKE 'unauthorized:%'")).length,0);
});
test('expiry jobs protect supplied lifetime IDs before any new membership update',async t=>{
 const f=fixture(t);await f.user(8313825231);await f.credit('old',epoch,{uid:8313825231});f.now=epoch+34*DAY;
 await run(f.env,"DELETE FROM ka_jobs");await run(f.env,'UPDATE ka_subscriptions SET member=1 WHERE telegram_id=8313825231');f.members.set(8313825231,'member');
 f.env.LIFETIME_TELEGRAM_IDS='8313825231,388355264,8382095972';
 await scheduleReminders(f.env);await processAcademyJobs(f.env);
 assert.equal(status(await subscription(f.env,8313825231)),'lifetime');assert.ok(!f.calls.some(c=>c.method==='banChatMember'));
});
test('NMT settings share one pending bundle, refresh after TTL and stay isolated by database',async t=>{
 const f=fixture(t);let reads=0;
 f.env.APPS_FETCH=async()=>{reads++;return Response.json({ok:true,settings:{TEST_URL:`https://test.invalid/${reads}`,REGISTRATION_URL:'https://test.invalid/register'}});};
 const values=await Promise.all([nmtSetting(f.env,'TEST_URL'),nmtSetting(f.env,'REGISTRATION_URL'),config({...f.env})]);
 assert.equal(reads,1);assert.equal(values[0],'https://test.invalid/1');assert.equal(values[1],'https://test.invalid/register');
 f.now=epoch+60001;assert.equal((await config(f.env)).settings.TEST_URL,'https://test.invalid/2');assert.equal(reads,2);
 const other=new LocalD1();t.after(()=>other.close());await config({...f.env,DB:other});assert.equal(reads,3);
});

test('public conversations do not persist, log activity, wake jobs or reply',async t=>{
 const f=fixture(t);let wakes=0;f.env.ACADEMY_QUEUE={send:async()=>{wakes++;}};
 for(const type of ['group','supergroup','channel'])for(const text of ['hello','/start','/ka','/broadcast']) {
  const message={chat:{id:-100123,type},from:{id:99,first_name:'Admin'},message_id:1,text};
  for(const event of [{message},{edited_message:message},{channel_post:message},{edited_channel_post:message},{callback_query:{id:'cb',from:message.from,message,data:'home'}}]) {
   const update={update_id:123,...event};
   const response=await academyWebhook(new Request('https://bot.test/telegram',{method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':f.env.TELEGRAM_WEBHOOK_SECRET},body:JSON.stringify(update)}),f.env);
   assert.equal(response.status,200);await processTelegramUpdate(f.env,update);
  }
 }
 assert.equal(f.calls.length,0);assert.equal(wakes,0);
 for(const table of ['ka_users','ka_updates','ka_audit','ka_jobs'])assert.equal(f.DB.sqlite.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n,0);
});

test('migration safety switch preserves existing members and pending join requests while admitting verified subscribers',async t=>{
 const f=fixture(t);f.env.ACCESS_ENFORCEMENT_ENABLED='false';await f.user();f.members.set(123,'member');
 await memberUpdate(f.env,{chat:{id:-1001234567890},date:123,new_chat_member:{status:'member',user:{id:123}}});
 await scheduleReminders(f.env);await processAcademyJobs(f.env);
 assert.equal(f.members.get(123),'member');assert.equal(f.calls.filter(x=>x.method==='banChatMember').length,0);
 await run(f.env,"INSERT INTO ka_jobs(id,telegram_id,kind,due_ms,created_ms) VALUES('old-expiry',123,'access',?,?)",Date.now(),Date.now());
 await processAcademyJobs(f.env);assert.equal(f.members.get(123),'member');
 await joinRequest(f.env,{chat:{id:-1001234567890},from:{id:124}});
 assert.equal(f.calls.filter(x=>x.method==='declineChatJoinRequest').length,0);
 await f.credit('paid');const link=await invite(f.env,123);f.members.set(123,'left');
 await joinRequest(f.env,{chat:{id:-1001234567890},from:{id:123},invite_link:{invite_link:link}});
 assert.equal(f.members.get(123),'member');
 f.env.ACCESS_ENFORCEMENT_ENABLED='true';f.now=epoch+34*DAY;await scheduleReminders(f.env);await processAcademyJobs(f.env);
 assert.equal(f.members.get(123),'kicked');
});

function manualRecord(reference='sheet-test',uid=123) {return {source:'1KYgRHGSY1Kt1QIXqt87_RyDLj2_BONipPfyq4hnT-ww',reference,telegram_id:uid,paid_ms:epoch,end_ms:epoch+31*DAY,amount:19900};}
test('full bank refund revokes its sheet-confirmed purchase; repeated polling cannot restore it',async t=>{
 const f=fixture(t);await f.user();await f.order();const row=manualRecord('order1');await applyManualAccess(f.env,row);
 await run(f.env,"UPDATE payments SET status='reversed',final_amount=0 WHERE order_id='order1'");await f.env.DB.batch(bankStatements(f.env,'order1'));
 assert.equal(status(await subscription(f.env,123)),'inactive');await applyManualAccess(f.env,row);
 assert.equal(status(await subscription(f.env,123)),'inactive');
});
test('manager sheet confirmation grants exact agreed dates once and sends a private invitation without changing bank state',async t=>{
 const f=fixture(t);await f.user();await f.order('manual-order','processing');const row=manualRecord('manual-order');
 await applyManualAccess(f.env,row);await applyManualAccess(f.env,row);
 assert.equal((await subscription(f.env,123)).end_ms,row.end_ms);
 assert.equal(f.DB.sqlite.prepare('SELECT COUNT(*) n FROM ka_credits').get().n,1);
 assert.equal(f.DB.sqlite.prepare("SELECT status FROM payments WHERE order_id='manual-order'").get().status,'processing');
 for(let i=0;i<4;i++)await processAcademyJobs(f.env);
 const messages=f.calls.filter(x=>x.method==='sendMessage');assert.equal(messages.length,1);assert.equal(messages[0].payload.chat_id,123);
 assert.equal(messages[0].payload.reply_markup.inline_keyboard[0][0].url,'https://t.me/+test-owned-link');
 await assert.rejects(()=>applyManualAccess(f.env,{...row,end_ms:row.end_ms+DAY}),/manual_already_applied/);
});
test('manual access cannot bind other users or unstarted accounts; a later bank confirmation cannot double the paid period',async t=>{
 const f=fixture(t);await f.user();await f.order();
 await assert.rejects(()=>applyManualAccess(f.env,manualRecord('order1',456)),/manual_user_not_started/);
 await applyManualAccess(f.env,manualRecord('order1'));
 await f.env.DB.batch(bankStatements(f.env,'order1'));
 assert.equal(f.DB.sqlite.prepare('SELECT COUNT(*) n FROM ka_credits').get().n,1);
 assert.equal((await subscription(f.env,123)).end_ms,epoch+31*DAY);
 await f.user(456);await assert.rejects(()=>applyManualAccess(f.env,manualRecord('order1',456)),/manual_already_applied/);
});
test('bank-credited orders are reused and migration failures roll back all access changes',async t=>{
 const f=fixture(t);await f.user();const order=await f.order();await claimLink(f.env,order);
 await claimOrder(f.env,123,(await claimLink(f.env,order)).split('claim_')[1]);
 const before=(await subscription(f.env,123)).end_ms;
 assert.equal((await applyManualAccess(f.env,manualRecord('order1'))).status,'already_bank');
 assert.equal((await subscription(f.env,123)).end_ms,before);assert.equal(f.DB.sqlite.prepare('SELECT COUNT(*) n FROM ka_credits').get().n,1);
 f.DB.failBatch=true;await assert.rejects(()=>applyManualAccess(f.env,manualRecord('another')));f.DB.failBatch=false;
 assert.equal(f.DB.sqlite.prepare("SELECT COUNT(*) n FROM ka_manual_access WHERE reference='another'").get().n,0);
});
