// Add these actions AFTER the existing doPost secret check in the bot Apps Script:
// case 'get_manual_access': return jsonResponse(kaGetManualAccess_());
// case 'report_manual_access': return jsonResponse(kaReportManualAccess_(data));
function kaManualSheet_() {
  return SpreadsheetApp.openById('1KYgRHGSY1Kt1QIXqt87_RyDLj2_BONipPfyq4hnT-ww').getSheetByName('Підписка');
}
function kaGetManualAccess_() {
  var sheet=kaManualSheet_(),records=[];
  if(!sheet||sheet.getLastRow()<2)return {ok:true,records:records};
  var values=sheet.getRange(2,1,sheet.getLastRow()-1,20).getValues(),seen={};
  values.forEach(function(row){var key=String(row[1]||'').trim();if(key)seen[key]=(seen[key]||0)+1;});
  values.forEach(function(row,index){
    if(String(row[6]).trim()!=='Оплату підтверджено')return;
    var reference=String(row[1]||'').trim(),uid=Number(row[18]);
    if(!reference){reference=Utilities.getUuid();sheet.getRange(index+2,2).setValue(reference);}
    if(seen[reference]>1){sheet.getRange(index+2,20).setValue('Помилка: повторюється ID заявки');return;}
    if(!Number.isSafeInteger(uid)||uid<=0){sheet.getRange(index+2,20).setValue('Вкажіть числовий Telegram ID; учасник має запустити /start');return;}
    var paid=row[7] instanceof Date?row[7].getTime():NaN,end=row[8] instanceof Date?row[8].getTime():NaN;
    // Never replace an existing access-date formula. Preserve agreed calendar dates.
    if(!isFinite(paid)){sheet.getRange(index+2,20).setValue('Заповніть дату оплати (H)');return;}
    if(!isFinite(end)||end<=paid){sheet.getRange(index+2,20).setValue('Заповніть коректну дату «Доступ до» (I)');return;}
    var amount=Math.round(Number(row[5])*100);
    if(!Number.isSafeInteger(amount)||amount<=0){sheet.getRange(index+2,20).setValue('Заповніть коректну суму (F)');return;}
    if(records.length<100)records.push({source:'1KYgRHGSY1Kt1QIXqt87_RyDLj2_BONipPfyq4hnT-ww',reference:reference,telegram_id:uid,paid_ms:paid,end_ms:end,amount:amount});
  });
  return {ok:true,records:records};
}
function kaReportManualAccess_(data) {
  if(!Array.isArray(data.reports)||data.reports.length>100)throw new Error('Invalid reports');
  var sheet=kaManualSheet_(),last=sheet.getLastRow();
  if(last<2)return {ok:true};
  var values=sheet.getRange(2,2,last-1,19).getValues(),byId={};
  values.forEach(function(row,i){var key=String(row[0]);if(Object.prototype.hasOwnProperty.call(byId,key))byId[key]=null;else byId[key]={row:i+2,uid:Number(row[17])};});
  var labels={done:'Доступ нараховано; запрошення в особистих у боті',already_bank:'Доступ уже нараховано за оплатою банку',manual_user_not_started:'Учасник має запустити бота: /start',manual_already_applied_different_fields:'Уже нараховано. Змінені ID/дати потребують адміністративної корекції',manual_order_bound_to_other_user:'Помилка: заявку прив’язано до іншого Telegram ID',manual_invalid_fields:'Перевірте ID, суму й дати',manual_existing_admin_access_review:'Уже є ручні дні: звірте їх перед перенесенням оплати',manual_wrong_product:'Помилка: заявка іншого товару'};
  data.reports.forEach(function(r){var found=byId[r.reference];if(found&&found.uid===Number(r.telegram_id))sheet.getRange(found.row,20).setValue(labels[r.status]||'Помилка синхронізації; повторимо автоматично');});
  return {ok:true};
}
