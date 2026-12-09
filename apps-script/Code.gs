function firstEmptyRow_(sheet, columnCount) {
  var lastRow = Math.max(sheet.getLastRow(), 1);
  if (lastRow > 1) {
    var rows = sheet.getRange(2, 1, lastRow - 1, columnCount).getDisplayValues();
    for (var index = 0; index < rows.length; index += 1) {
      var isEmpty = rows[index].every(function (cell) {
        return String(cell).trim() === "";
      });
      if (isEmpty) return index + 2;
    }
  }
  return lastRow + 1;
}

function writeToFirstEmptyRow_(sheet, values) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var targetRow = firstEmptyRow_(sheet, values.length);
    sheet.getRange(targetRow, 1, 1, values.length).setValues([values]);
    SpreadsheetApp.flush();
    return targetRow;
  } finally {
    lock.releaseLock();
  }
}

function doPost(e) {
  var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();

  try {
    var data = JSON.parse(e.postData.contents);
    if (data.type === "payment_sync") return kaSyncMonobankPayment_(data);

    if (data.type === "subscription") return saveBloomSubscription_(data);

    if (data.type === "lead") {
      var leadSheet = spreadsheet.getSheetByName("Leads");
      if (!leadSheet) leadSheet = spreadsheet.insertSheet("Leads");
      ensureLeadAnalyticsHeaders_(leadSheet);

      var finalMessage = data.message || "";
      if (data.audioBase64) {
        var decodedAudio = Utilities.base64Decode(data.audioBase64);
        var blob = Utilities.newBlob(
          decodedAudio,
          data.audioMimeType || "audio/webm",
          "Voice_" + (data.name || "lead") + "_" + new Date().getTime() + ".webm"
        );
        var file = DriveApp.createFile(blob);
        file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
        finalMessage += (finalMessage ? "\n\n" : "") + "🎤 Аудіозапис: " + file.getUrl();
      }

      var submittedAt = data.timestamp || new Date().toISOString();
      var targetRow = writeToFirstEmptyRow_(leadSheet, [
        submittedAt,
        data.name || "",
        data.contact || "",
        finalMessage,
        data.preference_pace || data.pace || "",
        data.preference_style || data.friendliness || "",
        data.preference_format || data.academic || "",
        data.preference_control || data.control || "",
        data.utm_source || "direct",
        data.utm_campaign || "none",
        data.selected_goal || "",
        data.selected_teacher || "",
        data.selected_link_category || "",
        data.cta_location || "",
        data.referrer || "direct",
        data.has_voice ? "Так" : "Ні",
        data.utm_medium || "none",
        data.utm_content || "none",
        data.utm_term || "none",
        submittedAt,
        data.visitor_id || "",
        data.session_id || ""
      ]);

      return ContentService.createTextOutput(JSON.stringify({ ok: true, row: targetRow }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    if (data.type === "analytics") {
      var analyticsSheetName = data.site === "pnmt" ? "PNMT Analytics" : "Analytics";
      var analyticsSheet = spreadsheet.getSheetByName(analyticsSheetName);
      if (!analyticsSheet) analyticsSheet = spreadsheet.insertSheet(analyticsSheetName);
      var analyticsHeaders = [
        "ServerTimestamp","ClientTimestamp","WeekKey","Site","Event","ControlType",
        "ElementID","Text","Href","Page","Referrer","VisitorID","SessionID","Sequence",
        "RegistrationID","Details","UTMSource","UTMMedium","UTMCampaign","UTMContent","UTMTerm"
      ];
      ensureAnalyticsHeaders_(analyticsSheet, analyticsHeaders);
      var details = data.details || {};
      writeToFirstEmptyRow_(analyticsSheet, [
        new Date(), data.client_timestamp || data.timestamp || new Date().toISOString(),
        data.week_key || "", data.site || "kolisnyk_academy", data.event || "",
        details.control_type || data.control_type || "", details.element_id || data.element_id || "",
        details.text || data.text || "", details.href || data.href || "", data.page || details.page || "",
        data.referrer || details.referrer || "", data.visitor_id || details.visitor_id || "",
        data.session_id || details.session_id || "", data.sequence || details.sequence || "",
        data.registration_id || "", JSON.stringify(details), data.utm_source || "direct",
        data.utm_medium || "none", data.utm_campaign || "none", data.utm_content || "none",
        data.utm_term || "none"
      ]);
      updateAnalyticsWeekly_(spreadsheet, data, details);
      return ContentService.createTextOutput(JSON.stringify({ ok: true }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    throw new Error("Unsupported request type");
  } catch (error) {
    return ContentService.createTextOutput(JSON.stringify({ ok: false, error: error.message }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}

function ensureAnalyticsHeaders_(sheet, headers) {
  if (sheet.getLastRow() === 0 || !sheet.getRange(1, 1).getValue()) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    sheet.setFrozenRows(1);
    return;
  }
  var first = String(sheet.getRange(1, 1).getDisplayValue() || "");
  if (first !== headers[0]) {
    sheet.insertRowBefore(1);
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  }
  sheet.setFrozenRows(1);
}

function ensureLeadAnalyticsHeaders_(sheet) {
  var headers = sheet.getRange(1, 21, 1, 2).getDisplayValues()[0];
  if (!headers[0]) sheet.getRange(1, 21).setValue("VisitorID");
  if (!headers[1]) sheet.getRange(1, 22).setValue("SessionID");
  sheet.setFrozenRows(1);
}

function updateAnalyticsWeekly_(spreadsheet, data, details) {
  var sheet = spreadsheet.getSheetByName("Analytics Weekly");
  if (!sheet) sheet = spreadsheet.insertSheet("Analytics Weekly");
  var headers = ["WeekKey","Site","Event","Control","Count","LastTimestamp"];
  ensureAnalyticsHeaders_(sheet, headers);
  var weekKey = data.week_key || "unknown";
  var site = data.site || "kolisnyk_academy";
  var eventName = data.event || "unknown";
  var control = details.text || data.text || details.href || data.href || details.target || "unknown";
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var lastRow = sheet.getLastRow();
    if (lastRow > 1) {
      var rows = sheet.getRange(2, 1, lastRow - 1, 6).getValues();
      for (var index = 0; index < rows.length; index += 1) {
        if (String(rows[index][0]) === String(weekKey) &&
            String(rows[index][1]) === String(site) &&
            String(rows[index][2]) === String(eventName) &&
            String(rows[index][3]) === String(control)) {
          sheet.getRange(index + 2, 5, 1, 2).setValues([[
            Number(rows[index][4] || 0) + 1,
            new Date()
          ]]);
          return;
        }
      }
    }
    var targetRow = firstEmptyRow_(sheet, headers.length);
    sheet.getRange(targetRow, 1, 1, headers.length).setValues([[
      weekKey, site, eventName, control, 1, new Date()
    ]]);
  } finally {
    lock.releaseLock();
  }
}


// Bloom Club payments are verified by a manager, never by the browser.
function saveBloomSubscription_(data) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Підписка');
  if (!sheet) throw new Error('Subscription sheet is not configured');
  var id = String(data.request_id || '');
  if (!/^bloom-[a-zA-Z0-9-]{8,80}$/.test(id)) throw new Error('Invalid request ID');
  var action = String(data.action || '');
  if (['register','report_payment'].indexOf(action) < 0) throw new Error('Invalid action');
  var name = String(data.name || '').trim().slice(0,120);
  var telegram = String(data.telegram || '').trim();
  var contact = String(data.contact || '').trim().slice(0,160);
  var validTelegram = /^@[a-zA-Z][a-zA-Z0-9_]{4,31}$/.test(telegram);
  var validContact = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact) || /^\+?\d[\d\s()-]{8,22}$/.test(contact);
  if (name.length < 2 || (!validTelegram && !validContact) || (telegram && !validTelegram)) throw new Error('Please provide a valid contact');
  var literal = function(value) { return "'" + String(value || ''); };
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var last = sheet.getLastRow();
    var found = last > 1 ? sheet.getRange(2,2,last-1,1).createTextFinder(id).matchEntireCell(true).findNext() : null;
    var row = found ? found.getRow() : 0;
    var now = new Date();
    if (!row) {
      if (action !== 'register') throw new Error('Register before reporting payment');
      row = firstEmptyRow_(sheet,14);
      sheet.getRange(row,1,1,14).setValues([[now,id,literal(name),literal(telegram),literal(contact),199,'Очікує оплати','','','','https://pay.mbnk.biz/8MUDiQb1R5fK','',literal(String(data.source || '').slice(0,500)),now]]);
      sheet.getRange(row,9).setFormula('=IF(H'+row+'="";"";EDATE(H'+row+';1)+MOD(H'+row+';1))');
      [1,8,9,10,14].forEach(function(column) {sheet.getRange(row,column).setNumberFormat('dd.MM.yyyy HH:mm');});
    } else if (action === 'report_payment') {
      var status = String(sheet.getRange(row,7).getValue());
      if (status === 'Очікує оплати') sheet.getRange(row,7).setValue('Клієнт повідомив про оплату');
      if (!sheet.getRange(row,10).getValue()) sheet.getRange(row,10).setValue(now);
      sheet.getRange(row,14).setValue(now);
    } else if (!sheet.getRange(row,8).getValue()) {
      sheet.getRange(row,3,1,3).setValues([[literal(name),literal(telegram),literal(contact)]]);
      sheet.getRange(row,14).setValue(now);
    }
    SpreadsheetApp.flush();
    return ContentService.createTextOutput(JSON.stringify({ok:true,request_id:id,row:row,payment_status:sheet.getRange(row,7).getValue()})).setMimeType(ContentService.MimeType.JSON);
  } finally { lock.releaseLock(); }
}


// Add this file to the EXISTING bound Apps Script. Add inside doPost's existing try block:
// if (data.type === 'payment_sync') return kaSyncMonobankPayment_(data);
// No shared secret or bank token is stored in Apps Script. Read authoritative data from our fixed Worker.
function kaSyncMonobankPayment_(envelope) {
  if(typeof envelope.orderId!=='string'||!/^[a-f0-9-]{36}$/.test(envelope.orderId)||typeof envelope.syncToken!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(envelope.syncToken))throw new Error('Invalid payment sync request');
  var verified=UrlFetchApp.fetch('https://kolisnyk-payments.4vyhoda4.workers.dev/api/payments/sync/'+envelope.orderId,
    {headers:{Authorization:'Bearer '+envelope.syncToken},muteHttpExceptions:true});
  if(verified.getResponseCode()!==200)throw new Error('Payment sync authentication failed');
  var data=JSON.parse(verified.getContentText());
  if(data.ok!==true||data.orderId!==envelope.orderId)throw new Error('Payment sync response mismatch');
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

// Run once from the Apps Script editor to authorize its outbound HTTPS scope.
function authorizePaymentSync() {
  UrlFetchApp.fetch('https://kolisnyk-payments.4vyhoda4.workers.dev/api/health');
}
