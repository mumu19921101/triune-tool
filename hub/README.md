# Triune Tool V0 協調器（hub）

單一協調器、單一寫入者，由 Claude 在對話中執行。Codex 和 Antigravity 只透過官方 CLI 被派工，只寫自己的工作資料夾。

```powershell
node D:\Triune-Tool\hub\tri.mjs help        # 全部指令
node D:\Triune-Tool\hub\tri.mjs doctor      # 體檢：付費工具是否停用、席位狀態
node --test D:\Triune-Tool\hub\test         # 自動測試（假代理，不花額度）
```

## 檔案
| 路徑 | 內容 |
|---|---|
| `tri.mjs` | 指令入口 |
| `lib/db.mjs` | SQLite（`tri.db`）、單一實例鎖 `.lock`、`request_id` 冪等、資料庫備份 |
| `lib/meeting.mjs` | 會議室：議題版次、第 1 輪封存、第 2 輪互評驗證、缺席暫停、blocker、決議 |
| `lib/task.mjs` | 工單 DAG、attempt 資料夾、獨占鎖、送審凍結雜湊、交叉驗收、STALE 連鎖 |
| `lib/release.mjs` | 候選包 → 使用者核准同一個 manifest → 寫入 `06_delivery/<release_id>`（只寫一次） |
| `lib/dispatch.mjs` | 派工：`codex exec`、`agy -p`，記錄四態回執、耗時、token |
| `lib/seat.mjs` | 席位登記與實測、體檢、試驗 6 報表 |
| `runs/` | 會議派工資料夾（briefing.md、reply.json、代理輸出紀錄） |
| `backups/` | 決議核准與交付前自動備份的資料庫 |

## 實作時定下的做法（規格沒寫明的部分）
- **代理只讀工作資料夾**：Antigravity 無人值守時不能讀工作區外的檔案。協調器把品牌快照與 `01_brief` 文件複製到 `_refs/`、前置成果複製到 `_inputs/`、受驗檔案複製到 `_subject/`，全部唯讀。不放寬代理權限。
- **輸入追蹤**：領工時記錄給了哪些輸入；送審時可用 `used` 縮小成實際用到的輸入。上游正式換版時，只有引用到「內容真的變了」的檔案的下游會變 STALE（同路徑同雜湊的檔案自動改指向新版）。
- **改版**：已核准的工單用 `task claim --revise` 開新版；新版核准前，舊核准版照常給下游使用（草稿不誤傷）。
- **使用者專屬動作**（核准決議、解除 blocker、處理缺席、強制釋放鎖、核准交付包）必須帶 `--as director --director-said "原話"`，原話逐字記進事件紀錄。協調器無法驗證身分，這條靠 Claude 只在使用者於對話中明確授權時才使用。
- **回執**：程式結束但沒寫 reply.json 記為 `acked`（收件未回覆）；格式不合格記為 `rejected`，該席位自動記缺席、會議暫停。

## V0 延後（V1 才做）
`expected_rev` 樂觀鎖、多寫入者競爭領工、MCP 入口、即時駕駛艙、Notion 同步。
