import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { LocalD1 } from './d1.mjs';
import { challenge, checkProof, reveal, seal, forms, protectOlderOrders } from '../src/security.mjs';
import { hash } from '../src/common.mjs';

function fixture(t) {
  const DB = new LocalD1();
  t.after(()=>DB.close());
  return { DB, ORDER_TOKEN_SECRET:'testing'.repeat(8), CUSTOMER_DATA_KEY:Buffer.alloc(32,1).toString('base64') };
}

test('the actual browser check is bound to the request IP and consumed once', async t => {
  const env = fixture(t);
  const request = new Request('https://test/', {headers:{'CF-Connecting-IP':'192.0.2.1'}});
  const browser = {window:{},crypto,TextEncoder,AbortSignal,fetch:async()=>Response.json(await challenge(env,request))};
  vm.runInNewContext(readFileSync(new URL('../../js/browser-check.js',import.meta.url),'utf8'),browser);
  const proof = await browser.window.academyProof('https://test');
  await assert.rejects(checkProof(env,new Request('https://test/'),proof),/invalid_proof/);
  await checkProof(env,request,proof);
  await assert.rejects(checkProof(env,request,proof),/used_proof/);
});

test('only the matching Apps Script payload can redeem a receipt, once',async t=>{
  const env = fixture(t);
  env.SHEETS_SYNC_URL='https://script.google.com/example';
  const verify = async (receipt,digest) => {
    const request = new Request('https://test/',{method:'POST',body:JSON.stringify({receipt,digest})});
    return (await (await forms(request,env,'/api/forms/verify',{})).json()).ok;
  };
  env.FORM_FETCH = async (_,options)=>{
    const {payload,receipt}=JSON.parse(options.body);
    assert.equal(await verify(receipt,hash(payload+' ')),false);
    assert.equal(await verify(receipt,hash(payload)),true);
    assert.equal(await verify(receipt,hash(payload)),false);
    return Response.json({ok:true});
  };
  const req = new Request('https://test/',{method:'POST',body:JSON.stringify({type:'analytics'})});
  await forms(req,env,'/api/forms/analytics',{'Access-Control-Allow-Origin':'https://test'});
});

test('contacts are authenticated per order and old records are migrated once',async t=>{
  const env=fixture(t);
  const values=['Name','example@test.org','','',null];
  const encrypted=await seal(env,'one',values);
  const stored={id:'one',customer_name:encrypted,customer_email:null};
  assert.equal((await reveal(env,stored)).customer_email,values[1]);
  await assert.rejects(()=>reveal(env,{...stored,id:'two'}));
  env.DB.sqlite.exec(`INSERT INTO orders(id,idempotency_key,request_hash,access_token_hash,product_id,product_name,
    customer_name,customer_email,expected_amount,currency,created_at,updated_at)
    VALUES('one','key','hash','token','bloom-club','test','Name','example@test.org',19900,980,'today','today')`);
  const read=()=>env.DB.sqlite.prepare('SELECT * FROM orders').get();
  await protectOlderOrders(env);
  const migrated=read();
  assert.equal(migrated.customer_email,null);
  assert.equal((await reveal(env,migrated)).customer_email,values[1]);
  await protectOlderOrders(env);
  assert.equal(read().customer_name,migrated.customer_name);
});

test('Sheets treats formulas as text and rejects unverified requests and invalid recordings',()=>{
  const context={Utilities:{base64Decode:s=>Array.from(Buffer.from(s,'base64'))}};
  for (const file of ['Code','Forms']) vm.runInNewContext(readFileSync(new URL('../../apps-script/'+file+'.gs',import.meta.url),'utf8'),context);
  assert.equal(context.safeCell_(' =1'),"' =1");
  assert.throws(()=>context.verifiedForm_({type:'lead'}));
  assert.throws(()=>context.verifiedForm_({type:'lead',site:'pnmt'}));
  const cache = new Map();
  context.CacheService = {getScriptCache:()=>({get:key=>cache.get(key),put:(key,value)=>cache.set(key,value)})};
  context.LockService = {getScriptLock:()=>({waitLock(){},releaseLock(){}})};
  context.Date = {now:()=>1000};
  const event = {type:'analytics',site:'pnmt',event:'page_view',session_id:'session-123',details:{}};
  for (let i=0;i<60;i++) assert.equal(context.verifiedForm_(event).site,'pnmt');
  assert.throws(()=>context.verifiedForm_(event),/Too many events/);
  assert.throws(()=>context.voiceBlob_({audioBase64:'AAAA',audioMimeType:'audio/webm'}));
  assert.throws(()=>context.voiceBlob_({audioBase64:'A'.repeat(16777220),audioMimeType:'audio/webm'}));
});
