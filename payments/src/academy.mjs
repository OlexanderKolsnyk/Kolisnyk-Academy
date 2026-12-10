import { randomUUID } from 'node:crypto';
import { HttpError, json, readBytes, parseJSON, safeEqual } from './common.mjs';
import { DAY,GRACE,stmt,one,rows,run,upsertUser,isAdmin,subscription,status,claimOrder,audit,setting } from './academy-store.mjs';
import { telegram,send,button as b,invite,joinRequest,memberUpdate,scheduleReminders,processAcademyJobs,TelegramError,prepareManualJobs } from './academy-jobs.mjs';
import { apps,show,session,setSession,clearSession,handleNmt,handleLinkMessage,escape as e,back,url } from './academy-nmt.mjs';
import { adminHome,adminAction } from './academy-admin.mjs';
export const menu=(env,uid)=>[
  [b('🌸 Bloom Club by KA','menu_bloom')],[b('📝 Пробне НМТ','menu_test')],
  [b('📊 Мої результати пробних НМТ','menu_results')],[b('🎓 Навчання в Kolisnyk Academy','menu_prep')],
  [b('💬 Підтримка','menu_help')],[b('🔔 Сповіщення','menu_settings')],
  ...(isAdmin(env,uid)?[[b('⚙️ Управління ботом','academy_admin')]]:[])
];
const dates=value=>value?new Intl.DateTimeFormat('uk-UA',{timeZone:'Europe/Kyiv',dateStyle:'medium',timeStyle:'short'}).format(new Date(value)):'—';
const labels={active:'Активна',grace_period:'Пільговий період',expired:'Завершена',lifetime:'Довічний доступ',inactive:'Не активована'};
export async function bloom(env,c) {
  await run(env,'UPDATE ka_users SET interested=1 WHERE telegram_id=?',c.uid);
  const sub=await subscription(env,c.uid),state=status(sub);
  const remaining=sub?.end_ms?Math.max(0,(state==='grace_period'?sub.end_ms+GRACE:sub.end_ms)-Date.now()):0;
  const text=`🌸 <b>Bloom Club by KA</b>\nСтатус: <b>${labels[state]}</b>`+
    (state==='lifetime'?'':`\nОплачено до: ${dates(sub?.end_ms)}\nДоступ до: ${dates(sub?.end_ms?sub.end_ms+GRACE:null)}\nЗалишилося: ${Math.floor(remaining/DAY)} дн. ${Math.floor(remaining%DAY/3600000)} год.`);
  // User explicitly declined Stars. No bank checkout or renewal invoice is exposed in Telegram.
  const info=env.BLOOM_INFO_URL||'https://olexanderkolsnyk.github.io/Kolisnyk-Academy/';
  return show(env,c,text,[...(['active','grace_period','lifetime'].includes(state)?[[b('🔑 Увійти до каналу','bloom_join')]]:[]),
    [b('🧾 Історія оплат','bloom_history')],[url('🌐 Сайт Kolisnyk Academy',info)],[b('💬 Питання оплати','paysupport')],...back('home')]);
}
async function broadcastCompatibility(env,c,message,state,command) {
  // Preserve the existing /broadcast and /personalized workflows with durable jobs.
  if(!isAdmin(env,c.uid))throw new HttpError(403,'admin_only');
  if(['/stop','/personalized_stop'].includes(command)) {
    await run(env,"UPDATE ka_broadcasts SET status='stopped' WHERE actor=? AND status='running'",c.uid);
    await clearSession(env,c.uid);return send(env,c.uid,'⛔ Розсилку зупинено.');
  }
  if(command==='/broadcast') {
    await setSession(env,c.uid,{step:'broadcast_recipients'});
    return send(env,c.uid,'📣 Надішліть Telegram ID отримувачів через пробіл, кому або з нового рядка.');
  }
  if(command==='/personalized') {
    const data=await apps(env,'get_personalized_broadcast',{count_only:false});
    const unique=new Map();
    for(const item of data.recipients||data.items||[]) {
      const uid=Number(item.telegram_id),text=String(item.message||'').trim();
      const validFlag=value=>value===undefined||value===null||['true','1','yes'].includes(String(value).trim().toLowerCase());
      if(!Number.isSafeInteger(uid)||uid<=0||!text||!validFlag(item.notifications)||!validFlag(item.bot_started))continue;
      if(!unique.has(uid))unique.set(uid,{uid,text});
    }
    if(!unique.size)return send(env,c.uid,'Немає готових персоналізованих повідомлень.');
    const campaign=randomUUID();
    await run(env,`INSERT INTO ka_broadcasts VALUES(?,?,?,'{}',?,'draft',?)`,campaign,c.uid,'personalized',Date.now(),Date.now());
    await prepareManualJobs(env,campaign,[...unique.values()].map(item=>({...item,personalized:true})));
    await setSession(env,c.uid,{step:'broadcast_ready',campaign});
    return send(env,c.uid,`👤 Готових повідомлень: ${unique.size}.\n/personalized_send — підтвердити запуск; /cancel — скасувати.`);
  }
  if(state?.step==='broadcast_recipients') {
    const parts=(message.text||'').split(/[\s,;]+/).filter(Boolean);
    const ids=[...new Set(parts.map(Number))];
    if(!ids.length||ids.some(n=>!Number.isSafeInteger(n)||n<=0))return send(env,c.uid,'Використовуйте лише додатні числові Telegram ID.');
    await setSession(env,c.uid,{step:'broadcast_content',ids});
    return send(env,c.uid,`Отримувачів: ${ids.length}. Надішліть повідомлення, фото, відео або документ для розсилки.`);
  }
  if(state?.step==='broadcast_content') {
    const campaign=randomUUID(),content={source_message_id:message.message_id,keyboard:message.reply_markup?.inline_keyboard};
    await run(env,`INSERT INTO ka_broadcasts VALUES(?,?,?,?,?,'draft',?)`,campaign,c.uid,'manual',JSON.stringify(content),Date.now(),Date.now());
    await prepareManualJobs(env,campaign,state.ids.map(uid=>({uid})));
    await telegram(env,'copyMessage',{chat_id:c.uid,from_chat_id:c.uid,message_id:message.message_id});
    await setSession(env,c.uid,{step:'broadcast_ready',campaign});
    return send(env,c.uid,'Попередній перегляд вище.\n/send — підтвердити; /change — замінити; /back — список ID; /cancel — скасувати.');
  }
  if(state?.step==='broadcast_ready'&&['/send','/personalized_send'].includes(command)) {
    await env.DB.batch([
      stmt(env,"UPDATE ka_broadcasts SET status='running' WHERE id=? AND actor=? AND status='draft'",state.campaign,c.uid),
      stmt(env,"UPDATE ka_jobs SET status='pending' WHERE status='draft' AND json_extract(payload,'$.campaign')=?",state.campaign)
    ]);
    await audit(env,c.uid,null,'broadcast_launch',{campaign:state.campaign});
    await clearSession(env,c.uid);
    return send(env,c.uid,'✅ Розсилку поставлено в чергу. Статистика: /ka campaigns.');
  }
  if(state?.step==='broadcast_ready'&&command==='/change') {
    const ids=(await rows(env,"SELECT telegram_id FROM ka_jobs WHERE json_extract(payload,'$.campaign')=?",state.campaign)).map(x=>x.telegram_id);
    await run(env,"UPDATE ka_broadcasts SET status='stopped' WHERE id=?",state.campaign);
    await setSession(env,c.uid,{step:'broadcast_content',ids});return send(env,c.uid,'Надішліть нове повідомлення.');
  }
  if(command==='/back') { await setSession(env,c.uid,{step:'broadcast_recipients'});return send(env,c.uid,'Надішліть список Telegram ID.'); }
  return send(env,c.uid,'Розсилка очікує підтвердження: /send або /cancel.');
}
export function ignorePublicConversation(update) {
  for(const key of ['message','edited_message','channel_post','edited_channel_post']) {
    if(update[key])return update[key].chat?.type!=='private';
  }
  if(update.callback_query)return update.callback_query.message?.chat?.type!=='private';
  return false;
}
export async function processTelegramUpdate(env,update) {
  if(ignorePublicConversation(update))return;
  if(update.my_chat_member) {
    const change=update.my_chat_member;
    if(change.chat.type==='private')await run(env,'UPDATE ka_users SET blocked=? WHERE telegram_id=?',change.new_chat_member.status==='kicked'?1:0,change.chat.id);
    else if(change.chat.type==='channel')await audit(env,null,change.chat.id,'channel_seen',{title:change.chat.title||''});
    return;
  }
  if(update.chat_join_request)return joinRequest(env,update.chat_join_request);
  if(update.chat_member)return memberUpdate(env,update.chat_member);
  const callback=update.callback_query,message=callback?.message||update.message,user=callback?.from||message?.from;
  if(!message||!user||message.chat.type!=='private')return;
  const uid=user.id,text=(message.text||'').trim(),command=text.split(/\s/)[0].split('@')[0];
  const source=command==='/start'?text.split(/\s+/)[1]:null;
  await upsertUser(env,user,source?.startsWith('claim_')?null:source);
  const c={uid,message_id:callback?message.message_id:null,update_id:update.update_id};
  let action=(callback?.data||'').trim();
  await audit(env,uid,uid,'user_activity',{update_id:update.update_id,action:callback?action.slice(0,64):/^\/[a-zA-Z_]+$/.test(command)?command:'message'});
  if(callback) {
    try{await telegram(env,'answerCallbackQuery',{callback_query_id:callback.id});}catch{}
    if(action==='home') { await clearSession(env,uid);return show(env,c,'Головне меню',menu(env,uid)); }
    if(action==='academy_admin')return adminHome(env,c);
    if(action.startsWith('ka_'))return adminAction(env,c,action);
    if(action==='menu_bloom')return bloom(env,c);
    if(action==='bloom_join')return show(env,c,'Персональне запрошення діє 15 хвилин. Заявку буде схвалено лише для вашого Telegram ID.',[[url('Подати заявку на вступ',await invite(env,uid))],...back('menu_bloom')]);
    if(action==='bloom_history'||/^bloom_history:\d+$/.test(action)) {
      const offset=Math.min(100000,Number(action.split(':')[1])||0);
      const history=await rows(env,'SELECT provider,paid_ms,amount,currency,refunded FROM ka_credits WHERE telegram_id=? AND kind=\'payment\' ORDER BY paid_ms DESC,id DESC LIMIT 21 OFFSET ?',uid,offset);
      const nav=[];if(offset)nav.push(b('← Новіші',`bloom_history:${Math.max(0,offset-20)}`));if(history.length>20)nav.push(b('Давніші →',`bloom_history:${offset+20}`));
      return show(env,c,history.length?`🧾 <b>Історія оплат</b>\n${history.slice(0,20).map(p=>`${dates(p.paid_ms)}: ${p.currency==='UAH'?p.amount/100:p.amount} ${p.currency}${p.refunded?' — повернено':''}`).join('\n')}`:'Оплат ще немає.',[...(nav.length?[nav]:[]),...back('menu_bloom')]);
    }
    if(action==='menu_settings'||action==='toggle_notifications') {
      let userRow=await one(env,'SELECT marketing,nmt FROM ka_users WHERE telegram_id=?',uid);
      if(action==='toggle_notifications') {
        const enabled=!userRow.marketing;
        // Preserve the original source preference before committing its D1 projection.
        if(userRow.nmt)await apps(env,'set_notifications',{telegram_id:uid,enabled});
        await run(env,'UPDATE ka_users SET marketing=? WHERE telegram_id=?',enabled?1:0,uid);userRow.marketing=enabled;
      }
      return show(env,c,`🔔 Маркетингові повідомлення ${userRow.marketing?'увімкнені':'вимкнені'}.\nСервісні повідомлення про оплати та доступ залишаються доступними.`,[[b(userRow.marketing?'🔕 Вимкнути':'🔔 Увімкнути','toggle_notifications')],...back('home')]);
    }
    if(action==='menu_help'||action==='paysupport')return show(env,c,'💬 Напишіть команді Kolisnyk Academy. Для платіжних питань вкажіть номер замовлення.',[[url('Підтримка',env.SUPPORT_URL||'https://t.me/kolisnyk_academy')],[b('❓ Часті запитання','faq')],...back('home')]);
    const result=await handleNmt(env,c,action,user);
    if(result!==false)return result;
    return show(env,c,'Ця кнопка більше не актуальна. Скористайтеся меню.',menu(env,uid));
  }
  if(command==='/channelid') {
    if(!isAdmin(env,uid))throw new HttpError(403,'admin_only');
    const forwarded=message.reply_to_message||message;
    const chat=forwarded.forward_origin?.chat||forwarded.forward_from_chat;
    const seen=chat?[{id:chat.id,title:chat.title}]:await rows(env,"SELECT target id,json_extract(detail,'$.title') title FROM ka_audit WHERE action='channel_seen' GROUP BY target ORDER BY created_ms DESC LIMIT 10");
    return send(env,uid,seen.length?seen.map(x=>`${e(x.title)}: <code>${x.id}</code>`).join('\n'):'Перешліть боту допис із каналу, потім дайте відповідь на нього командою /channelid.');
  }
  if(command==='/ka'||command==='/admin')return command==='/admin'?adminHome(env,c):adminAction(env,c,'ka_command',message);
  if(command==='/paysupport')return send(env,uid,'💬 Платіжна підтримка Kolisnyk Academy. Вкажіть номер замовлення.',[[url('Написати підтримці',env.SUPPORT_URL||'https://t.me/kolisnyk_academy')]]);
  if(command==='/cancel') { await clearSession(env,uid);return send(env,uid,'Скасовано.',menu(env,uid)); }
  if(command==='/start') {
    await clearSession(env,uid);
    if(source?.startsWith('claim_')) {
      await claimOrder(env,uid,source.slice(6));
      return bloom(env,c);
    }
    try {
      const participant=(await apps(env,'sync_participant',{telegram_id:uid,username:user.username||'',full_name:[user.first_name,user.last_name].filter(Boolean).join(' ')})).participant;
      if(participant)await run(env,'UPDATE ka_users SET nmt=?,marketing=? WHERE telegram_id=?',participant.RegistrationID?1:0,String(participant.Notifications).toLowerCase()==='false'?0:1,uid);
    } catch { await audit(env,uid,uid,'nmt_sync_deferred'); }
    return send(env,uid,`Вітаємо, ${e(user.first_name||'друже')}! Оберіть потрібний розділ.`,menu(env,uid));
  }
  const state=await session(env,uid);
  if(['/broadcast','/personalized','/personalized_send','/send','/stop','/personalized_stop','/change','/back'].includes(command)||state?.step?.startsWith('broadcast_'))return broadcastCompatibility(env,c,message,state,command);
  if(state && ['await_login','await_password'].includes(state.step))return handleLinkMessage(env,c,message,state);
  if(message.forward_origin?.chat||message.forward_from_chat) {
    if(isAdmin(env,uid))return send(env,uid,`ID каналу: <code>${message.forward_origin?.chat?.id||message.forward_from_chat.id}</code>`);
  }
  await apps(env,'log_message',{telegram_id:uid,username:user.username||'',name:[user.first_name,user.last_name].filter(Boolean).join(' '),message:text.slice(0,4000)});
  return send(env,uid,'💬 Повідомлення збережено. Для швидкої допомоги напишіть організаторам.',[[url('Підтримка',env.SUPPORT_URL||'https://t.me/kolisnyk_academy')],...back('home')]);
}
export async function academyWebhook(request,env) {
  if(!env.TELEGRAM_WEBHOOK_SECRET||env.TELEGRAM_WEBHOOK_SECRET.length<32)throw new HttpError(503,'telegram_webhook_not_configured');
  if(!safeEqual(request.headers.get('X-Telegram-Bot-Api-Secret-Token')||'',env.TELEGRAM_WEBHOOK_SECRET))throw new HttpError(401,'invalid_telegram_secret');
  const update=parseJSON(await readBytes(request,65536));
  if(!Number.isSafeInteger(update?.update_id)||update.update_id<0)throw new HttpError(400,'invalid_update');
  if(ignorePublicConversation(update))return json({ok:true,ignored:'non_private_conversation'});
  const previous=await one(env,'SELECT * FROM ka_updates WHERE id=?',update.update_id);
  if(previous?.status==='done')return json({ok:true,duplicate:true});
  if(previous?.status==='processing'&&previous.lease_ms>Date.now())throw new HttpError(503,'update_busy');
  await run(env,`INSERT INTO ka_updates VALUES(?,'processing',?) ON CONFLICT(id) DO UPDATE SET status='processing',lease_ms=excluded.lease_ms`,update.update_id,Date.now()+60000);
  try {
    await processTelegramUpdate({...env,CURRENT_UPDATE_ID:update.update_id},update);
    await run(env,"UPDATE ka_updates SET status='done',lease_ms=0 WHERE id=?",update.update_id);
    if(env.ACADEMY_QUEUE)await env.ACADEMY_QUEUE.send({wake:true});
    return json({ok:true});
  } catch(error) {
    await run(env,"UPDATE ka_updates SET status='retry',lease_ms=0 WHERE id=?",update.update_id);
    const uid=update.message?.from?.id||update.callback_query?.from?.id;
    await audit(env,null,uid??null,'update_error',{update_id:update.update_id,code:error instanceof HttpError?error.code:'telegram_or_source_failure'});
    if(error instanceof TelegramError && error.code==='ambiguous') {
      await run(env,"UPDATE ka_updates SET status='done',lease_ms=0 WHERE id=?",update.update_id);
      await audit(env,null,uid??null,'delivery_uncertain',{update_id:update.update_id});
      return json({ok:true,review_required:true});
    }
    if(error instanceof HttpError && error.status<500) {
      if(uid)await send(env,uid,`Не вдалося виконати дію: ${e(error.code)}. /paysupport — підтримка.`);
      await run(env,"UPDATE ka_updates SET status='done' WHERE id=?",update.update_id);
      return json({ok:true});
    }
    throw error;
  }
}
export async function academyTick(env) {
  await scheduleReminders(env);
  await processAcademyJobs(env);
  if(env.ACADEMY_QUEUE && await one(env,"SELECT id FROM ka_jobs WHERE status IN('pending','retry') AND due_ms<=? LIMIT 1",Date.now()))await env.ACADEMY_QUEUE.send({wake:true},{delaySeconds:1});
}
