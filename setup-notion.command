#!/bin/bash
set -e
cd "$(dirname "$0")/backend"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
command -v python3 >/dev/null || { echo '请先安装 Python 3。'; exit 1; }
python3 <<'PY'
import getpass,json,os,re,urllib.request,urllib.error
print('先创建 Notion 内部集成，并将目标数据库授权给它。')
print('数据库需包含：标题(title)、会话标识(text)、来源链接(url)、识别方式(select)、转写时间(date)。')
print('识别方式选项：语音转写、网页字幕。')
with open('/dev/tty','r+') as tty:
 tty.write('粘贴 Notion 数据库链接或 ID：');tty.flush(); value=tty.readline().strip()
m=re.search(r'([a-fA-F0-9]{32}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})',value)
if not m: raise SystemExit('未找到有效数据库 ID。')
db=m.group(1);token=getpass.getpass('粘贴集成密钥（输入隐藏）：').strip()
if not token:raise SystemExit('未输入密钥，未修改配置。')
headers={'Authorization':'Bearer '+token,'Notion-Version':'2025-09-03'}
def api(path):
 with urllib.request.urlopen(urllib.request.Request('https://api.notion.com/v1'+path,headers=headers),timeout=30) as r:return json.load(r)
try:
 database=api('/databases/'+db);sources=database.get('data_sources',[])
 if len(sources)!=1:raise SystemExit('目标数据库必须只有一个数据源，请使用独立数据库。')
 source=sources[0]['id'];schema=api('/data_sources/'+source).get('properties',{})
 expected={'标题':'title','会话标识':'rich_text','来源链接':'url','识别方式':'select','转写时间':'date'}
 if any(schema.get(k,{}).get('type')!=v for k,v in expected.items()):raise SystemExit('数据库字段不匹配，请按上面的字段和类型配置。')
except urllib.error.HTTPError as e:raise SystemExit('Notion 验证失败 HTTP '+str(e.code)+'：检查工作区、密钥和数据库授权。')
except (urllib.error.URLError,TimeoutError):raise SystemExit('网络连接失败，配置未更改。')
fd=os.open('notion.json.tmp',os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600)
with os.fdopen(fd,'w') as f:json.dump({'token':token,'dataSourceId':source,'databaseUrl':'https://www.notion.so/'+db.replace('-','')},f)
os.chmod('notion.json.tmp',0o600);os.replace('notion.json.tmp','notion.json')
print('已验证并保存。后台会在一分钟内补传待保存文稿，无需重启。')
PY
read -r -p '按回车关闭…' unused
