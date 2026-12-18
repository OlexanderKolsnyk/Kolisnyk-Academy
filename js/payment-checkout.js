(() => {
  'use strict';
  const base=window.KA_PAYMENTS?.apiBase?.replace(/\/$/,'');
  if(!base)return;
  const $=id=>document.getElementById(id), dialog=$('subscription-dialog'),form=$('subscription-form');
  if(!dialog||!form)return;
  let products=[], selected=null, busy=false, order=null, key=null;
  const heading=$('subscription-title'),error=$('subscription-error'),submit=$('subscription-submit');
  const warning=dialog.querySelector('.subscription-warning'), bloomWarning=warning.innerHTML;
  const confirmation=$('subscription-confirm').nextElementSibling, bloomConfirmation=confirmation.textContent;
  const shipping=document.createElement('fieldset');shipping.id='payment-shipping';shipping.hidden=true;
  shipping.innerHTML='<legend>Доставка Новою поштою</legend><div class="field"><label for="payment-city">Місто</label><input id="payment-city" maxlength="100" autocomplete="address-level2"></div><div class="field"><label for="payment-branch">Відділення або поштомат</label><input id="payment-branch" maxlength="160"></div><div class="field"><label for="payment-phone">Телефон одержувача</label><input id="payment-phone" type="tel" autocomplete="tel" maxlength="30" placeholder="+380…"></div><p>Одержувач — платник, зазначений у формі. Вартість доставки уточнює менеджер; вона не входить у вартість збірника.</p>';
  form.insertBefore(shipping,form.querySelector('.subscription-confirm'));
  const price=document.createElement('p');price.id='payment-checkout-price';price.className='club-price';form.prepend(price);
  $('subscription-submit').textContent='Створити рахунок monobank';
  const panel=$('subscription-payment');panel.replaceChildren();
  const saved=document.createElement('p');saved.setAttribute('role','status');
  const explanation=document.createElement('p');explanation.textContent='Оплати рахунок на захищеній сторінці monobank. Підтвердження надійде від банку автоматично — натискати «Я оплатив/-ла» не потрібно.';
  const pay=document.createElement('a');pay.className='button button-primary';pay.textContent='Перейти до оплати';pay.rel='noopener noreferrer';pay.referrerPolicy='no-referrer';pay.dataset.privateLink='true';
  const status=document.createElement('a');status.className='button button-ghost';status.textContent='Перевірити статус замовлення';status.referrerPolicy='no-referrer';status.dataset.privateLink='true';
  let privateStatusUrl=null;
  status.addEventListener('click',event=>{if(privateStatusUrl){event.preventDefault();location.assign(privateStatusUrl);}});
  panel.append(saved,explanation,pay,status);
  const money=p=>new Intl.NumberFormat('uk-UA',{style:'currency',currency:'UAH',maximumFractionDigits:0}).format(p.amount/100);
  const catalog=fetch(base+'/api/products',{cache:'no-store',signal:AbortSignal.timeout(15000)}).then(async response=>{
    if(!response.ok)throw new Error();products=(await response.json()).products;
    const bloom=products.find(p=>p.id==='bloom-club'),book=products.find(p=>p.id==='nmt-book');
    if(bloom){const duration=bloom.durationDays===30?'30 днів':'один календарний місяць';const el=document.querySelector('.bloom-club .club-price');if(el)el.textContent=money(bloom)+' за '+duration;const note=document.querySelector('.bloom-club .promo-note');if(note)note.textContent='Залиш дійсний контакт і сплати '+money(bloom)+' за '+duration+'. Банк підтвердить оплату автоматично.';}
    if(book){document.querySelectorAll('#book .promo-price').forEach(el=>el.textContent=money(book));const caption=document.querySelector('#book figcaption');if(caption)caption.textContent='Паперовий збірник · '+money(book);}
  }).catch(()=>{products=[];});
  async function open(productId){
    dialog.showModal();error.textContent='Завантажуємо умови покупки…';submit.disabled=true;
    await catalog;
    const product=products.find(p=>p.id===productId);
    if(!product){error.textContent='Онлайн-оплата тимчасово недоступна. Звернися до менеджера в Telegram.';return;}
    if(selected?.id!==productId){order=null;key=null;panel.hidden=true;form.hidden=false;dialog.querySelector('.subscription-warning').hidden=false;}
    selected=product;heading.textContent=product.name;price.textContent=money(product);shipping.hidden=product.kind!=='physical';error.textContent='';submit.disabled=false;
    warning.innerHTML=product.kind==='physical'?'<strong>Перевір контакт і дані доставки.</strong><p>Менеджер зв’яжеться з тобою для відправлення книги. Вкажи свій Telegram або телефон чи email, за яким можна отримати відповідь.</p>':product.durationDays===30?'<strong>Доступ на 30 днів.</strong><p>Після підтвердження оплати відкрий сторінку замовлення та натисни «Активувати доступ у Telegram». Бот прив’яже покупку до твого акаунта й надасть персональне запрошення. Нік Telegram використовується лише як контакт.</p>':bloomWarning;
    confirmation.textContent=product.kind==='physical'?'Я перевірив/-ла контакт і дані доставки: зі мною можна зв’язатися для відправлення книги.':bloomConfirmation;
    dialog.querySelector('.eyebrow').textContent=product.kind==='physical'?'Твоя покупка':'Bloom Club by KA';
  }
  document.querySelectorAll('[data-subscription-open]').forEach(button=>button.addEventListener('click',()=>open('bloom-club')));
  document.querySelectorAll('[data-payment-product]').forEach(button=>button.addEventListener('click',event=>{event.preventDefault();open(button.dataset.paymentProduct);}));
  $('subscription-close').addEventListener('click',()=>dialog.close());
  dialog.addEventListener('cancel',event=>{if(busy)event.preventDefault();});
  const contactValid=value=>/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)||/^\+?\d[\d\s()-]{8,22}$/.test(value);
  form.addEventListener('submit',async event=>{
    event.preventDefault();if(busy||!selected)return;
    error.textContent='';
    if(order){pay.focus();return;}
    const name=$('subscription-name').value.trim(),contact=$('subscription-contact').value.trim()||(selected.kind==='physical'?$('payment-phone').value.trim():'');
    const tg=$('subscription-telegram').value.trim().replace(/^https?:\/\/(?:www\.)?t\.me\//i,'').replace(/^@/,'').replace(/\/$/,'');
    if(name.length<2){error.textContent='Вкажи ім’я та прізвище платника.';return;}
    if(tg&&!/^[a-zA-Z][a-zA-Z0-9_]{4,31}$/.test(tg)){error.textContent='Перевір свій дійсний нік Telegram.';return;}
    if((!tg&&!contactValid(contact))||(contact&&!contactValid(contact))){error.textContent='Залиш дійсний Telegram, телефон або email для зв’язку.';return;}
    if(!$('subscription-confirm').checked){error.textContent='Підтвердь, що за вказаним контактом можна з тобою зв’язатися.';return;}
    const customer={name,telegram:tg?'@'+tg:'',email:contact.includes('@')?contact:'',phone:contact&&!contact.includes('@')?contact:''};
    if(selected.kind==='physical'){
      customer.phone=$('payment-phone').value.trim();customer.delivery={city:$('payment-city').value.trim(),branch:$('payment-branch').value.trim()};
      if(!/^\+?\d[\d\s()-]{8,22}$/.test(customer.phone)||customer.delivery.city.length<2||!customer.delivery.branch){error.textContent='Для доставки вкажи місто, відділення та телефон одержувача.';return;}
    }
    key=key||crypto.randomUUID();busy=true;submit.disabled=true;submit.textContent='Створюємо рахунок…';
    try{
      const response=await fetch(base+'/api/payments/create',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify({product_id:selected.id,customer,proof:await window.academyProof(base)}),signal:AbortSignal.timeout(25000)});
      const result=await response.json();
      if(!response.ok||!result.orderId||!result.accessToken)throw new Error();
      order=result;
      try{sessionStorage.setItem('ka_payment_order',JSON.stringify({orderId:order.orderId,token:order.accessToken}));}catch{}
      const statusUrl=new URL('payment-status.html',location.href);statusUrl.hash=new URLSearchParams({order:order.orderId,token:order.accessToken});
      privateStatusUrl=statusUrl.href;status.href=new URL('payment-status.html',location.href).href;saved.textContent='Номер замовлення: '+order.orderId;
      pay.hidden=!order.pageUrl;if(order.pageUrl)pay.href=order.pageUrl;
      if(!order.pageUrl)explanation.textContent='Створення рахунку ще не підтверджено. Перевір статус замовлення. Не створюй повторну покупку, доки не з’ясовано стан попередньої.';
      form.hidden=true;dialog.querySelector('.subscription-warning').hidden=true;panel.hidden=false;(order.pageUrl?pay:status).focus();
    }catch{
      error.textContent='Не вдалося отримати підтвердження створення рахунку. Повторна спроба використовує той самий номер запиту й не створює нову покупку. Якщо помилка повториться, звернися до менеджера.';
    }finally{busy=false;submit.disabled=false;submit.textContent='Створити рахунок monobank';}
  });
})();
