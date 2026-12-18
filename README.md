<p align="center"><img src="docs/logo.png" width="128" alt="Triune Tool"></p>

# Triune Tool｜三位 AI 協作聊天室

> **English:** Triune Tool is a local, browser-based chat room where you work with three AI coding agents at once (Claude Code, OpenAI Codex and Google Antigravity). They discuss together, or you hand a job to one of them. It is built for video, design and creative studios, not just developers. Everything runs on your own computer with your own subscriptions. It only launches the unmodified official CLIs that you install and sign in to yourself; it never reads or forwards login tokens. Use your own account only, do not share access, and follow each vendor's terms. Not affiliated with Anthropic, OpenAI or Google. The interface and docs are in Traditional Chinese.

Triune Tool 是裝在你自己電腦上的 AI 聊天室：你和三位 AI（Claude、GPT、Anti）在同一個畫面討論，也可以把工作派給其中一位去做。它是為影像、設計、創意工作室設計的，不用會寫程式也能用。

![畫面截圖](docs/screenshot.png)

## 特色

- **三位一起討論**：在主控討論室用 `@claude`、`@gpt`、`@anti` 點名，或 `@all` 請三位一起回答；可以選「平行」各自回答，或「互評」看彼此意見。
- **一對一分視窗**：每位 AI 有自己的視窗，直接交辦工作。
- **權限三段**：每個視窗各自切換「討論｜動手｜全開」。
- **擋花錢的動作**：不管哪個模式，會扣款、扣點數的工具一律擋下。
- **共享記憶**：三位共用一本專案筆記本，可以審核、整理、還原。
- **輸出／來源**：指定 AI 要去哪裡找資料、成果放哪裡，每位一個資料夾。
- **手機遠端**：搭配 Tailscale，在外面用手機也能操作（選配）。
- **全部在本機**：專案、對話、記憶都存在你的電腦，不上傳到任何伺服器。

## 需要準備

| 項目 | 說明 |
|---|---|
| Windows 10／11 或 macOS | |
| [Node.js](https://nodejs.org) 22.13 以上 | 沒裝的話安裝程式會問你要不要自動裝；本專案不需要 `npm install`，沒有任何外部套件 |
| 三位 AI 至少一位 | Claude Code、Codex、Antigravity（agy），用**你自己的**訂閱帳號登入 |
| FFmpeg（選配） | 讓 AI 能看影片、抽畫面 |
| Tailscale（選配） | 想用手機、平板遠端操作時才需要 |

詳細的安裝步驟（含各 AI 的安裝方式）請看 **[安裝說明.md](安裝說明.md)**。

## 快速開始

1. 下載：按這個頁面上方的 **Code → Download ZIP**，解壓縮到固定位置（例如 `D:\Triune-Tool` 或「文件」底下）。
   會用 git 的話：`git clone https://github.com/<你的帳號>/triune-tool.git`
2. 安裝：
   - **Windows**：雙擊 `安裝.cmd`，照畫面按 Y。
   - **Mac**：打開「終端機」，輸入 `bash` 加一個空格，把 `安裝.command` 拖進視窗，按 Enter。
   - 沒有 Node.js 會問你要不要自動安裝；裝好後會在桌面放捷徑，並問你要不要直接打開控制台。
3. 之後每次：雙擊桌面的「Triune Tool」，瀏覽器會自動打開。

詳細步驟和常見問題見 [安裝說明.md](安裝說明.md)。

## ⚠ 使用前請先了解

- **「全開」模式下，AI 幾乎什麼都能做**，包括刪除、搬移檔案和修改原始素材（只擋會花錢的動作）。只在你信任這個工作、而且有備份時才打開。
- **「討論」「動手」模式**對 Claude 和 Anti 有系統層級的保護；**GPT（Codex）在任何模式都不開沙盒**，只靠指示約束，理論上可以執行指令、改檔案。
- **遠端配對後，那台裝置的權限幾乎等於坐在主機前**：可以聊天、派工、切換「全開」、改模型與資料夾設定，也能瀏覽和查看這台電腦的檔案（系統資料夾除外）。只配對你自己的裝置，手機要設螢幕鎖；裝置遺失時，回到主機在設定裡移除它。遠端不能做的只有永久刪除和管理裝置。
- AI 的用量和費用由你自己的帳號負擔；本工具不提供任何帳號或額度。
- 控制台只在本機 `127.0.0.1` 開放並需要存取碼；遠端連線只走 Tailscale 的私人網路。

## 📋 使用條件（請務必遵守）

Triune Tool 只是在你自己的電腦上，執行你自己安裝並登入的官方程式（Claude Code、Codex、Antigravity），不提供任何 AI 服務。三家的條款各有規定，使用時請遵守：

1. **每個人用自己的帳號**：不要把你的 AI 帳號、這台電腦的 Triune Tool，或配對好的裝置給別人使用，也不要架設成服務讓別人透過你的訂閱使用 AI。Anthropic 和 OpenAI 都禁止共用或代理訂閱。
2. **不要讀取或轉用登入憑證**：本工具不會讀取、儲存或轉送任何登入憑證（token）。如果你修改或擴充本工具，也請不要加入這類功能。
3. **不要修改三家的官方程式**：本工具一律呼叫原版程式。
4. **AI 做的事由你負責**：用遠端裝置派工時也一樣。Antigravity 的條款明確寫了這一點。
5. **資料使用設定**：各家可能預設會用你的對話改進服務（例如 Antigravity），需要的話請到各家的設定裡關閉。

各家條款可能會更新，請以官方最新版本為準：
[Claude Code 法律與合規](https://code.claude.com/docs/en/legal-and-compliance)・[Anthropic 使用政策](https://www.anthropic.com/legal/aup)・[OpenAI 使用條款](https://openai.com/policies/terms-of-use/)・[OpenAI 使用政策](https://openai.com/policies/usage-policies/)・[Google Antigravity 條款](https://antigravity.google/terms/)

## 資料夾結構

```text
triune-tool/
├── 安裝.cmd / 安裝.command                  # 安裝檢查＋建立桌面捷徑（Windows／Mac）
├── Triune Tool.cmd / .command              # 啟動（Windows／Mac）
├── 安裝說明.md
├── 遠端連線說明.md                          # 手機／平板遠端控制（選配）
├── CLAUDE.md                               # 給 Claude 的工作規則
├── hub/                                    # 控制台程式；資料庫與對話第一次執行時自動建立
├── templates/                              # 專案範本；_demo_brand 是虛構示範品牌
└── projects/<專案>/                         # 第一次建專案時自動建立（不會進 git）
```

## 開發

```text
node --test hub/test       # 自動測試（用假 AI，不花額度）
```

沒有任何外部套件，只用 Node.js 內建功能。

## 免責聲明

本專案是個人開發的開源工具，與 Anthropic、OpenAI、Google 沒有任何關係，也未經它們認可。Claude、Codex、ChatGPT、Antigravity、Gemini 是各自公司的商標。本工具不提供 Claude、ChatGPT 或 Gemini 的存取權，只搭配你自己安裝、登入的官方程式使用。使用本工具時，請同時遵守各 AI 服務的使用條款（見上方「使用條件」）。本專案依「現狀」提供，不負任何擔保責任。

## 授權

[MIT License](LICENSE) © 2026 CHEN, MU-YAO

發現安全問題請看 [SECURITY.md](SECURITY.md)。
