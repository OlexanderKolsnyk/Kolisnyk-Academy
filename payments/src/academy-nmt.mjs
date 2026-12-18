import { countAttempt } from './security.mjs';
import { HttpError, hash } from './common.mjs';
import { PUBLISHED_TEXTS, NMT_SCALES } from './nmt-data.mjs';
import { one, run, setting, audit, enqueue } from './academy-store.mjs';
import { button as b, send, telegram } from './academy-jobs.mjs';
export const escape = value => String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export const back = target => [[b('⬅️ Назад',target)]];
export const url = (text,link) => ({text,url:link});
export async function apps(env,action,args={}) {
  if(!env.APPS_SCRIPT_URL||!env.API_SECRET) throw new HttpError(503,'nmt_not_configured');
  const response=await (env.APPS_FETCH||fetch)(env.APPS_SCRIPT_URL,{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({secret:env.API_SECRET,action,...args}),redirect:'follow',
    signal:AbortSignal.timeout(['get_results','get_results_history','get_credentials','link_by_credentials','get_manual_access','report_manual_access'].includes(action)?18000:action==='get_config_bundle'?6000:8000)
  });
  const data=await response.json();
  if(!response.ok||data.ok!==true) throw new HttpError(503,'nmt_source_unavailable');
  return data;
}
const configCaches=new WeakMap();
export async function config(env) {
  // A single cached bundle serves all settings for this database. Four sequential
  // Apps Script round trips could otherwise exhaust the DO's 30-second input gate.
  const owner=env.DB||env;
  let cache=configCaches.get(owner);
  if(!cache){cache=new Map();configCaches.set(owner,cache);}
  const key=`${env.APPS_SCRIPT_URL}:${hash(env.API_SECRET||'')}`;
  const cached=cache.get(key);
  if(cached&&cached.expires>Date.now())return cached.promise;
  const promise=apps(env,'get_config_bundle');
  cache.set(key,{expires:Date.now()+60000,promise});
  try{return await promise;}catch(error){cache.delete(key);throw error;}
}
export async function nmtSetting(env,key,fallback='') {
  const local=await setting(env,`nmt_${key}`,'');
  if(local) return local;
  return String((await config(env)).settings?.[key]||fallback);
}
export async function session(env,uid) {
  const row=await one(env,'SELECT payload FROM ka_sessions WHERE telegram_id=? AND expires_ms>?',uid,Date.now());
  return row?JSON.parse(row.payload):null;
}
export const setSession=(env,uid,data)=>run(env,`INSERT INTO ka_sessions VALUES(?,?,?) ON CONFLICT(telegram_id) DO UPDATE SET payload=excluded.payload,expires_ms=excluded.expires_ms`,uid,JSON.stringify(data),Date.now()+900000);
export const clearSession=(env,uid)=>run(env,'DELETE FROM ka_sessions WHERE telegram_id=?',uid);
export async function show(env,context,text,keyboard) {
  if(context.message_id) {
    try {
      return await telegram(env,'editMessageText',{chat_id:context.uid,message_id:context.message_id,text,parse_mode:'HTML',disable_web_page_preview:true,reply_markup:{inline_keyboard:keyboard||[]}});
    } catch(error) { if(error.code!==400) throw error; }
  }
  return send(env,context.uid,text,keyboard);
}
export function subjects(raw) {
  return [['🇺🇦 Українська мова','ukr',45],['➗ Математика','math',32],['📜 Історія України','history',54],
    raw.fourth_subject==='biology'?['🌿 Біологія','biology',44]:['🇬🇧 Англійська мова','english',32]];
}
export function renderResult(raw) {
  const date=/^\d{4}-\d{2}-\d{2}$/.test(raw.exam_date||'') ? new Intl.DateTimeFormat('uk-UA',{timeZone:'Europe/Kyiv',dateStyle:'long'}).format(new Date(raw.exam_date+'T12:00:00Z')):'не вказана у збереженому записі';
  const lines=[`📊 <b>Ваші результати пробного НМТ</b>\nДата тестування: ${escape(date)}`];
  for(const [title,key,max] of subjects(raw)) {
    if(raw[key]===null||raw[key]===undefined||raw[key]==='') continue;
    const score=Number(raw[key]);if(!Number.isFinite(score))continue;
    const converted=NMT_SCALES[key]?.[Math.trunc(score)];
    lines.push(`${title}: <b>${score} з ${max}${key==='biology'?' тестових балів':''}</b>${key==='biology'?'':` → ${converted===undefined?'не переводиться у шкалу 100–200':`${converted} балів НМТ`}`}`);
  }
  if(lines.length===1)return PUBLISHED_TEXTS.RESULTS_NOT_READY;
  if(raw.recommendations) lines.push(`Рекомендації: ${escape(String(raw.recommendations).slice(0,300))}`);
  return lines.join('\n');
}
export async function handleNmt(env,c,action,user) {
  if(action==='menu_test') return show(env,c,'📝 <b>Пробне НМТ</b>',[
    [b('🔐 Мій логін і пароль','credentials')],[b('🌐 Перейти до пробного НМТ','open_test')],
    [b('📋 Як проходитиме НМТ','how_it_works')],[b('🕐 Розклад','schedule')],
    [b('📚 Розбір завдань','task_review')],[b('📅 Наступне пробне НМТ','next_test')],
    [b('📝 Реєстрація','nmt_register')],[b('🔗 Прив’язати реєстрацію','nmt_link')],...back('home')]);
  if(action==='menu_results')return show(env,c,'📊 <b>Мої результати пробних НМТ</b>',[
    [b('📊 Мої результати','my_results')],[b('📈 Історія та динаміка','nmt_history')],[b('🔎 Персональний розбір','personal_analysis')],...back('home')]);
  if(action==='nmt_link') {
    await setSession(env,c.uid,{step:'await_login',tries:0});
    return show(env,c,'Введіть логін PNMT, отриманий після реєстрації.',back('menu_test'));
  }
  if(action==='credentials') {
    const data=(await apps(env,'get_credentials',{telegram_id:c.uid})).credentials;
    return show(env,c,data?`🔐 <b>Ваші дані для входу</b>\nУчасник: ${escape(data.Name)}\nЛогін: <code>${escape(data.Login)}</code>\nСтатус: ${escape(data.AccessStatus||'—')}`:'Не вдалося знайти облікові дані. Прив’яжіть реєстрацію або зверніться до підтримки.',[[b('🔗 Прив’язати реєстрацію','nmt_link')],...back('menu_test')]);
  }
  if(action==='my_results') {
    const raw=(await apps(env,'get_results',{telegram_id:c.uid})).results||{};
    return show(env,c,renderResult(raw),[[b('🔄 Оновити','my_results')],[b('🔎 Персональний розбір','personal_analysis')],...back('menu_results')]);
  }
  if(action==='nmt_history'||/^nmt_history:\d+$/.test(action)) {
    let attempts;
    try { attempts=(await apps(env,'get_results_history',{telegram_id:c.uid})).results; } catch {
      return show(env,c,'Джерело історії ще не підключено. Поточний результат доступний нижче.',[[b('📊 Мої результати','my_results')],...back('menu_results')]);
    }
    if(!Array.isArray(attempts)||!attempts.length)return show(env,c,'Збереженої історії ще немає.',back('menu_results'));
    const sorted=attempts.slice().sort((a,b)=>String(a.exam_date).localeCompare(String(b.exam_date)));
    const offset=Math.min(sorted.length,Number(action.split(':')[1])||0),end=sorted.length-offset,start=Math.max(0,end-4);
    const text=sorted.slice(start,end).map((raw,index)=>{
      const previous=sorted[start+index-1];
      const deltas=previous?subjects(raw).filter(([,key])=>raw[key]!==''&&previous[key]!==''&&Number.isFinite(Number(raw[key]))&&Number.isFinite(Number(previous[key])))
        .map(([title,key])=>`${title}: ${Number(raw[key])-Number(previous[key])>=0?'+':''}${Number(raw[key])-Number(previous[key])}`).join('; '):'';
      return renderResult(raw)+(deltas?`\nЗміна тестових балів: ${deltas}`:'');
    }).join('\n\n');
    const nav=[];if(offset)nav.push(b('← Новіші',`nmt_history:${Math.max(0,offset-4)}`));if(start>0)nav.push(b('Давніші →',`nmt_history:${offset+4}`));
    return show(env,c,text,[...(nav.length?[nav]:[]),...back('menu_results')]);
  }
  if(action==='personal_analysis') {
    const participant=(await apps(env,'get_participant',{telegram_id:c.uid})).participant;
    if(!participant?.RegistrationID)return show(env,c,'Спочатку прив’яжіть реєстрацію.',[[b('Прив’язати','nmt_link')],...back('menu_results')]);
    await apps(env,'create_request',{type:'PERSONAL_ANALYSIS',telegram_id:c.uid,username:user.username||'',name:participant.Name||'',registration_id:participant.RegistrationID,comment:''});
    await enqueue(env,`analysis:${c.update_id}`,c.uid,'alert',{code:'personal_analysis_request'});
    return show(env,c,PUBLISHED_TEXTS.ANALYSIS_REQUESTED,back('menu_results'));
  }
  if(action==='nmt_register'||action==='next_test') {
    const registration=await nmtSetting(env,'REGISTRATION_URL',env.NMT_REGISTRATION_URL||'https://olexanderkolsnyk.github.io/PNMT/');
    const opens=Date.parse(await nmtSetting(env,'REGISTRATION_OPENS_AT','')),closes=Date.parse(await nmtSetting(env,'REGISTRATION_CLOSES_AT',''));
    const enabled=Number.isFinite(opens)&&Number.isFinite(closes)&&opens<=Date.now()&&Date.now()<closes;
    const text=await nmtSetting(env,'NEXT_TEST_INFO',PUBLISHED_TEXTS.NEXT_TEST);
    return show(env,c,text+(enabled?'\n\nРеєстрацію відкрито.':'\n\nРеєстрацію зараз закрито.'),[...(enabled?[[url('Зареєструватися',registration)]]:[]),...back('menu_test')]);
  }
  if(action==='open_test')return show(env,c,'🌐 Пробне НМТ проходить на спеціальному сайті. Підготуйте логін, пароль і стабільний інтернет.',[[url('Відкрити пробне НМТ',await nmtSetting(env,'TEST_URL','https://olexanderkolsnyk.github.io/PNMT/'))],...back('menu_test')]);
  if(action==='task_review') {
    const link=await nmtSetting(env,'TASK_REVIEW_URL','');
    return show(env,c,await setting(env,'nmt_text_TASK_REVIEW',link?'📚 Розбір завдань':'Розбір завдань ще не опубліковано.'),[...(link?[[url('Розбір завдань',link)]]:[]),...back('menu_test')]);
  }
  const key={how_it_works:'HOW_IT_WORKS',schedule:'SCHEDULE',faq:'FAQ'}[action];
  if(key)return show(env,c,await setting(env,`nmt_text_${key}`,PUBLISHED_TEXTS[key]),back(action==='faq'?'menu_help':'menu_test'));
  if(action==='menu_prep')return show(env,c,'🎓 <b>Навчання в Kolisnyk Academy</b>',[[b('🎓 Підготовка до НМТ','prep_info')],[b('🧑‍🏫 Підібрати викладача','teacher_request')],...back('home')]);
  if(action==='prep_info'||action==='teacher_request') {
    const settings=(await config(env)).settings||{};
    return show(env,c,'Оберіть предмет і напишіть викладачу напряму:',[
      [url('➗ Математика',settings.MATH_CONTACT_URL||'https://t.me/kolisnyk_academy')],
      [url('🇺🇦 Українська мова',settings.UKR_CONTACT_URL||'https://t.me/evaSsh')],
      [url('📜 Історія України',settings.HISTORY_CONTACT_URL||'https://t.me/kolisnyk_academy')],
      [url('🇬🇧 Англійська мова',settings.ENGLISH_CONTACT_URL||'https://t.me/kolisnyk_academy')],...back('menu_prep')]);
  }
  return false;
}
export async function handleLinkMessage(env,c,message,state) {
  const text=(message.text||'').trim(), user=message.from;
  if(state.step==='await_login') {
    if(!/^pnmt-[a-zA-Z0-9_-]+$/.test(text))return send(env,c.uid,'Логін має вигляд pnmt-xxxxxxxxxx. Спробуйте ще раз.');
    await setSession(env,c.uid,{...state,step:'await_password',login:text});
    return send(env,c.uid,'Тепер надішліть пароль PNMT. Після перевірки повідомлення з паролем буде видалено.');
  }
  if(state.step==='await_password') {
    // Never persist this update or its body. Neither telemetry nor audit contains passwords.
    try { await telegram(env,'deleteMessage',{chat_id:c.uid,message_id:message.message_id}); } catch(error) { if(error.code!==400)throw error; }
    const attempts = await countAttempt(env,'pnmt-user',c.uid,900000);
    const accountAttempts = await countAttempt(env,'pnmt-login',state.login.toLowerCase(),900000);
    if (attempts > 5 || accountAttempts > 10 || text.length > 256) {
      await clearSession(env,c.uid);
      return send(env,c.uid,'Забагато спроб. Повторіть через 15 хвилин.',back('menu_test'));
    }
    const result=await apps(env,'link_by_credentials',{telegram_id:c.uid,username:user.username||'',full_name:[user.first_name,user.last_name].filter(Boolean).join(' '),login:state.login,password:text});
    if(result.linked) {
      await clearSession(env,c.uid);
      await run(env,'UPDATE ka_users SET nmt=1 WHERE telegram_id=?',c.uid);
      await audit(env,c.uid,c.uid,'nmt_linked');
      return send(env,c.uid,'✅ Реєстрацію підтверджено.',back('home'));
    }
    const tries=(state.tries||0)+1;
    if(tries>=3) { await clearSession(env,c.uid);return send(env,c.uid,'Не вдалося підтвердити дані. Зверніться до підтримки.'); }
    await setSession(env,c.uid,{step:'await_login',tries});
    return send(env,c.uid,'Логін або пароль не збігаються. Надішліть логін ще раз.');
  }
  return false;
}
