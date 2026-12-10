import { randomUUID } from 'node:crypto';
import { HttpError } from './common.mjs';
import { DAY,GRACE,one,rows,run,stmt,id,requireAdmin,subscription,status,audit,addCredit,setLifetime } from './academy-store.mjs';
import { recipients,button as b,send,launchSegment } from './academy-jobs.mjs';
import { escape as e,back,show } from './academy-nmt.mjs';
export async function analytics(env,days=30) {
  const now=Date.now(), since=now-days*DAY;
  const users=await one(env,'SELECT COUNT(*) total,SUM(first_seen>=?) new_users FROM ka_users',since);
  const subs=await one(env,`SELECT
    SUM(lifetime=1) lifetime,SUM(lifetime=0 AND end_ms>?) active,
    SUM(lifetime=0 AND end_ms<=? AND end_ms>?) grace,
    SUM(lifetime=0 AND end_ms<=?) expired,
    SUM(lifetime=0 AND end_ms>? AND end_ms<=?) forecast_due_30d,
    SUM(lifetime=0 AND end_ms>? AND EXISTS(SELECT 1 FROM ka_credits c WHERE c.telegram_id=s.telegram_id AND kind='payment' AND refunded=0)) active_paid
    FROM ka_subscriptions s`,now,now,now-GRACE,now-GRACE,now,now+30*DAY,now);
  const payments=await one(env,`SELECT COUNT(*) n,COUNT(DISTINCT telegram_id) customers,
    SUM(NOT EXISTS(SELECT 1 FROM ka_credits old WHERE old.telegram_id=c.telegram_id AND old.kind='payment' AND (old.paid_ms<c.paid_ms OR (old.paid_ms=c.paid_ms AND old.id<c.id)))) first_payments
    FROM ka_credits c WHERE kind='payment' AND paid_ms>=?`,since);
  const conversion=await one(env,`SELECT COUNT(*) nmt,SUM(EXISTS(SELECT 1 FROM ka_credits c WHERE c.telegram_id=u.telegram_id AND c.kind='payment' AND c.refunded=0)) buyers FROM ka_users u WHERE nmt=1`);
  const turnover=await rows(env,`SELECT 'UAH' currency,SUM(CASE WHEN p.status IN('success','reversed') THEN p.amount ELSE 0 END) gross,
    SUM(CASE WHEN p.status='reversed' THEN p.amount WHEN p.status='success' THEN p.amount-COALESCE(p.final_amount,p.amount) ELSE 0 END) refunds,
    COUNT(DISTINCT CASE WHEN o.paid_at IS NOT NULL THEN COALESCE(CAST(l.telegram_id AS TEXT),o.id) END) customers
    FROM orders o JOIN payments p ON p.order_id=o.id LEFT JOIN ka_order_links l ON l.order_id=o.id
    WHERE o.product_id='bloom-club' AND o.paid_at>=?`,new Date(since).toISOString());
  const renewal=await one(env,`WITH cohort AS (
    SELECT telegram_id,paid_ms,effective_end_ms,LEAD(paid_ms) OVER(PARTITION BY telegram_id ORDER BY paid_ms,id) next_paid
    FROM ka_credit_periods WHERE kind='payment'
  ) SELECT COUNT(*) due,SUM(next_paid IS NOT NULL AND next_paid<effective_end_ms+?) renewed
   FROM cohort WHERE effective_end_ms>=? AND effective_end_ms+?<=?`,GRACE,since,GRACE,now);
  const tenure=await one(env,`SELECT AVG(days) avg_days FROM (SELECT telegram_id,SUM(duration_ms)/86400000.0 days FROM ka_credits WHERE refunded=0 AND kind IN('payment','free') GROUP BY telegram_id)`);
  const sources=await rows(env,'SELECT COALESCE(first_source,\'direct\') source,COUNT(*) users FROM ka_users GROUP BY first_source ORDER BY users DESC LIMIT 20');
  return {periodDays:days,users,subscriptions:subs,payments:{...payments,repeat_payments:payments.n-(payments.first_payments||0)},turnover:turnover.map(t=>({...t,net:(t.gross||0)-(t.refunds||0),revenue_per_customer:t.customers?((t.gross||0)-(t.refunds||0))/t.customers:null})),
    renewal:{...renewal,renewal_rate:renewal.due?(renewal.renewed||0)/renewal.due:null,churn_rate:renewal.due?1-(renewal.renewed||0)/renewal.due:null},
    avg_paid_and_free_days:tenure.avg_days,nmt_conversion:conversion.nmt?(conversion.buyers||0)/conversion.nmt:null,sources};
}
const HELP=`⚙️ <b>Управління ботом</b>
<code>/ka user ID</code> — профіль
<code>/ka search ім’я</code> — пошук
<code>/ka days ID кількість</code> — додати/списати дні
<code>/ka free ID кількість</code> — безкоштовний доступ
<code>/ka lifetime ID on|off</code>
<code>/ka student ID on|off</code>
<code>/ka price копійки</code> — ціна на сайті
<code>/ka channel -100…</code>
<code>/ka reminder JSON</code> — зміщення від завершення, мс
<code>/ka text номер текст</code> — текст нагадування (0–3)
<code>/ka nmt КЛЮЧ значення</code> — параметри НМТ
<code>/ka broadcast сегмент now|ISO текст</code>
Медіа: дайте відповідь цією командою на фото, відео чи документ.
Персоналізація тексту: {name}, {telegram_id}.
Сегменти: all, nmt, students, active, grace, expired, lifetime, interested, source:джерело.
<code>/ka stats</code> · <code>/ka errors</code> · <code>/ka audit</code>
<code>/ka campaigns</code> · <code>/ka stop ID</code>
<code>/ka export users|payments|audit</code> — експорт даних
<code>/channelid</code> — ID з пересланого допису.
Зміни та запуск розсилок потребують підтвердження.`;
export async function adminHome(env,c) {
  requireAdmin(env,c.uid);
  return show(env,c,HELP,[[b('📊 Аналітика','ka_stats')],[b('⚠️ Помилки','ka_errors')],[b('📣 Розсилки','ka_campaigns')],...back('home')]);
}
async function draft(env,c,action,payload,preview) {
  const key=randomUUID();
  await run(env,'INSERT INTO ka_drafts VALUES(?,?,?,?,?,0)',key,c.uid,action,JSON.stringify(payload),Date.now()+900000);
  return show(env,c,`Підтвердьте операцію:\n${e(preview)}`,[[b('✅ Підтвердити',`ka_confirm:${key}`)],[b('Скасувати',`ka_cancel:${key}`)]]);
}
async function applyDraft(env,c,key) {
  requireAdmin(env,c.uid);
  const d=await one(env,'SELECT * FROM ka_drafts WHERE id=? AND actor=?',key,c.uid);
  if(!d||d.expires_ms<Date.now())throw new HttpError(400,'confirmation_expired');
  if(d.confirmed===2)return show(env,c,'Операцію вже виконано.',back('academy_admin'));
  const p=JSON.parse(d.payload);
  await run(env,'UPDATE ka_drafts SET confirmed=1 WHERE id=?',key);
  if(d.action==='days'||d.action==='free') await addCredit(env,{uid:p.uid,key,days:p.days,actor:c.uid,kind:d.action==='free'?'free':'adjust'});
  else if(d.action==='lifetime') {
    if(!await subscription(env,p.uid))throw new HttpError(404,'user_not_started');
    await setLifetime(env,p.uid,p.enabled,c.uid,key);
  } else if(d.action==='student') {
    if(!await subscription(env,p.uid))throw new HttpError(404,'user_not_started');
    await run(env,'UPDATE ka_users SET student=? WHERE telegram_id=?',p.enabled?1:0,p.uid);
  }
  else if(d.action==='price')await run(env,"UPDATE products SET amount=? WHERE id='bloom-club'",p.amount);
  else if(d.action==='setting') await run(env,'INSERT INTO ka_settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',p.key,p.value);
  else if(d.action==='stop') await run(env,"UPDATE ka_broadcasts SET status='stopped' WHERE id=?",p.campaign);
  else if(d.action==='broadcast') {
    await run(env,`INSERT OR IGNORE INTO ka_broadcasts VALUES(?,?,?,?,?,'preparing',?)`,key,c.uid,p.segment,JSON.stringify(p.content),p.due,Date.now());
    await launchSegment(env,key,p.segment,p.due);
  }
  await audit(env,c.uid,p.uid??null,d.action,{draft:key});
  await run(env,'UPDATE ka_drafts SET confirmed=2 WHERE id=?',key);
  return show(env,c,'✅ Операцію виконано.',back('academy_admin'));
}
async function exportUsers(env,c,type='users') {
  const options={
    users:{sql:'SELECT u.*,s.end_ms,s.lifetime FROM ka_users u LEFT JOIN ka_subscriptions s USING(telegram_id) ORDER BY telegram_id',keys:['telegram_id','name','username','nmt','student','interested','marketing','blocked','first_source','last_source','end_ms','lifetime']},
    payments:{sql:'SELECT provider,transaction_id,telegram_id,paid_ms,amount,currency,refunded,kind FROM ka_credits ORDER BY paid_ms',keys:['provider','transaction_id','telegram_id','paid_ms','amount','currency','refunded','kind']},
    audit:{sql:'SELECT actor,target,action,detail,created_ms FROM ka_audit ORDER BY created_ms',keys:['actor','target','action','detail','created_ms']}
  };
  const option=options[type];if(!option)throw new HttpError(400,'unknown_export_type');
  const users=await rows(env,option.sql+' LIMIT 10001');
  if(users.length>10000)throw new HttpError(400,'use_owner_d1_export_for_large_dataset');
  const keys=option.keys;
  const cell=value=>'"'+String(value??'').replace(/^[=+@-]/,"'$&").replaceAll('"','""')+'"';
  const csv='\uFEFF'+[keys.join(','),...users.map(u=>keys.map(k=>cell(u[k])).join(','))].join('\r\n');
  const form=new FormData();form.set('chat_id',String(c.uid));form.set('document',new Blob([csv],{type:'text/csv;charset=utf-8'}),`academy-${type}.csv`);
  const response=await (env.TELEGRAM_FETCH||fetch)(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendDocument`,{method:'POST',body:form,signal:AbortSignal.timeout(8000)});
  if(!response.ok)throw new HttpError(503,'export_failed');
  await audit(env,c.uid,null,`export_${type}`,{count:users.length,limit:10000});
}
export async function adminAction(env,c,action,message={}) {
  requireAdmin(env,c.uid);
  if(action.startsWith('ka_confirm:'))return applyDraft(env,c,action.slice(11));
  if(action.startsWith('ka_cancel:')) {
    await run(env,'DELETE FROM ka_drafts WHERE id=? AND actor=? AND confirmed=0',action.slice(10),c.uid);
    return show(env,c,'Скасовано.',back('academy_admin'));
  }
  const input=(message.text||'').replace(/^\/ka(?:@\w+)?\s*/,'');
  const [cmd,...parts]=input.split(/\s+/), arg=parts.join(' ');
  const command=action==='ka_command'?cmd:action.replace(/^ka_/,'');
  if(command==='stats')return show(env,c,`📊 Аналітика за 30 днів\n<pre>${e(JSON.stringify(await analytics(env),null,2))}</pre>`.slice(0,4000),back('academy_admin'));
  if(command==='errors')return show(env,c,`⚠️ Операції, що потребують уваги\n<pre>${e(JSON.stringify(await rows(env,"SELECT id,telegram_id,kind,status,last_error FROM ka_jobs WHERE status IN('failed','uncertain','retry') ORDER BY created_ms DESC LIMIT 10"),null,2))}</pre>`.slice(0,4000),back('academy_admin'));
  if(command==='audit')return show(env,c,`<pre>${e(JSON.stringify(await rows(env,'SELECT actor,target,action,created_ms FROM ka_audit ORDER BY created_ms DESC LIMIT 20'),null,2))}</pre>`,back('academy_admin'));
  if(command==='campaigns')return show(env,c,`<pre>${e(JSON.stringify(await rows(env,`SELECT b.id,b.segment,b.status,COUNT(j.id) total,SUM(j.status='done') done,SUM(j.status='blocked') blocked,SUM(j.status IN('failed','uncertain')) review FROM ka_broadcasts b LEFT JOIN ka_jobs j ON json_extract(j.payload,'$.campaign')=b.id GROUP BY b.id ORDER BY b.created_ms DESC LIMIT 10`),null,2))}</pre>`.slice(0,4000),back('academy_admin'));
  if(command==='export')return exportUsers(env,c,arg||'users');
  if(command==='search')return show(env,c,`<pre>${e(JSON.stringify(await rows(env,"SELECT telegram_id,name,username FROM ka_users WHERE name LIKE ? OR username LIKE ? LIMIT 20",`%${arg}%`,`%${arg}%`),null,2))}</pre>`.slice(0,4000),back('academy_admin'));
  if(command==='user') {
    const uid=id(parts[0]);
    return show(env,c,`<pre>${e(JSON.stringify({user:await one(env,'SELECT * FROM ka_users WHERE telegram_id=?',uid),subscription:await subscription(env,uid),transactions:await rows(env,'SELECT provider,paid_ms,amount,currency,refunded FROM ka_credits WHERE telegram_id=? ORDER BY paid_ms DESC LIMIT 10',uid)},null,2))}</pre>`.slice(0,4000),back('academy_admin'));
  }
  if(command==='days'||command==='free') {
    const uid=id(parts[0]), days=Number(parts[1]);
    if(!Number.isSafeInteger(days)||!days||Math.abs(days)>36500||(command==='free'&&days<0))throw new HttpError(400,'invalid_days');
    return draft(env,c,command,{uid,days},`${command}: ${days} днів для Telegram ID ${uid}`);
  }
  if(command==='lifetime'||command==='student') {
    const uid=id(parts[0]);if(!['on','off'].includes(parts[1]))throw new HttpError(400,'use_on_off');
    return draft(env,c,command,{uid,enabled:parts[1]==='on'},`${command} ${uid}: ${parts[1]}`);
  }
  if(command==='price') {
    const amount=Number(parts[0]);if(!Number.isSafeInteger(amount)||amount<100||amount>100000000)throw new HttpError(400,'invalid_price');
    return draft(env,c,'price',{amount},`Ціна на сайті: ${amount/100} грн за 30 днів`);
  }
  if(command==='channel') {
    if(!/^-100\d+$/.test(arg))throw new HttpError(400,'invalid_channel_id');
    return draft(env,c,'setting',{key:'channel_id',value:arg},`Канал Bloom Club: ${arg}`);
  }
  if(command==='reminder') {
    let offsets;try{offsets=JSON.parse(arg);}catch{throw new HttpError(400,'invalid_schedule');}
    if(!Array.isArray(offsets)||offsets.length!==4||offsets.some((x,i)=>!Number.isSafeInteger(x)||x< -30*DAY||x>GRACE||(i>0&&x<=offsets[i-1]))||offsets[3]!==GRACE)throw new HttpError(400,'invalid_schedule');
    return draft(env,c,'setting',{key:'reminder_stages',value:JSON.stringify(offsets)},`Графік нагадувань (мс): ${JSON.stringify(offsets)}`);
  }
  if(command==='text') {
    const stage=Number(parts.shift()), text=parts.join(' ');
    if(!Number.isInteger(stage)||stage<0||stage>3||!text||text.length>2000)throw new HttpError(400,'invalid_reminder_text');
    return draft(env,c,'setting',{key:`reminder_text_${stage}`,value:e(text)},`Текст нагадування ${stage}: ${text}`);
  }
  if(command==='nmt') {
    const key=parts.shift(),value=parts.join(' ');
    const textKeys=['SCHEDULE','HOW_IT_WORKS','FAQ','TASK_REVIEW'];
    const allowedKeys=['REGISTRATION_URL','REGISTRATION_OPENS_AT','REGISTRATION_CLOSES_AT','NEXT_TEST_INFO','TEST_URL','TASK_REVIEW_URL',...textKeys];
    if(!allowedKeys.includes(key)||!value||value.length>2000)throw new HttpError(400,'invalid_nmt_setting');
    if(key.endsWith('_AT')&&!Number.isFinite(Date.parse(value)))throw new HttpError(400,'invalid_date');
    if(key.endsWith('_URL')&&!/^https:\/\//.test(value))throw new HttpError(400,'https_required');
    return draft(env,c,'setting',{key:`nmt_${textKeys.includes(key)?'text_':''}${key}`,value},`НМТ ${key}: ${value}`);
  }
  if(command==='stop')return draft(env,c,'stop',{campaign:arg},`Зупинити розсилку ${arg}`);
  if(command==='broadcast') {
    const segment=parts.shift()||'',date=parts.shift(),due=date==='now'?Date.now():Date.parse(date);
    if(!Number.isFinite(due)||due<Date.now()-60000)throw new HttpError(400,'invalid_schedule_date');
    const content=message.reply_to_message?{source_message_id:message.reply_to_message.message_id,keyboard:message.reply_to_message.reply_markup?.inline_keyboard}:{text:parts.join(' ')};
    if(!content.source_message_id&&(!content.text||content.text.length>4000))throw new HttpError(400,'broadcast_content_required');
    const audience=await recipients(env,segment);
    if(content.source_message_id)await (await import('./academy-jobs.mjs')).telegram(env,'copyMessage',{chat_id:c.uid,from_chat_id:c.uid,message_id:content.source_message_id});
    else await send(env,c.uid,`Попередній перегляд:\n${e(content.text)}`);
    return draft(env,c,'broadcast',{segment,due,content},`Розсилка: ${segment}, отримувачів: ${audience.length}, ${new Date(due).toISOString()} UTC`);
  }
  return adminHome(env,c);
}
