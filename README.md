# Extension ASR

Chrome 视频字幕侧边栏：自动提取网页原生字幕，没有字幕时由用户启动标签页音频转写。支持暂停/继续、时间戳、自动滚动、Markdown 导出与可选的 Notion 自动归档。

## 环境

- macOS Apple Silicon 或 Intel
- Node.js 20+（需包含 npm）、Google Chrome 116+
- 可选 Notion 集成和后台安装需要 Python 3

后端依赖为纯 JavaScript，不需要编译原生模块。其他系统可从 backend 运行 `npm ci && npm start`；`.command` 和后台安装仅用于 macOS。

## 快速开始

1. 下载源码并解压到固定目录，例如 `~/Applications/Extension-ASR`。不要在压缩包内运行。
2. `cp backend/.env.example backend/.env`，填写自己的识别配置。默认 `mock` **只会返回演示文字**。
3. `chmod +x start.command setup-notion.command install-background.command`，运行 `./start.command`。
4. Chrome 打开 `chrome://extensions`，开启开发者模式，加载项目内的 `extension` 文件夹，固定扩展图标。
5. 打开实际视频网页并播放，点击扩展。侧边栏自动尝试提取网页字幕；无字幕时点击“开始转写”。若 Chrome 提示本地网络访问，请允许。

顶部可选择多个网页，默认优先有声音的页面。转写期间可暂停/继续或停止。暂停不停止视频播放，已经上传的音频可能继续返回结果。停止后等待收尾，再自动归档。

正常启动会扫描 8787–8807 并复用已运行的同一后端。实际端口以日志为准；`GET /health` 的 `service` 应为 `extension-asr-backend`。

## 真实识别配置

在 `backend/.env` 中填写：

```dotenv
ASR_PROVIDER=openai-compatible
ASR_API_KEY=YOUR_API_KEY
ASR_BASE_URL=https://api.openai.com
ASR_MODEL=whisper-1
ASR_LANGUAGE=zh
```

接口按 `${ASR_BASE_URL}/v1/audio/transcriptions` 拼接，不要在基础地址末尾重复添加 `/v1`。使用其他兼容提供商时填写其基础地址与可用模型，侧边栏“跟随服务端设置”使用 `.env` 的模型。内置其他模型选项具有提供商特定性，并非所有账号可用。

修改识别配置后重启后端。健康接口成功并不代表真实音频识别成功，请实际播放视频验证字幕。

## Notion（可选）

1. 创建内部集成，赋予读取、插入、更新内容权限，并将目标数据库授权给集成。
2. 数据库使用以下字段：`标题`（title）、`会话标识`（text）、`来源链接`（url）、`识别方式`（select）、`转写时间`（date）。识别方式选项为“语音转写”和“网页字幕”。使用单一数据源数据库。
3. 运行 `./setup-notion.command`，输入数据库链接与自己的密钥（隐藏输入），脚本验证访问和字段后保存本机配置。
4. 完成转写或自动提取网页字幕后，全文先归档到 `backend/archives/`，后台尝试写入 Notion。失败每分钟重试；长文分批写入，重试时检查已有正文以避免重复。

未配置 Notion 也能转写和本地归档。不要上传 `notion.json` 或归档文件。当前自动归档在正常停止后完成；进程异常退出或强制重新转写可能丢失未收尾的内容。

## 常驻后台（macOS）

配置好 `.env` 后，先停止旧的 Terminal 后端，再运行 `./install-background.command`。使用 LaunchAgent 登录自启，退出自动恢复；无需一直打开 Terminal。锁屏可继续，睡眠期间暂停服务，注销会停止。不要移动安装目录。

日志为 `logs/backend.log`，按约 5 MB 轮转，保留当前文件及三份历史。

停止并卸载自启配置：

```sh
launchctl bootout gui/$(id -u)/com.extension-asr.backend
rm ~/Library/LaunchAgents/com.extension-asr.backend.plist
```

## 开发和验证

```sh
cd backend
npm ci
npm run build:content
npm test
```

修改内容脚本或依赖后需重新生成 `content.bundle.js`。修改扩展后在 `chrome://extensions` 重新加载，并刷新原视频网页。

## 隐私和已知限制

- 本仓库及发布包不包含 API Key、Notion 密钥、私人迁移包、录音、转写记录或日志；所有用户须自行配置。
- 音频转写会将捕获到的标签页音频发送给你配置的识别提供商。开启 Notion 配置后，字幕内容会发送到你授权的数据库。
- 网页字幕提取受站点、登录、跨域、字幕格式限制。不存在保证可提取所有视频字幕的能力。
- 时间戳优先映射视频进度；无视频时显示录音时间。ASR 为分段识别，时间为近似定位；暂停/停止时不足一个音频块的尾音可能未上传。
- 模拟交互、时间映射、归档重试测试和合成语音云端识别已验证；完整 Chrome 视频录音需使用者在自己的网页和权限环境下验证。
- 后端仅监听本机，适用于可信的本地单用户环境，不要通过公网代理暴露端口。

MIT License，见 LICENSE。
