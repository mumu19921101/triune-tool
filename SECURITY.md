# 安全問題回報（Security Policy）

如果你發現 Triune Tool 有安全漏洞（例如可以繞過存取碼、遠端配對，或讀到不該讀的檔案），**請不要直接開公開的 Issue**，以免在修好之前被人利用。

請改用 GitHub 的私下回報功能：到這個倉庫的 **Security → Report a vulnerability**，寫下：

- 問題是什麼、會造成什麼影響
- 重現步驟
- 你使用的系統（Windows／macOS）和 Node.js 版本

收到後會盡快回覆，修好之後再公開說明。

> **English:** Please report vulnerabilities privately via **Security → Report a vulnerability** on this repository instead of opening a public issue.

## 設計上的安全範圍

- 控制台只監聽本機 `127.0.0.1`，每次啟動產生新的存取碼。
- 遠端只透過 Tailscale 私人網路，需要 6 位數配對碼（10 分鐘有效、只能用一次、輸錯 5 次作廢）。
- 遠端不能永久刪除或管理裝置；配對時記下的 Tailscale 帳號，之後每次都要相同。
- 看檔案、瀏覽資料夾時，路徑會先展開成真實位置（捷徑、junction、8.3 短檔名），再擋系統資料夾和控制台自己的資料夾；網路路徑（`\\電腦\分享`）和 `\\?\` 寫法一律不收。

以下是**刻意的設計**，不算漏洞（README 的「使用前請先了解」有說明）：

- 配對過的遠端裝置可以切換「全開」、改模型與資料夾設定，權限接近坐在主機前。
- GPT（Codex）在任何模式都不開沙盒。
- 「全開」模式下 AI 有很大的權限。
