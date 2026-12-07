# PrimeSub — Amazon Prime Video 日语字幕自动翻译中文（JP → ZH）

一套**零外部依赖**的完整方案（本地 Web 控制台 + Manifest V3 Chrome 扩展 + Tampermonkey 油猴脚本），用于在观看 **Amazon Prime Video** 日剧、动漫、综艺时，将原生日语字幕自动实时翻译为**简体中文 / 繁體中文**双语字幕，并支持 `0ms` 整集预翻译、音画精准同步与离线字幕文件批量翻译。

---

## 核心特性

- **音频精准同步 + `0ms` 零延迟双语浮层**
  - **显示时机锁死原生 DOM**：字幕的出现与消失严格跟随 Prime Video 官方日语字幕，彻底避免广告/片头时钟偏移造成的音画不同步。
  - **整集字幕轨拦截与后台预翻译**：自动拦截 Prime Video 的 `GetPlaybackResources` 及 `.ttml2` / `.dfxp` / `.vtt` 字幕轨，自动校准广告时钟偏移，按温和节流节奏在后台提前批量预翻后续台词，播放到对应句时直接 **`0ms` 命中内存缓存秒出**。
  - **Chrome 本机 AI 极速翻译**：支持自动调用 Chrome 内置端侧 `Translator` API，在 Mac 本机 ~20ms 完成翻译，零网络请求、永不限流。
  - **全屏兼容 & 实时样式同步**：支持全屏显示，可实时调节双语/仅中文、隐藏原生字幕框、字号、字体颜色、背景透明度、底部高度及 `简体 / 繁體` 切换。
- **免 API Key 开箱即用 + 多引擎容灾**
  - 默认内置 **Microsoft Bing 翻译（免费、免 Key、动漫/日剧翻法自然）**，并具备 **Bing → MyMemory → Google** 自动冷却容灾链。
  - 可选配置 **Gemini AI**、**OpenAI / DeepSeek**（支持上下文语境翻译）或本地 **Ollama**（100% 离线隐私）。
- **Web 控制台 & 学习工具**
  - **Live & Simulator**：内置 Prime Video 播放器模拟器、即时日语测试输入框、SSE 实时双语台词流，支持一键收藏生词和导出双语 SRT。
  - **File Studio**：拖入 Prime Video `.ttml` / `.xml` / `.dfxp` / `.srt` / `.vtt` 字幕文件（自动剥离日语 `<span tts:ruby="text">` 假名注音），一键批量翻译、行内编辑并导出双语 SRT / 纯中文 SRT / WebVTT。
  - **Glossary & Vocab**：自定义动漫人名/敬称术语表（如 `先輩 → 前辈`），收藏台词一键导出 **Anki CSV**。

---

## 目录结构

```text
prime-sub-translator/
├── server.js               # 零依赖 Node.js HTTP + SSE 后端服务（默认端口 3456）
├── package.json            # 项目脚本（npm start / npm test）
├── README.md               # 使用文档
├── lib/
│   ├── translator.js       # 多引擎翻译（Bing / MyMemory / Google / Gemini / OpenAI / Ollama）+ 批量预翻 + 429 冷却容灾
│   ├── subtitle-parser.js  # Prime Video TTML2 / DFXP XML（去假名注音）、SRT、WebVTT 解析与导出
│   └── store.js            # JSON 持久化存储（设置、术语表、翻译缓存、生词本、实时台词记录）
├── public/
│   ├── index.html          # Web 控制台主界面
│   ├── styles.css          # Prime Video 暗色影院风样式
│   └── app.js              # 前端交互逻辑（模拟器、SSE 实时台词、File Studio、术语表、设置）
├── extension/              # Chrome 扩展（Manifest V3，可直接加载）
│   ├── manifest.json       # 适配 primevideo.com、amazon.co.jp、amazon.com 等全路径
│   ├── interceptor.js      # MAIN 世界网络拦截器（捕获 GetPlaybackResources 与 TTML2/VTT）
│   ├── content.js          # DOM 音频锁定 + 时钟偏移校准 + 0ms 缓存 + 本机 AI + 双语浮层渲染
│   ├── background.js       # Service Worker（对接本地服务 + 离线独立 Bing/MyMemory 兜底）
│   ├── overlay.css         # 双语字幕浮层与原生字幕隐藏样式
│   ├── popup.html          # 扩展弹窗（实时诊断面板、样式调节、一键测试浮层）
│   └── popup.js            # 弹窗控制器
└── test/
    └── run-tests.js        # 自动化单元测试与 HTTP 接口集成测试
```

---

## 快速开始

### 环境要求
- **Node.js >= 18**（无需 `npm install`，零第三方依赖）
- **Google Chrome**（推荐最新稳定版）

### 第一步：启动本地 Web 服务
在终端运行：
```bash
cd ~/Desktop/prime-sub-translator
npm start
```
启动后会监听 **http://127.0.0.1:3456**。

> 注：即使不启动本地服务，Chrome 扩展也能独立运行并自动通过 Bing / MyMemory 翻译；启动本地服务后可获得持久化缓存、Web 实时台词本、术语表、AI 上下文引擎和批量字幕工作室。

### 第二步：在 Chrome 安装扩展
1. 在 Chrome 地址栏打开 `chrome://extensions`。
2. 打开右上角 **开发者模式（Developer mode）**。
3. 点击左上角 **加载已解压的扩展程序（Load unpacked）**。
4. 选择本项目的 **`extension`** 文件夹（即 `~/Desktop/prime-sub-translator/extension`）。

> 可选替代方案：打开 **http://127.0.0.1:3456** → **Connect Prime Video** 标签页，可直接下载配置好的 Tampermonkey 油猴脚本（`.user.js`）。

### 第三步：在 Amazon Prime Video 使用
1. 打开 Amazon Prime Video（`primevideo.com`、`amazon.co.jp`、`amazon.com` 等）并播放任意带日语字幕的视频。
2. 在播放器右上角字幕设置（💬）中**开启日语字幕（日本語）**。
   > ⚠️ **这一步必须做。** 不开启时中文字幕可能仍会显示，但会**比声音提前**：插件靠 Prime 画面上的日语字幕来对齐时间，读不到时只能按字幕文件的时间轴显示，无法校准广告和片头造成的偏移。每换一台电脑或浏览器，都请重新确认。
3. 画面下方会自动显示 **中文 + 日语双语字幕浮层**（全屏同样生效）。
4. 点击浏览器右上角 **PrimeSub** 扩展图标，可查看实时状态（捕获方式、预翻进度、延迟 ms），并快速开关浮层、隐藏原生字幕框、切换 `简体 / 繁體` 或调整字号。

---

## 同步与低延迟工作原理

```text
Prime Video 加载剧集
  ├─ interceptor.js（MAIN 世界）捕获 GetPlaybackResources / TTML2 字幕轨
  │    └─ 后台按每批 15 句温和预翻译 → 写入本地内存 & 磁盘缓存
  │
  └─ 播放时：Prime 官方 DOM 出现日语字幕（100% 锁死音频时钟）
       ├─ 自动用 DOM 台词校准 TTML 广告时钟偏移（ttmlOffsetMs）
       ├─ 命中预翻译缓存 ──────────────────→ 0ms 秒出中文浮层
       ├─ 未命中且 Chrome 本机 AI 就绪 ─────→ ~20ms 本机离线翻译
       └─ 否则走本地服务（Bing → MyMemory）→ 翻译并写入缓存
```

---

## 切换高级翻译引擎（可选）

打开 **http://127.0.0.1:3456** → **Settings**：
- **Microsoft Bing（默认）**：免 Key，日译中自然流畅，自动预热令牌并支持多引擎容灾。
- **MyMemory**：免 Key 备用引擎。
- **Gemini AI**：填入 Google AI Studio 免费 API Key，结合前 3～5 句上下文翻译动漫台词。
- **OpenAI / DeepSeek**：填入兼容 OpenAI 的 API Key、Base URL 与模型名。
- **Local Ollama**：在本机运行如 `qwen2.5:7b` 模型，完全离线零云端请求。

---

## 常见问题排查

1. **安装或更新扩展后画面没出现字幕**
   - 在 `chrome://extensions` 点击 PrimeSub 的刷新图标（↻），然后回到 Prime Video 标签页按 **`⌘ + R` 刷新页面**。
   - 确认播放器内已手动开启 **日语（日本語）CC 字幕**（画面内嵌硬字幕无法读取文本）。
2. **如何只看中文，不和 Prime 原生字幕重叠？**
   - 点右上角 **PrimeSub** 图标（或在 Web 端 Live 页面），勾选 **Hide Native Prime Captions** 即可隐藏原生字幕框（底层仍保留 DOM 同步），并可把显示模式改为 **Chinese Only** 或保留 **Dual (ZH + JP)**。
3. **中文字幕和声音不同步（字幕提前出现）**
   - 通常是没有开启 Prime 自带的日语字幕。在播放器字幕设置（💬）中选择 **日本語**，然后刷新页面。
   - 不想看到重复的日语字幕，请勾选 **Hide Native Prime Captions**，**不要**在播放器里关闭字幕，否则又会不同步。
4. **运行自动化测试**
   ```bash
   cd ~/Desktop/prime-sub-translator
   npm test
   ```

---

## 许可与声明

本项目以 [MIT 许可证](LICENSE)开源，与 Amazon、Microsoft、Google 均无关联。免 Key 的 Bing / Google 翻译使用非官方网页接口，可能随时失效；使用云端引擎时，字幕文本会发送给对应的翻译服务。请遵守各服务的使用条款，仅供个人学习使用。
