// Offline migration preparation: writes reviewable SQL only. Never contacts production.
// Input JSON is an array exported from the existing Participants sheet, NOT a new database.
import { readFileSync,writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
export function importSQL(users) {
 if(!Array.isArray(users))throw new Error('Expected an array of existing users');
 const q=value=>value===null?'NULL':typeof value==='number'?String(value):"'"+String(value).replaceAll("'","''")+"'";
 const flag=value=>value===true||['true','1','yes'].includes(String(value).toLowerCase());
 const timestamp=value=>{if(typeof value==='number'&&Number.isSafeInteger(value)&&value>=0)return value;if(typeof value==='string'&&!/(Z|[+-]\d\d:\d\d)$/.test(value))throw new Error('Timestamps must specify UTC/offset');const ms=Date.parse(value);if(!Number.isFinite(ms))throw new Error('Missing or invalid timestamp');return ms;};
 const statements=['-- REVIEW FIRST. Apply to the existing D1 only after backup. No deletes or table recreation.'];
 const seen=new Set();
 for(const source of users) {
  const uid=Number(source.telegram_id??source.TelegramID);
  if(!Number.isSafeInteger(uid)||uid<=0||seen.has(uid))throw new Error('Invalid or duplicate Telegram ID');seen.add(uid);
  const first=timestamp(source.first_seen),last=timestamp(source.last_seen);
  const values=[uid,String(source.username??source.Username??'').slice(0,80),String(source.name??source.Name??'').slice(0,120),source.first_source||null,source.last_source||null,first,last,
   flag(source.nmt??source.RegistrationID)?1:source.RegistrationID?1:0,flag(source.student)?1:0,flag(source.interested)?1:0,
   flag(source.marketing??source.Notifications)?1:0,flag(source.blocked)?1:0];
  statements.push(`INSERT INTO ka_users VALUES(${values.map(q).join(',')}) ON CONFLICT(telegram_id) DO UPDATE SET first_seen=MIN(ka_users.first_seen,excluded.first_seen),last_seen=MAX(ka_users.last_seen,excluded.last_seen),first_source=COALESCE(ka_users.first_source,excluded.first_source),last_source=COALESCE(excluded.last_source,ka_users.last_source),nmt=MAX(ka_users.nmt,excluded.nmt),student=MAX(ka_users.student,excluded.student),interested=MAX(ka_users.interested,excluded.interested),marketing=MIN(ka_users.marketing,excluded.marketing),blocked=MAX(ka_users.blocked,excluded.blocked);`);
  statements.push(`INSERT OR IGNORE INTO ka_subscriptions(telegram_id,updated_ms) VALUES(${uid},${last});`);
  if(source.access_until) {
   const end=timestamp(source.access_until),start=end-30*86400000;
   statements.push(`INSERT OR IGNORE INTO ka_credits(id,telegram_id,provider,transaction_id,paid_ms,duration_ms,kind,currency) SELECT 'legacy:${uid}',${uid},'admin','legacy:${uid}',${start},2592000000,'free','NONE' WHERE NOT EXISTS(SELECT 1 FROM ka_credits WHERE telegram_id=${uid});`);
  }
  if(flag(source.lifetime))statements.push(`UPDATE ka_subscriptions SET lifetime=1 WHERE telegram_id=${uid};`);
  if(flag(source.member))statements.push(`UPDATE ka_subscriptions SET member=1 WHERE telegram_id=${uid};`);
 }
 return statements.join('\n')+'\n';
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
 const [input,output]=process.argv.slice(2);if(!input||!output)throw new Error('Usage: node scripts/import-bot-users.mjs users.json reviewed-import.sql');
 writeFileSync(output,importSQL(JSON.parse(readFileSync(input,'utf8'))),'utf8');
 console.log('Reviewable migration SQL written. No database or remote service was changed.');
}
