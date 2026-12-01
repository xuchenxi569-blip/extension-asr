import {mkdirSync,readFileSync,writeFileSync,renameSync,readdirSync,existsSync} from 'node:fs';
import {resolve,join} from 'node:path';
export function createArchive({root=resolve('.'),fetcher=fetch}={}) {
 const dir=join(root,'archives');mkdirSync(dir,{recursive:true,mode:0o700});
 const configPath=join(root,'notion.json');let busy=false;
 const config=()=>{try{return JSON.parse(readFileSync(configPath,'utf8'))}catch{return {}}};
 const file=id=>{if(!/^[a-zA-Z0-9-]{1,100}$/.test(id))throw Error('INVALID_ARCHIVE_ID');return join(dir,id+'.json')};
 function save(job){const p=file(job.id);writeFileSync(p+'.tmp',JSON.stringify(job),{mode:0o600});renameSync(p+'.tmp',p)}
 function enqueue({id,title,url,mode='语音转写',events}){
  if(!events?.some(e=>e.type==='final'&&e.text?.trim()))return null;
  const p=file(id);if(existsSync(p))return JSON.parse(readFileSync(p,'utf8'));
  const job={id,title:String(title||'视频转写').slice(0,300),url:/^https?:\/\//.test(url||'')?url:'',mode,createdAt:new Date().toISOString(),events:events.filter(e=>e.type==='final'),status:'pending'};save(job);void drain();return job;
 }
 async function sync(job,c){
  async function api(path,body,method='POST'){
   const r=await fetcher('https://api.notion.com/v1'+path,{method,headers:{Authorization:`Bearer ${c.token}`,'Notion-Version':'2025-09-03','Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(30000)});
   if(!r.ok)throw Error(`Notion HTTP ${r.status}`);return r.json();
  }
  const found=await api(`/data_sources/${c.dataSourceId}/query`,{filter:{property:'会话标识',rich_text:{equals:job.id}},page_size:1});
  let page=found.results?.[0];
  if(!page)page=await api('/pages',{parent:{type:'data_source_id',data_source_id:c.dataSourceId},properties:{'标题':{title:[{text:{content:job.title}}]},'会话标识':{rich_text:[{text:{content:job.id}}]},'来源链接':{url:job.url||null},'识别方式':{select:{name:job.mode}},'转写时间':{date:{start:job.createdAt}}}});
  job.pageUrl=page.url;save(job);
  const texts=[];
  for(const e of job.events){const ms=Math.max(0,e.videoTimeMs??e.audioOffsetMs??0);const sec=Math.floor(ms/1000);const t=`[${Math.floor(sec/60)}:${String(sec%60).padStart(2,'0')}] ${e.text}`;for(let i=0;i<t.length;i+=1800)texts.push(t.slice(i,i+1800));}
  const existing=[];let cursor='';
  do{const r=await api(`/blocks/${page.id}/children?page_size=100${cursor?'&start_cursor='+encodeURIComponent(cursor):''}`,null,'GET');existing.push(...r.results.map(b=>(b.paragraph?.rich_text||[]).map(t=>t.plain_text??t.text?.content??'').join('')));cursor=r.has_more?r.next_cursor:'';}while(cursor);
  if(existing.length>texts.length||existing.some((t,i)=>t!==texts[i]))throw Error('Notion 内容已被修改，停止自动覆盖');
  for(let i=existing.length;i<texts.length;i+=50)await api(`/blocks/${page.id}/children`,{children:texts.slice(i,i+50).map(t=>({object:'block',type:'paragraph',paragraph:{rich_text:[{type:'text',text:{content:t}}]}}))},'PATCH');
  job.status='saved';delete job.error;save(job);
 }
 async function drain(){if(busy)return;const c=config();if(!c.token||!c.dataSourceId)return;busy=true;try{for(const name of readdirSync(dir).filter(n=>n.endsWith('.json'))){let j;try{j=JSON.parse(readFileSync(join(dir,name),'utf8'));if(j.status!=='saved')await sync(j,c);}catch{if(j){j.error='Notion 保存失败，将自动重试；检查连接权限和网络。';save(j)}}}}finally{busy=false}}
 const timer=setInterval(()=>void drain(),60000);timer.unref();void drain();
 return {enqueue,drain,status(id){const c=config();let job={};if(id){try{job=JSON.parse(readFileSync(file(id),'utf8'))}catch{}}return {status:job.status||'unknown',error:job.error||'',pageUrl:job.pageUrl||'',configured:Boolean(c.token&&c.dataSourceId),destination:c.databaseUrl||''}}};
}
