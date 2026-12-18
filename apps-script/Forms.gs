function verifiedForm_(envelope) {
  // PNMT still sends public telemetry directly to this shared web app.
  if (envelope.type === 'analytics' && envelope.site === 'pnmt') {
    var telemetry = validateForm_(envelope, JSON.stringify(envelope).length, 'pnmt');
    if (typeof telemetry.session_id !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(telemetry.session_id)) throw Error('Invalid session');
    var cache = CacheService.getScriptCache();
    var key = 'pnmt-events:' + Math.floor(Date.now() / 60000);
    var sessionKey = key + ':' + telemetry.session_id;
    var lock = LockService.getScriptLock();
    lock.waitLock(3000);
    try {
      var total = Number(cache.get(key) || 0);
      var count = Number(cache.get(sessionKey) || 0);
      if (total >= 600 || count >= 60) throw Error('Too many events');
      cache.put(key, String(total + 1), 120);
      cache.put(sessionKey, String(count + 1), 120);
    } finally {
      lock.releaseLock();
    }
    return telemetry;
  }
  if (typeof envelope.payload !== 'string' || envelope.payload.length > 16850000 ||
      typeof envelope.receipt !== 'string' || !/^[a-f0-9]{64}$/.test(envelope.receipt)) throw Error('Invalid envelope');
  var digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, envelope.payload, Utilities.Charset.UTF_8)
    .map(function(b) { return ('0' + (b & 255).toString(16)).slice(-2); }).join('');
  var response = UrlFetchApp.fetch('https://kolisnyk-payments.4vyhoda4.workers.dev/api/forms/verify', {
    method:'post', contentType:'application/json', payload:JSON.stringify({receipt:envelope.receipt,digest:digest})
  });
  if (JSON.parse(response.getContentText()).ok !== true) throw Error('Invalid receipt');
  return validateForm_(JSON.parse(envelope.payload), envelope.payload.length, 'kolisnyk_academy');
}

function validateForm_(data, length, site) {
  if (data.type !== 'lead' && data.type !== 'analytics') throw Error('Invalid type');
  Object.keys(data).forEach(function(key) {
    if (key === 'audioBase64' || key === 'details' || data[key] == null) return;
    if (!['string','boolean','number'].includes(typeof data[key]) ||
        String(data[key]).length > (key === 'message' ? 12000 : 2048)) throw Error('Invalid field');
  });
  if (data.type === 'analytics') {
    if (length > 16384 || typeof data.event !== 'string' || !/^[a-zA-Z0-9_ -]{1,80}$/.test(data.event)) throw Error('Invalid event');
    if (!data.details || typeof data.details !== 'object' || Array.isArray(data.details)) throw Error('Invalid details');
    data.site = site;
  } else {
    if (typeof data.name !== 'string' || !data.name.trim() || data.name.length > 120 ||
        typeof data.contact !== 'string' || !data.contact.trim() || data.contact.length > 160 ||
        /[\x00-\x1f]/.test(data.name + data.contact) || typeof data.message !== 'string') throw Error('Invalid contact');
    data.timestamp = new Date().toISOString();
    data.has_voice = Boolean(data.audioBase64);
  }
  return data;
}

function safeCell_(value) {
  if (value instanceof Date || typeof value === 'number') return value;
  if (typeof value !== 'string') throw Error('Invalid cell');
  return /^[\s\uFEFF]*[=+@-]/.test(value) ? "'" + value : value;
}

function voiceBlob_(data) {
  var encoded = data.audioBase64;
  if (typeof encoded !== 'string' || encoded.length > 16777216 || encoded.length % 4 ||
      /[^A-Za-z0-9+/=]/.test(encoded) || typeof data.audioMimeType !== 'string') throw Error('Invalid audio');
  var mime = data.audioMimeType.split(';')[0].trim().toLowerCase();
  var bytes = Utilities.base64Decode(encoded);
  var prefix = bytes.slice(0,12).map(function(b) {return b & 255;});
  var extension;
  if (mime === 'audio/webm' && prefix.slice(0,4).join() === '26,69,223,163') extension = 'webm';
  if (mime === 'audio/ogg' && prefix.slice(0,4).join() === '79,103,103,83') extension = 'ogg';
  if (mime === 'audio/mp4' && prefix.slice(4,8).join() === '102,116,121,112') extension = 'm4a';
  if (!extension || bytes.length < 32 || bytes.length > 12582912) throw Error('Invalid recording');
  return Utilities.newBlob(bytes,mime,'Voice_' + Utilities.getUuid() + '.' + extension);
}
