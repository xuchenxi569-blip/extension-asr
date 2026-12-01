#!/bin/bash
set -e
cd "$(dirname "$0")/backend"
export PATH="$(dirname "$PWD")/runtime:/opt/homebrew/bin:/usr/local/bin:$PATH"

fail() {
  printf '\n%s\n' "$1"
  read -r -p '按回车关闭窗口…' unused
  exit 1
}

command -v node >/dev/null 2>&1 || fail '请先安装 Node.js 20 或更高版本，再重新打开 start.command。'
node -e 'if (Number(process.versions.node.split(".")[0]) < 20) process.exit(1)' || fail 'Node.js 版本过低，需要 20 或更高版本。'
if [ ! -f .env ]; then
  cp .env.example .env
  printf '%s\n' '已创建 backend/.env；默认使用演示识别，真实转写请配置 API Key。'
fi
if [ ! -f node_modules/ws/package.json ]; then
  npm ci --omit=dev || fail '依赖安装失败，请检查网络后重试。'
fi
if node --input-type=module -e '
for (let port = 8787; port <= 8807; port++) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {signal: AbortSignal.timeout(500)});
    const data = await res.json();
    if (res.ok && data.service === "extension-asr-backend") {
      console.log(`已有转写服务：http://127.0.0.1:${port}，复用现有服务，请保持原启动窗口打开。`);
      process.exit(0);
    }
  } catch {}
}
process.exit(1);
'; then
  exit 0
fi
printf '\n%s\n' '正在启动转写服务。请保持此窗口打开。' 'Chrome 打开 chrome://extensions，开启开发者模式，加载 extension 文件夹。'
node src/index.js || fail '服务启动失败，请查看上方错误。'
