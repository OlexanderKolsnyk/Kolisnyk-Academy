import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
function fixture(rows) {
 const writes=[],all=[Array(20).fill(''),...rows];
 const sheet={getLastRow:()=>all.length,getRange:(row,col,height=1,width=1)=>({getValues:()=>all.slice(row-1,row-1+height).map(r=>r.slice(col-1,col-1+width)),setValue:value=>{writes.push({row,col,value});all[row-1][col-1]=value;}})};
 const c={Date,Number,SpreadsheetApp:{openById:id=>{assert.equal(id,'1KYgRHGSY1Kt1QIXqt87_RyDLj2_BONipPfyq4hnT-ww');return {getSheetByName:name=>{assert.equal(name,'Підписка');return sheet;}};}},Utilities:{getUuid:()=> 'new-reference'}};
 vm.createContext(c);vm.runInContext(readFileSync(new URL('../integrations/manual-access.gs',import.meta.url),'utf8'),c);return {c,writes};
}
function paid(reference='paid',uid=123) {const r=Array(20).fill('');r[1]=reference;r[5]=199;r[6]='Оплату підтверджено';r[7]=new Date('2026-12-10T00:00:00+02:00');r[8]=new Date('2027-01-10T00:00:00+02:00');r[18]=uid;return r;}
test('manual sheet reader accepts only confirmed rows, keeps agreed dates and requires numeric ID without reading credentials',()=>{
 const missing=paid('missing',''),unpaid=paid('unpaid');unpaid[6]='Очікує оплати';
 const f=fixture([paid(),missing,unpaid]);const result=f.c.kaGetManualAccess_();
 assert.equal(result.records.length,1);assert.equal(result.records[0].end_ms,Date.parse('2027-01-10T00:00:00+02:00'));assert.equal(result.records[0].amount,19900);
 assert(f.writes.some(x=>x.row===3&&x.col===20&&x.value.includes('Telegram ID')));assert(f.writes.every(x=>x.col===20));
});
test('duplicate payment references never grant access and stale reports cannot be assigned to another user',()=>{
 const f=fixture([paid('duplicate'),paid('duplicate'),paid('third',456)]);const result=f.c.kaGetManualAccess_();assert.equal(result.records.length,1);assert.equal(result.records[0].telegram_id,456);
 f.c.kaReportManualAccess_({reports:[{reference:'third',telegram_id:123,status:'done'}]});assert(!f.writes.some(x=>x.row===4));
});
