// Add this file to the EXISTING bound Apps Script. Add inside doPost's existing try block:
// if (data.type === 'payment_sync') return kaSyncMonobankPayment_(data);
// Set PAYMENTS_SYNC_SECRET in Project Settings -> Script Properties, never in this source.
function kaSyncMonobankPayment_(envelope) {
  var secret = PropertiesService.getScriptProperties().getProperty('PAYMENTS_SYNC_SECRET');
  if (!secret || !Number.isFinite(envelope.sentAt) || Math.abs(Date.now()-envelope.sentAt)>300000 ||
      typeof envelope.payload!=='string' || envelope.payload.length>12000 || typeof envelope.signature!=='string') throw new Error('Invalid authenticated payment sync');
  var expected = Utilities.base64Encode(Utilities.computeHmacSha256Signature(String(envelope.sentAt)+'.'+envelope.payload,secret));
  var difference = expected.length ^ envelope.signature.length;
  for(var i=0;i<expected.length;i++) difference |= expected.charCodeAt(i) ^ (envelope.signature.charCodeAt(i)||0);
  if(difference!==0)throw new Error('Invalid payment sync signature');
  var data = JSON.parse(Utilities.newBlob(Utilities.base64Decode(envelope.payload)).getDataAsString('UTF-8'));
  if(!/^[a-f0-9-]{36}$/.test(data.orderId)||data.currency!==980||!Number.isSafeInteger(data.amount)||data.amount<=0||!Number.isSafeInteger(data.modifiedMs))throw new Error('Invalid payment data');
  var labels={initializing:'Очікує оплати',created:'Очікує оплати',processing:'Очікує оплати',hold:'Очікує оплати',
    success:data.refund?'Часткове повернення':'Оплату підтверджено',failure:'Оплата не пройшла',expired:'Рахунок прострочено',
    reversed:'Кошти повернено',invoice_unknown:'Потребує перевірки',create_failed:'Рахунок не створено'};
  if(!labels[data.status])throw new Error('Invalid payment status');
  var lock=LockService.getScriptLock();lock.waitLock(30000);
  try {
    var workbook=SpreadsheetApp.openById('1KYgRHGSY1Kt1QIXqt87_RyDLj2_BONipPfyq4hnT-ww');
    var title=data.productId==='bloom-club'?'Підписка':'Покупки';
    var sheet=workbook.getSheetByName(title)||workbook.insertSheet(title);
    if(sheet.getMaxColumns()<18)sheet.insertColumnsAfter(sheet.getMaxColumns(),18-sheet.getMaxColumns());
    if(!sheet.getRange(1,1).getValue())sheet.getRange(1,1,1,14).setValues([['Дата заявки','ID заявки','Ім’я платника','Telegram','Резервний контакт','Сума, грн','Статус оплати','Дата оплати — банк','Доступ до','Клієнт повідомив про оплату','Посилання на оплату','Примітка менеджера','Джерело','Оновлено']]);
    sheet.getRange(1,15,1,4).setValues([['Інвойс monobank','Версія статусу банку','Товар','Доставка']]);
    sheet.getRange(1,8).setValue('Дата оплати — банк');sheet.setFrozenRows(1);
    var last=sheet.getLastRow();var match=last>1?sheet.getRange(2,2,last-1,1).createTextFinder(data.orderId).matchEntireCell(true).findNext():null;
    var row=match?match.getRow():Math.max(2,last+1);
    var oldVersion=Number(sheet.getRange(row,16).getValue()||0);
    if(oldVersion>data.modifiedMs)return ContentService.createTextOutput(JSON.stringify({ok:true,orderId:data.orderId,stale:true})).setMimeType(ContentService.MimeType.JSON);
    var literal=function(value){return "'"+String(value||'').slice(0,500);};
    // Preserve existing manager notes and the customer's earlier self-report timestamp.
    var old=sheet.getRange(row,1,1,17).getValues()[0];
    var note=old[11]||'';
    var allowed=['Очікує оплати','Клієнт повідомив про оплату','Оплату підтверджено','Часткове повернення','Кошти повернено','Оплата не пройшла','Рахунок прострочено','Потребує перевірки','Рахунок не створено','Скасовано','Тест'];
    sheet.getRange(row,7).setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(allowed,true).setAllowInvalid(false).build());
    sheet.getRange(row,1,1,18).setValues([[new Date(data.createdAt),data.orderId,literal(data.name),literal(data.telegram),literal([data.phone,data.email].filter(Boolean).join(' / ')),
      data.amount/100,labels[data.status],data.paidAt?new Date(data.paidAt):'',data.accessUntil?new Date(data.accessUntil):'',old[9]||'',
      old[10]||'',note,'Cloudflare / monobank',new Date(data.updatedAt),literal(data.invoiceId),data.modifiedMs,literal(data.productId),literal(data.delivery?[data.delivery.city,data.delivery.branch].join(', '):'')]]);
    [1,8,9,10,14].forEach(function(c){sheet.getRange(row,c).setNumberFormat('dd.MM.yyyy HH:mm');});
    SpreadsheetApp.flush();
    return ContentService.createTextOutput(JSON.stringify({ok:true,orderId:data.orderId,row:row})).setMimeType(ContentService.MimeType.JSON);
  } finally {lock.releaseLock();}
}
