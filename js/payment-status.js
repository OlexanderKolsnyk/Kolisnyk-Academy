(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const fragment = new URLSearchParams(location.hash.slice(1));
  let orderId = fragment.get('order'), token = fragment.get('token');
  // Remove credentials before any navigation, analytics or third-party resource can observe them.
  if (location.hash) history.replaceState(null,'',location.pathname);
  try {
    if (orderId && token) sessionStorage.setItem('ka_payment_order',JSON.stringify({orderId,token}));
    else { const saved=JSON.parse(sessionStorage.getItem('ka_payment_order')||'null'); orderId=saved?.orderId; token=saved?.token; }
  } catch { /* A fragment still works even if storage is disabled. */ }
  const base = window.KA_PAYMENTS?.apiBase?.replace(/\/$/,'');
  const states = {
    initializing:['Створюємо рахунок','Зачекай на відповідь сервера.'],
    created:['Очікуємо підтвердження оплати','Якщо ти вже сплатив/-ла, зачекай — банк ще підтверджує платіж.'],
    processing:['Очікуємо підтвердження оплати','Банк обробляє платіж. Не потрібно оплачувати повторно.'],
    hold:['Очікуємо підтвердження оплати','Кошти зарезервовано, але оплату ще не завершено.'],
    success:['Оплата успішна','Оплату підтверджено банком. Менеджер зв’яжеться з тобою для надання доступу або відправлення замовлення.'],
    failure:['Оплата не пройшла','Банк не підтвердив оплату. Звернися до менеджера, якщо кошти списано.'],
    expired:['Термін дії рахунку закінчився','Цей рахунок більше не можна оплатити. Для нової покупки повернися на сайт.'],
    reversed:['Кошти повернено','Банк повідомив про повернення коштів. Для уточнення доступу звернися до менеджера.'],
    invoice_unknown:['Очікуємо перевірки рахунку','Відповідь банку перервалася. Не оплачуй повторно — звернися до менеджера з номером замовлення.'],
    create_failed:['Не вдалося створити рахунок','Спробуй оформити нову покупку або звернися до менеджера.']
  };
  const format = value => value ? new Intl.DateTimeFormat('uk-UA',{timeZone:'Europe/Kyiv',dateStyle:'medium',timeStyle:'short'}).format(new Date(value)) : '—';
  let timer, busy=false, failures=0; const started=Date.now();
  async function check() {
    clearTimeout(timer);
    if(busy)return;
    if(!base || !orderId || !token) { $('payment-title').textContent='Немає доступу до статусу замовлення'; $('payment-description').textContent='Відкрий посилання повернення з платіжної сторінки або звернися до менеджера. Саме відкриття цієї сторінки не підтверджує оплату.'; return; }
    busy=true;$('payment-recheck').disabled=true;
    try {
      const response=await fetch(`${base}/api/payments/status/${encodeURIComponent(orderId)}`,{headers:{Authorization:`Bearer ${token}`},cache:'no-store',referrerPolicy:'no-referrer',signal:AbortSignal.timeout(15000)});
      if(!response.ok)throw new Error();
      const result=await response.json(); failures=0;
      const state=states[result.status]||['Виникла технічна помилка','Спробуй перевірити статус пізніше.'];
      $('payment-title').textContent=state[0];$('payment-description').textContent=state[1];
      if(result.refund && result.status==='success') { $('payment-title').textContent='Є повернення коштів'; $('payment-description').textContent='Для уточнення суми та доступу звернися до менеджера.'; }
      $('payment-details').hidden=false;$('payment-order').textContent=orderId;$('payment-date').textContent=format(result.paidAt);$('payment-until').textContent=result.subscriptionUntil==='lifetime'?'Довічний доступ':format(result.subscriptionUntil||result.accessUntil);
      let claim=document.getElementById('bloom-claim');
      if(result.bloomClaimUrl && /^https:\/\/t\.me\/[A-Za-z0-9_]+\?start=claim_[A-Za-z0-9_-]{32}$/.test(result.bloomClaimUrl)) {
        if(!claim){claim=document.createElement('a');claim.id='bloom-claim';claim.className='button button-primary';claim.referrerPolicy='no-referrer';claim.rel='noopener noreferrer';claim.dataset.privateLink='true';$('payment-details').after(claim);}
        claim.href=result.bloomClaimUrl;claim.textContent='Активувати доступ у Telegram';claim.hidden=false;
        $('payment-description').textContent='Банк підтвердив оплату. Відкрий бота цією кнопкою, щоб прив’язати покупку до свого Telegram ID та отримати доступ. Посилання персональне — не пересилай його.';
      } else if(claim){claim.hidden=true;claim.removeAttribute('href');}
      if(['initializing','created','processing','hold'].includes(result.status) && Date.now()-started<900000 && !document.hidden)timer=setTimeout(check,5000);
    } catch {
      $('payment-title').textContent='Не вдалося перевірити статус';$('payment-description').textContent='Це не означає, що оплата не пройшла. Не оплачуй повторно; перевір ще раз або звернися до менеджера.';
      if(++failures<5&&!document.hidden)timer=setTimeout(check,30000);
    } finally {busy=false;$('payment-recheck').disabled=false;}
  }
  $('payment-recheck').addEventListener('click',check);
  document.addEventListener('visibilitychange',()=>{clearTimeout(timer);if(!document.hidden)check();});
  check();
})();
