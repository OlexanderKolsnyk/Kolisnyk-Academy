(() => {
  'use strict';
  if (window.KA_PAYMENTS?.apiBase) return;
  const $ = id => document.getElementById(id);
  const dialog = $('subscription-dialog'), form = $('subscription-form');
  if (!dialog || !form) return;
  const fields = {name:$('subscription-name'), telegram:$('subscription-telegram'), contact:$('subscription-contact')};
  let order = null;
  let busy = false;
  let reported = false;
  const telegram = value => {
    const clean = value.trim().replace(/^https?:\/\/(?:www\.)?t\.me\//i,'').replace(/^@/,'').replace(/\/$/,'');
    return /^[a-zA-Z][a-zA-Z0-9_]{4,31}$/.test(clean) ? '@'+clean : '';
  };
  const validContact = value => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) || /^\+?\d[\d\s()-]{8,22}$/.test(value);
  async function post(payload) {
    const controller = new AbortController();
    const timer = setTimeout(()=>controller.abort(),60000);
    try {
      const response = await fetch(window.KAAnalytics.GOOGLE_SCRIPT_URL,{method:'POST',mode:'cors',redirect:'follow',headers:{'Content-Type':'text/plain;charset=utf-8'},body:JSON.stringify(payload),signal:controller.signal});
      const result = await response.json();
      if (!response.ok || result.ok !== true) throw new Error(result.error || 'Не вдалося зберегти контакт.');
      return result;
    } finally { clearTimeout(timer); }
  }
  document.querySelectorAll('[data-subscription-open]').forEach(button => button.addEventListener('click',()=>dialog.showModal()));
  $('subscription-close').addEventListener('click',()=>dialog.close());
  dialog.addEventListener('cancel',event=>{ if(busy) event.preventDefault(); });
  form.addEventListener('submit',async event=>{
    event.preventDefault();
    if(busy) return;
    const error=$('subscription-error'); error.textContent='';
    const name=fields.name.value.trim(), tg=telegram(fields.telegram.value), contact=fields.contact.value.trim();
    if(name.length<2){error.textContent='Вкажи ім’я та прізвище платника, як у квитанції.';fields.name.focus();return;}
    if(fields.telegram.value.trim() && !tg){error.textContent='Перевір Telegram: потрібен дійсний @username, а не ім’я профілю. Якщо ніка немає, очисти це поле та залиш телефон або email.';fields.telegram.focus();return;}
    if(!tg && !validContact(contact)){error.textContent='Залиш дійсний нік Telegram або надійний телефон чи email, щоб ми могли з тобою зв’язатися.';fields.contact.focus();return;}
    if(contact && !validContact(contact)){error.textContent='Перевір резервний контакт: вкажи телефон із кодом країни або email.';fields.contact.focus();return;}
    if(!$('subscription-confirm').checked){error.textContent='Підтвердь, що перевірив/-ла контакт і за ним можна з тобою зв’язатися.';return;}
    order = order || {request_id:'bloom-'+crypto.randomUUID()};
    Object.assign(order,{type:'subscription',action:'register',name,telegram:tg,contact,source:location.href.split('#')[0]});
    const button=$('subscription-submit');busy=true;button.disabled=true;button.textContent='Зберігаємо контакт…';
    try {
      const result=await post(order);
      if(result.request_id!==order.request_id)throw new Error('Немає підтвердження заявки.');
      form.hidden=true;dialog.querySelector('.subscription-warning').hidden=true;$('subscription-payment').hidden=false;
      $('subscription-saved').textContent='Контакт збережено. Номер заявки: '+order.request_id;
      $('subscription-pay').focus();
    }catch(failure){error.textContent='Не вдалося підтвердити збереження контакту. Спробуй ще раз — повторна спроба використовує той самий номер заявки. Якщо помилка повториться, напиши менеджеру перед оплатою.';console.warn('Bloom registration not confirmed',failure?.message);}
    finally{busy=false;button.disabled=false;button.textContent='Зберегти контакт і перейти до оплати';}
  });
  $('subscription-report').addEventListener('click',async()=>{
    if(!order || busy || reported)return;
    const button=$('subscription-report');busy=true;button.disabled=true;$('subscription-report-error').textContent='';
    try{
      await post({...order,action:'report_payment'});reported=true;
      $('subscription-report-status').textContent='Дякуємо! Твоє повідомлення про оплату збережено. Менеджер перевірить надходження та зв’яжеться з тобою для надання доступу.';
      button.textContent='Повідомлення про оплату надіслано';
    }catch(failure){$('subscription-report-error').textContent='Не вдалося підтвердити повідомлення. Спробуй ще раз або надішли менеджеру квитанцію та номер заявки.';}
    finally{busy=false;button.disabled=reported;}
  });
})();
