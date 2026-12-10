import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
function fixture() {
 const headers=['Timestamp','AttemptID','RegistrationID','Subject','QuestionNumber','Points','ServerReceivedAt'];
 let data=[],participant={RegistrationID:'owner'},cache={};
 const sheet={getLastRow:()=>data.length+1,getLastColumn:()=>headers.length,getRange:(r,c,n=1,m=1)=>({getValues:()=>Array.from({length:n},(_,i)=>[headers,...data][r+i-1].slice(c-1,c-1+m)),createTextFinder:value=>({matchEntireCell:()=>({findAll:()=>data.flatMap((row,i)=>String(row[c-1])===value?[{getRow:()=>i+2}]:[])})})})};
 const context={getParticipantByTelegramId:uid=>uid===123?participant:null,resolveSourceForParticipant:p=>p,getSourceSheet:()=>({getParent:()=>({getSheetByName:()=>sheet})}),credentialDigestHex_:s=>createHash('sha256').update(s).digest('hex'),CacheService:{getScriptCache:()=>({get:k=>cache[k],put:(k,v)=>{cache[k]=v;}})},Utilities:{formatDate:d=>d.toISOString().slice(0,10)}};
 vm.createContext(context);vm.runInContext(readFileSync(new URL('../integrations/nmt-history.gs',import.meta.url),'utf8'),context);
 const attempt=(version,date,owner='owner',fourth='english')=>Object.entries({ukrainian:30,math:22,history:30,[fourth]:fourth==='biology'?29:32}).flatMap(([subject,count])=>Array.from({length:count},(_,i)=>[date,`${version}:${owner}:submission`,owner,subject,i+1,i<3?1:0,date]));
 return {context,attempt,set data(value){data=value;cache={};}};
}
test('NMT history returns both actual exam dates and only the authenticated participant attempts',()=>{
 const f=fixture();f.data=[...f.attempt('pnmt-2026-12-05','2026-12-06T01:00:00Z'),...f.attempt('pnmt-2026-10-30','2026-10-31T10:00:00Z'),...f.attempt('pnmt-2026-12-05','2026-12-05T10:00:00Z','someone_else')];
 const result=JSON.parse(JSON.stringify(f.context.getResultsHistoryByTelegramId(123)));
 assert.deepEqual(result.map(x=>x.exam_date),['2026-10-31','2026-12-05']);assert.equal(result[0].ukr,3);
 assert.equal(f.context.getResultsHistoryByTelegramId(456).length,0);
});
test('NMT history preserves biology selection and refuses incomplete or duplicate answers',()=>{
 const f=fixture();const all=f.attempt('pnmt-2026-12-05','2026-12-05T10:00:00Z','owner','biology');f.data=all;
 let result=f.context.getResultsHistoryByTelegramId(123);assert.equal(result[0].biology,3);assert.equal(result[0].english,'');
 f.data=all.slice(1);assert.throws(()=>f.context.getResultsHistoryByTelegramId(123),/не повністю/);
 f.data=[...all,all[0]];assert.throws(()=>f.context.getResultsHistoryByTelegramId(123),/потребують перевірки/);
});
