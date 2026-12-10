// Add to the EXISTING bot Apps Script project; keep its secret check and existing actions.
// In its authorized action dispatcher add:
// if (data.action === "get_results_history") return jsonResponse({ok:true,results:getResultsHistoryByTelegramId(data.telegram_id)});
// jsonResponse is illustrative: use the existing project JSON response helper.
function getResultsHistoryByTelegramId(telegramId) {
  const participant = getParticipantByTelegramId(telegramId);
  if (!participant) return [];
  const source = resolveSourceForParticipant(participant);
  return source ? pnmtBotHistoryResults_(source) : null;
}

function pnmtBotHistoryResults_(source) {
  const id=String(source.RegistrationID || "");
  if(!id)return [];
  const cache=CacheService.getScriptCache(),cacheKey="pnmt_history_results_v1_"+credentialDigestHex_(id).slice(0,32);
  const cached=cache.get(cacheKey);
  if(cached)return JSON.parse(cached);
  const sheet=getSourceSheet().getParent().getSheetByName("Answers");
  if(!sheet || sheet.getLastRow()<2)return [];
  const headers=sheet.getRange(1,1,1,sheet.getLastColumn()).getValues()[0].map(String);
  const idColumn=headers.indexOf("RegistrationID")+1;
  if(!idColumn)throw new Error("Відсутня колонка RegistrationID у відповідях.");
  const matches=sheet.getRange(2,idColumn,sheet.getLastRow()-1,1).createTextFinder(id).matchEntireCell(true).findAll();
  if(!matches.length)return [];
  const rowNumbers=matches.map(function(r){return r.getRow();}).sort(function(a,b){return a-b;}),blocks=[];
  rowNumbers.forEach(function(n){const last=blocks[blocks.length-1];if(last && n===last[1]+1)last[1]=n;else blocks.push([n,n]);});
  const attempts={};
  blocks.forEach(function(block){
    sheet.getRange(block[0],1,block[1]-block[0]+1,headers.length).getValues().forEach(function(values){
      const row={};headers.forEach(function(h,i){row[h]=values[i];});
      if(String(row.RegistrationID)!==id)return;
      const attemptId=String(row.AttemptID || "");if(!attemptId)return;
      const received=new Date(row.ServerReceivedAt || row.Timestamp);
      if(isNaN(received.getTime()))return;
      const version=attemptId.startsWith("pnmt-")?attemptId.split(":")[0]:"legacy";
      // The October deployment version was named on October 30; its exam was October 31.
      const eventDates={"pnmt-2026-12-05":"2026-12-05","pnmt-2026-10-30":"2026-10-31"};
      const versionDate=/^pnmt-(\d{4}-\d{2}-\d{2})/.exec(version);
      const eventDate=eventDates[version] || (versionDate && versionDate[1]) || Utilities.formatDate(received,"Europe/Kiev","yyyy-MM-dd");
      const a=attempts[attemptId] || (attempts[attemptId]={exam_date:eventDate,exam_version:version,received:received.getTime(),scores:{},counts:{},questions:{}});
      a.received=Math.max(a.received,received.getTime());
      const key={ukrainian:"ukr",math:"math",history:"history",english:"english",biology:"biology"}[row.Subject];
      if(!key)return;
      const question=key+":"+String(row.QuestionNumber);
      if(a.questions[question])throw new Error("Збережені відповіді потребують перевірки адміністратора.");
      a.questions[question]=true;
      a.scores[key]=(a.scores[key] || 0)+Number(row.Points || 0);
      a.counts[key]=(a.counts[key] || 0)+1;
    });
  });
  const complete=Object.values(attempts).sort(function(a,b){return a.exam_date.localeCompare(b.exam_date) || a.received-b.received;});
  const results=complete.map(function(latest){
  const fourth=latest.counts.biology?"biology":"english";
  const expected={ukr:30,math:22,history:30};expected[fourth]=fourth==="biology"?29:32;
  if(Object.keys(expected).some(function(key){return latest.counts[key]!==expected[key];}))throw new Error("Спроба збережена не повністю. Зверніться до організаторів.");
  const result={ukr:latest.scores.ukr,math:latest.scores.math,history:latest.scores.history,english:fourth==="english"?latest.scores.english:"",biology:fourth==="biology"?latest.scores.biology:"",fourth_subject:fourth,exam_date:latest.exam_date,exam_version:latest.exam_version};
  return result;
  });
  cache.put(cacheKey,JSON.stringify(results),60);
  return results;
}
