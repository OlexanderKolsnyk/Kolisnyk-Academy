import { HttpError, hash } from './common.mjs';
import { DAY, GRACE, stmt, one, rows, run, setting, subscription, status, allowed, enqueue, admins, audit, upsertUser } from './academy-store.mjs';
export class TelegramError extends Error {
  constructor(code,retryAfter=0) { super(`telegram_${code}`); this.code=code; this.retryAfter=retryAfter; }
}
export async function telegram(env,method,payload) {
  if(!env.BOT_TOKEN) throw new HttpError(503,'bot_not_configured');
  const delivery=env.CURRENT_UPDATE_ID!==undefined && ['sendMessage','copyMessage'].includes(method)?`update:${env.CURRENT_UPDATE_ID}:${hash(JSON.stringify({method,payload}))}`:null;
  if(delivery) {
    const old=await one(env,'SELECT * FROM ka_deliveries WHERE id=?',delivery);
    if(old?.status==='sent')return {message_id:old.message_id};
    if(old)throw new TelegramError('ambiguous');
    await run(env,"INSERT INTO ka_deliveries VALUES(?,'sending',NULL)",delivery);
  }
  let response;
  try { response=await (env.TELEGRAM_FETCH||fetch)(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`,{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),signal:AbortSignal.timeout(4000)
  }); } catch { throw new TelegramError('ambiguous'); }
  let data;
  try { data=await response.json(); } catch { throw new TelegramError('ambiguous'); }
  if(!response.ok || data.ok!==true) {
    if(delivery && response.status<500)await run(env,'DELETE FROM ka_deliveries WHERE id=?',delivery);
    throw new TelegramError(Number(data.error_code)||response.status,Number(data.parameters?.retry_after)||0);
  }
  if(delivery)await run(env,"UPDATE ka_deliveries SET status='sent',message_id=? WHERE id=?",data.result?.message_id??null,delivery);
  return data.result;
}
export const button=(text,data)=>({text,callback_data:data});
export const renewKeyboard=()=>({inline_keyboard:[[button('🌸 Моя підписка','menu_bloom')]]});
export async function send(env,uid,text,keyboard) {
  return telegram(env,'sendMessage',{chat_id:uid,text,parse_mode:'HTML',disable_web_page_preview:true,...(keyboard?{reply_markup:{inline_keyboard:keyboard}}:{})});
}
export async function channelId(env) {
  const value=await setting(env,'channel_id',env.BLOOM_CHANNEL_ID||'');
  if(!/^-100\d+$/.test(value)) throw new HttpError(503,'channel_not_configured');
  return value;
}
export async function invite(env,uid) {
  if(!allowed(await subscription(env,uid))) throw new HttpError(403,'subscription_required');
  const channel=await channelId(env), now=Date.now();
  const current=await one(env,'SELECT link FROM ka_invites WHERE telegram_id=? AND revoked=0 AND expires_ms>? ORDER BY expires_ms DESC LIMIT 1',uid,now+60000);
  if(current) return current.link;
  await telegram(env,'unbanChatMember',{chat_id:channel,user_id:uid,only_if_banned:true});
  const result=await telegram(env,'createChatInviteLink',{chat_id:channel,name:`KA ${uid}`,creates_join_request:true,expire_date:Math.floor(now/1000)+900});
  await run(env,'INSERT INTO ka_invites VALUES(?,?,?,0)',result.invite_link,uid,now+900000);
  return result.invite_link;
}
async function revokeInvites(env,uid) {
  await run(env,'UPDATE ka_invites SET revoked=1 WHERE telegram_id=? AND expires_ms<=?',uid,Date.now());
  const links=await rows(env,'SELECT link FROM ka_invites WHERE telegram_id=? AND revoked=0',uid);
  for(const row of links) {
    await telegram(env,'revokeChatInviteLink',{chat_id:await channelId(env),invite_link:row.link});
    await run(env,'UPDATE ka_invites SET revoked=1 WHERE link=?',row.link);
  }
}
export async function joinRequest(env,update) {
  if(String(update.chat.id)!==await channelId(env)) return;
  const uid=update.from.id, link=update.invite_link?.invite_link;
  const owned=link && await one(env,'SELECT * FROM ka_invites WHERE link=? AND telegram_id=? AND revoked=0 AND expires_ms>?',link,uid,Date.now());
  const member=await telegram(env,'getChatMember',{chat_id:update.chat.id,user_id:uid});
  if(['member','administrator','creator'].includes(member.status)) return;
  if(owned && allowed(await subscription(env,uid))) {
    await telegram(env,'approveChatJoinRequest',{chat_id:update.chat.id,user_id:uid});
    await run(env,'UPDATE ka_subscriptions SET member=1 WHERE telegram_id=?',uid);
    await revokeInvites(env,uid);
    await audit(env,uid,uid,'join_approved');
  } else if(env.ACCESS_ENFORCEMENT_ENABLED==='true') {
    await telegram(env,'declineChatJoinRequest',{chat_id:update.chat.id,user_id:uid});
    await audit(env,uid,uid,'join_declined');
  }
}
export async function memberUpdate(env,update) {
  if(String(update.chat.id)!==await channelId(env)) return;
  const uid=update.new_chat_member.user.id, member=['member','administrator','creator'].includes(update.new_chat_member.status);
  // Seed configured lifetime access even if this account has never started a DM.
  // Do not infer access from the user's name, username or channel role.
  if((env.LIFETIME_TELEGRAM_IDS||'').split(',').map(Number).includes(uid))await upsertUser(env,update.new_chat_member.user);
  await run(env,'UPDATE ka_subscriptions SET member=? WHERE telegram_id=?',member?1:0,uid);
  if(env.ACCESS_ENFORCEMENT_ENABLED==='true' && member && !allowed(await subscription(env,uid))) await enqueue(env,`unauthorized:${uid}:${update.date}`,uid,'access');
}
async function synchronizeAccess(env,uid) {
  // All bank/webhook/admin/cron actions run through the same Durable Object.
  // Its input gate serializes payment commits and this final read + Telegram operation.
  const sub=await subscription(env,uid);
  if(env.ACCESS_ENFORCEMENT_ENABLED!=='true' && !allowed(sub))return;
  const channel=await channelId(env);
  const member=await telegram(env,'getChatMember',{chat_id:channel,user_id:uid});
  if(['creator','administrator'].includes(member.status)) {
    if(!allowed(sub)) await enqueue(env,`admin-member:${uid}`,uid,'alert',{code:'cannot_remove_channel_admin'});
    return;
  }
  if(allowed(sub)) {
    await telegram(env,'unbanChatMember',{chat_id:channel,user_id:uid,only_if_banned:true});
    return;
  }
  // Also removes unauthorized members absent from the subscriber table.
  if(member.status!=='kicked' && member.status!=='left') {
    await telegram(env,'banChatMember',{chat_id:channel,user_id:uid});
    await run(env,'UPDATE ka_subscriptions SET member=0 WHERE telegram_id=?',uid);
    await enqueue(env,`closed:${uid}:${sub?.version??0}`,uid,'closed',{version:sub?.version??0});
    await audit(env,null,uid,'access_closed');
  }
  await revokeInvites(env,uid);
}
export async function scheduleReminders(env,now=Date.now()) {
  const offsets=JSON.parse(await setting(env,'reminder_stages','[-259200000,0,172800000,259200000]'));
  // Only the latest reached stage is scheduled after downtime. Set-based inserts avoid
  // per-subscriber network round trips and retain deduplication across cron/queue overlap.
  const statements=offsets.slice(0,-1).map((offset,stage)=>stmt(env,`INSERT OR IGNORE INTO ka_jobs(id,telegram_id,kind,payload,due_ms,created_ms)
    SELECT 'reminder:'||telegram_id||':'||version||':${stage}',telegram_id,'reminder',
      json_object('version',version,'stage',${stage}),end_ms+?,?
    FROM ka_subscriptions WHERE lifetime=0 AND end_ms IS NOT NULL AND end_ms+?<=? AND end_ms+?>?`,
    offset,now,offset,now,offsets[stage+1],now));
  if(env.ACCESS_ENFORCEMENT_ENABLED==='true')statements.push(stmt(env,`INSERT OR IGNORE INTO ka_jobs(id,telegram_id,kind,due_ms,created_ms)
    SELECT 'expire:'||telegram_id||':'||version,telegram_id,'access',?,? FROM ka_subscriptions
    WHERE lifetime=0 AND member=1 AND (end_ms IS NULL OR end_ms<=?)`,now,now,now-GRACE));
  await env.DB.batch(statements);
}
const DEFAULT_REMINDERS=[
  '🌸 До завершення оплаченого доступу залишилося 3 дні.',
  '🌸 Оплачений період завершився. Доступ зберігається ще 3 пільгові дні.',
  '🌸 До закриття доступу залишився 1 день.'
];
async function deliver(env,job) {
  const p=JSON.parse(job.payload), uid=job.telegram_id;
  if(job.kind==='access') return synchronizeAccess(env,uid);
  if(job.kind==='alert') {
    for(const admin of admins(env)) await send(env,admin,`⚠️ Bloom Club: ${p.code}. Telegram ID: <code>${uid}</code>`);
    return;
  }
  const sub=await subscription(env,uid);
  if(job.kind==='manual_access') {
    if(!allowed(sub))return;
    const member=await telegram(env,'getChatMember',{chat_id:await channelId(env),user_id:uid});
    const inside=['member','administrator','creator'].includes(member.status);
    if(inside)await run(env,'UPDATE ka_subscriptions SET member=1 WHERE telegram_id=?',uid);
    const until=sub?.lifetime?'довічний':new Intl.DateTimeFormat('uk-UA',{timeZone:'Europe/Kyiv',dateStyle:'medium',timeStyle:'short'}).format(new Date(sub.end_ms));
    return send(env,uid,`✅ Менеджер підтвердив оплату Bloom Club. Доступ: ${until}.`+(inside?' Ви вже в каналі.':' Натисніть кнопку, щоб подати персональну заявку на вступ.'),inside?renewKeyboard().inline_keyboard:[[{text:'Увійти до Bloom Club',url:await invite(env,uid)}],...renewKeyboard().inline_keyboard]);
  }
  if(job.kind==='payment') return send(env,uid,'✅ Оплату підтверджено. Підписку Bloom Club оновлено.',renewKeyboard().inline_keyboard);
  if(job.kind==='closed') {
    if(env.ACCESS_ENFORCEMENT_ENABLED!=='true')return;
    if(allowed(sub)||sub?.version!==p.version) return;
    return send(env,uid,await setting(env,'reminder_text_3','🌸 Доступ до Bloom Club закрито після завершення пільгового періоду.'),renewKeyboard().inline_keyboard);
  }
  if(job.kind==='reminder') {
    if(sub?.lifetime || sub?.version!==p.version || status(sub)==='expired') return;
    const offsets=JSON.parse(await setting(env,'reminder_stages','[-259200000,0,172800000,259200000]'));
    const latest=offsets.filter(x=>sub.end_ms+x<=Date.now()).length-1;
    if(latest!==p.stage) return;
    return send(env,uid,await setting(env,`reminder_text_${p.stage}`,DEFAULT_REMINDERS[p.stage]),renewKeyboard().inline_keyboard);
  }
  if(job.kind==='broadcast') {
    const campaign=await one(env,'SELECT * FROM ka_broadcasts WHERE id=?',p.campaign);
    const user=await one(env,'SELECT * FROM ka_users WHERE telegram_id=?',uid);
    if(campaign?.status!=='running'||!user?.marketing||user.blocked) return;
    const content=JSON.parse(campaign.payload);
    if(p.personalized) {
      const safe=String(p.text).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])).replace(/\*\*(.+?)\*\*/gs,'<b>$1</b>');
      return telegram(env,'sendMessage',{chat_id:uid,text:safe,parse_mode:'HTML'});
    }
    if(content.source_message_id) return telegram(env,'copyMessage',{chat_id:uid,from_chat_id:campaign.actor,message_id:content.source_message_id,...(content.keyboard?{reply_markup:{inline_keyboard:content.keyboard}}:{})});
    return telegram(env,'sendMessage',{chat_id:uid,text:content.text.replaceAll('{name}',user.name).replaceAll('{telegram_id}',String(uid)),...(content.keyboard?{reply_markup:{inline_keyboard:content.keyboard}}:{})});
  }
}
export async function processAcademyJobs(env) {
  // Mutating channel operations are safely retryable. Ambiguous message sends are held
  // for review because Bot API has no idempotency key for sendMessage/copyMessage.
  const jobs=await rows(env,`SELECT * FROM ka_jobs WHERE status IN('pending','retry','sending') AND due_ms<=?
    AND (lease_ms IS NULL OR lease_ms<?) ORDER BY CASE kind WHEN 'access' THEN 0 ELSE 1 END,due_ms LIMIT 1`,Date.now(),Date.now());
  for(const job of jobs) {
    if(job.status==='sending' && job.kind!=='access') {
      await run(env,"UPDATE ka_jobs SET status='uncertain',last_error='interrupted_send' WHERE id=?",job.id);
      await audit(env,null,job.telegram_id,'delivery_uncertain',{job:job.id});
      continue;
    }
    const claim=await one(env,`UPDATE ka_jobs SET status='sending',lease_ms=?,attempts=attempts+1
      WHERE id=? AND (lease_ms IS NULL OR lease_ms<?) RETURNING id`,Date.now()+60000,job.id,Date.now());
    if(!claim) continue;
    try {
      await deliver(env,job);
      await run(env,"UPDATE ka_jobs SET status='done',lease_ms=NULL,last_error=NULL WHERE id=?",job.id);
    } catch(error) {
      const messageJob=job.kind!=='access', ambiguous=!(error instanceof TelegramError) || error.code==='ambiguous' || Number(error.code)>=500;
      const blocked=messageJob && error.code===403;
      if(blocked) await run(env,'UPDATE ka_users SET blocked=1 WHERE telegram_id=?',job.telegram_id);
      const state=blocked?'blocked':messageJob&&ambiguous?'uncertain':job.attempts>=7?'failed':'retry';
      await run(env,'UPDATE ka_jobs SET status=?,lease_ms=NULL,last_error=?,due_ms=? WHERE id=?',state,error instanceof HttpError?error.code:`telegram_${error.code||'network'}`,
        Date.now()+Math.max((error.retryAfter||0)*1000,Math.min(DAY,1000*2**(job.attempts+1))),job.id);
      if(['uncertain','failed'].includes(state)) {
        await audit(env,null,job.telegram_id,state,{job:job.id});
        if(job.kind!=='alert')await enqueue(env,`job-alert:${job.id}`,job.telegram_id,'alert',{code:`${state}:${job.kind}`});
      }
    }
  }
  await run(env,`UPDATE ka_broadcasts SET status='done' WHERE status='running' AND NOT EXISTS(
    SELECT 1 FROM ka_jobs WHERE kind='broadcast' AND json_extract(payload,'$.campaign')=ka_broadcasts.id AND status IN('pending','retry','sending'))`);
}
export const segments={
  all:'1',nmt:'u.nmt=1',students:'u.student=1',active:'s.lifetime=0 AND s.end_ms> :now',
  grace:'s.lifetime=0 AND s.end_ms<= :now AND s.end_ms> :cutoff',
  expired:'s.lifetime=0 AND s.end_ms<= :cutoff',lifetime:'s.lifetime=1',
  interested:'u.interested=1 AND NOT EXISTS(SELECT 1 FROM ka_credits c WHERE c.telegram_id=u.telegram_id AND c.kind=\'payment\')'
};
export function segmentCondition(segment) {
  let condition=segments[segment], args=[];
  if(segment.startsWith('source:')) { condition='(u.first_source=? OR u.last_source=?)';args=[segment.slice(7),segment.slice(7)]; }
  if(!condition) throw new HttpError(400,'unknown_segment');
  // Named placeholders are expanded to numbered literals from trusted timestamps only.
  condition=condition.replaceAll(':now',String(Date.now())).replaceAll(':cutoff',String(Date.now()-GRACE));
  return {condition,args};
}
export async function recipients(env,segment) {
  const {condition,args}=segmentCondition(segment);
  return rows(env,`SELECT u.telegram_id FROM ka_users u LEFT JOIN ka_subscriptions s ON s.telegram_id=u.telegram_id WHERE u.marketing=1 AND u.blocked=0 AND (${condition})`,...args);
}
export async function launchSegment(env,campaign,segment,due) {
  const {condition,args}=segmentCondition(segment);
  await env.DB.batch([
    stmt(env,`INSERT OR IGNORE INTO ka_jobs(id,telegram_id,kind,payload,due_ms,status,created_ms)
      SELECT 'broadcast:'||?||':'||u.telegram_id,u.telegram_id,'broadcast',json_object('campaign',?),?,'pending',?
      FROM ka_users u LEFT JOIN ka_subscriptions s ON s.telegram_id=u.telegram_id
      WHERE u.marketing=1 AND u.blocked=0 AND (${condition})
       AND EXISTS(SELECT 1 FROM ka_broadcasts WHERE id=? AND status='preparing')`,campaign,campaign,due,Date.now(),...args,campaign),
    stmt(env,"UPDATE ka_broadcasts SET status='running' WHERE id=? AND status='preparing'",campaign)
  ]);
}
export async function prepareManualJobs(env,campaign,items) {
  for(let i=0;i<items.length;i+=100) {
    const chunk=JSON.stringify(items.slice(i,i+100)),now=Date.now();
    await env.DB.batch([
      stmt(env,`INSERT OR IGNORE INTO ka_users(telegram_id,first_seen,last_seen)
       SELECT json_extract(value,'$.uid'),?,? FROM json_each(?)`,now,now,chunk),
      stmt(env,`INSERT OR IGNORE INTO ka_subscriptions(telegram_id,updated_ms)
       SELECT json_extract(value,'$.uid'),? FROM json_each(?)`,now,chunk),
      stmt(env,`INSERT OR IGNORE INTO ka_jobs(id,telegram_id,kind,payload,due_ms,status,created_ms)
       SELECT 'broadcast:'||?||':'||json_extract(value,'$.uid'),json_extract(value,'$.uid'),'broadcast',
        json_object('campaign',?,'text',json_extract(value,'$.text'),'personalized',json_extract(value,'$.personalized')),?,'draft',? FROM json_each(?)`,campaign,campaign,now,now,chunk)
    ]);
  }
}
