// Run ONLY after migration, staging acceptance and the old Render queue is drained.
// Reuses the existing bot token and retains Telegram pending updates.
const required=['BOT_TOKEN','TELEGRAM_WEBHOOK_SECRET','PUBLIC_API_URL'];
for(const key of required)if(!process.env[key])throw new Error(`Missing ${key}`);
if(process.env.TELEGRAM_WEBHOOK_SECRET.length<32||!/^https:\/\//.test(process.env.PUBLIC_API_URL))throw new Error('Invalid webhook configuration');
const base=`https://api.telegram.org/bot${process.env.BOT_TOKEN}`;
async function call(method,payload) {
 let response;
 try {response=await fetch(base+'/'+method,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),signal:AbortSignal.timeout(10000)});}catch{throw new Error('Telegram request failed; token omitted');}
 const data=await response.json();if(!response.ok||data.ok!==true)throw new Error(`Telegram ${method} failed (${data.error_code||response.status})`);return data.result;
}
const user=await call('getMe',{});
await call('setWebhook',{url:process.env.PUBLIC_API_URL.replace(/\/$/,'')+'/telegram',secret_token:process.env.TELEGRAM_WEBHOOK_SECRET,
 allowed_updates:['message','callback_query','chat_join_request','chat_member','my_chat_member'],drop_pending_updates:false,max_connections:10});
const webhook=await call('getWebhookInfo',{});
if(webhook.url!==process.env.PUBLIC_API_URL.replace(/\/$/,'')+'/telegram')throw new Error('Webhook verification failed');
console.log(JSON.stringify({ok:true,botId:user.id,username:user.username,webhook:webhook.url,pendingUpdates:webhook.pending_update_count}));
