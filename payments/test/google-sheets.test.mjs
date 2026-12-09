import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const source=readFileSync(new URL('../integrations/google-sheets.gs',import.meta.url),'utf8');
function fixture({status=200,extra={}}={}) {
 const orderId='12345678-1234-4234-8234-123456789012',syncToken='s'.repeat(43),cells=new Map();let fetched=0,opened=0;
 const data={ok:true,orderId,invoiceId:'test_invoice',productId:'bloom-club',name:'=FORMULA()',telegram:'@test_user',phone:'',email:'qa@example.invalid',amount:19900,currency:980,status:'success',paidAt:'2026-12-09T10:00:00Z',accessUntil:'2027-01-09T10:00:00Z',createdAt:'2026-12-09T09:00:00Z',updatedAt:'2026-12-09T10:00:00Z',modifiedMs:1796810400000,refund:false,...extra};
 const range=(r,c)=>({getValue:()=>cells.get(`${r},${c}`)||'',setValue(v){cells.set(`${r},${c}`,v);return this;},setValues(rows){rows.forEach((row,i)=>row.forEach((v,j)=>cells.set(`${r+i},${c+j}`,v)));return this;},getValues:()=>[Array.from({length:17},(_,j)=>cells.get(`${r},${c+j}`)||'')],setNumberFormat(){return this;},setDataValidation(){return this;},createTextFinder(){return {matchEntireCell(){return this;},findNext:()=>null};}});
 const sheet={getMaxColumns:()=>18,getRange:range,getLastRow:()=>1,setFrozenRows(){}};
 const context=vm.createContext({UrlFetchApp:{fetch(url,options){fetched++;assert.equal(url,'https://kolisnyk-payments.4vyhoda4.workers.dev/api/payments/sync/'+orderId);assert.equal(options.headers.Authorization,'Bearer '+syncToken);return {getResponseCode:()=>status,getContentText:()=>JSON.stringify(data)};}},
 SpreadsheetApp:{openById(id){opened++;assert.equal(id,'1KYgRHGSY1Kt1QIXqt87_RyDLj2_BONipPfyq4hnT-ww');return {getSheetByName:()=>sheet};},newDataValidation:()=>({requireValueInList(){return this;},setAllowInvalid(){return this;},build(){return {};}}),flush(){}},
 LockService:{getScriptLock:()=>({waitLock(){},releaseLock(){}})},ContentService:{MimeType:{JSON:'application/json'},createTextOutput(text){return {text,setMimeType(){return this;}}}}});
 vm.runInContext(source,context);
 return {run:input=>context.kaSyncMonobankPayment_(input),envelope:{orderId,syncToken,status:'success',amount:1,name:'untrusted'},cells,get fetched(){return fetched;},get opened(){return opened;}};
}
test('Apps Script accepts only authoritative Worker fields, dates and amount; escapes spreadsheet formulas',()=>{
 const f=fixture(),result=f.run(f.envelope);assert.equal(JSON.parse(result.text).ok,true);assert.equal(f.cells.get('2,6'),199);assert.equal(f.cells.get('2,3'),"'=FORMULA()");assert.equal(f.cells.get('2,7'),'Оплату підтверджено');assert.equal(f.cells.get('2,8').toISOString(),'2026-12-09T10:00:00.000Z');assert.equal(f.cells.get('2,9').toISOString(),'2027-01-09T10:00:00.000Z');
});
test('Apps Script rejects unverified credentials before opening a spreadsheet',()=>{
 const f=fixture({status:404});assert.throws(()=>f.run(f.envelope),/authentication/);assert.equal(f.opened,0);
});
test('Apps Script rejects malformed identifiers before external fetch',()=>{
 const f=fixture();assert.throws(()=>f.run({...f.envelope,orderId:'https://attacker.invalid'}),/Invalid/);assert.equal(f.fetched,0);assert.equal(f.opened,0);
});
