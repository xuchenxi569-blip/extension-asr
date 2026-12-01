#!/bin/bash
set -e
cd "$(dirname "$0")"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
command -v node >/dev/null || { echo '请先安装 Node.js 20+。'; exit 1; }
node -e 'if(+process.versions.node.split(".")[0]<20)process.exit(1)'
[ -f backend/.env ] || { cp backend/.env.example backend/.env; chmod 600 backend/.env; }
(cd backend && npm ci --omit=dev)
export ASR_INSTALL_ROOT="$PWD" ASR_NODE_PATH="$(command -v node)"
python3 <<'PY'
import os,plistlib,pathlib
root=os.environ['ASR_INSTALL_ROOT'];folder=pathlib.Path.home()/'Library/LaunchAgents';folder.mkdir(parents=True,exist_ok=True)
p={'Label':'com.extension-asr.backend','ProgramArguments':[os.environ['ASR_NODE_PATH'],root+'/scripts/supervisor.cjs'],'WorkingDirectory':root+'/backend','RunAtLoad':True,'KeepAlive':True,'ThrottleInterval':10,'ProcessType':'Background'}
with (folder/'com.extension-asr.backend.plist').open('wb') as f:plistlib.dump(p,f)
PY
uid="$(id -u)"
launchctl bootout "gui/$uid/com.extension-asr.backend" 2>/dev/null || true
launchctl bootstrap "gui/$uid" "$HOME/Library/LaunchAgents/com.extension-asr.backend.plist"
echo '已安装登录自启后台服务。若之前从 Terminal 启动过，请先停止旧进程，避免占用不同端口。'
