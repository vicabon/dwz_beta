# PROMPT 紀錄（PROMPT.md）

> 依循 `GEMINI.md` 規範 A：「將所有的prompts從頭到尾以及未來出現過的都記錄在PROMPT.md裡」。  
> 本檔案依時間順序完整保留本專案自初始至今的所有使用者 Prompt 原文，後續新增指令亦將持續附加於本檔末尾。

---

## Prompt #1 — 初始專案需求與規格

- **時間**：2026-11-27 20:11 (UTC+8)
- **規則依據**：`GEMINI.md`（規則 A～E）
- **原文內容**：

```text
完全遵守GEMINI.md

設計一個github page上可以部屬的github.io網頁
便於供電腦和Android/Iphone手機方便瀏覽的格式
另可運用css, python, javascript或任何程式語言
網頁包含

1. 允許使用者輸入 台股股票(ETF)與現金 為資產
或輸出本次輸入的台股股票(ETF)與現金紀錄 (.json or Android/Iphone手機都支援的格式)
或導入之前輸入的台股股票(ETF)與現金紀錄 (.json or Android/Iphone手機都支援的格式)

計算總共資產總額與總Beta值
0050 = 006208 = 00662 : Beta=1
00631L = 00685L : Beta=2
現金 : Beta=0

欄位有
Ticker	名稱	股數	現價	台幣總額	占比	Beta
可允許使用者輸入為Ticker與股數 其他自動帶出或計算出

台股股票股價 搜尋Google Finance, Yahoo Finance, 台灣證券交易所, or 任何權威有公信力的網站 做三方以上資料收盤價校對驗證
當天未收盤的股價會有波動 可依據最即時的或最準確的網站報價為基準

2. 完全複製 https://www.alphalab.site/fire Die with Zero Calculator 的設計
"你的淨資產"可直接由總資產總額帶入 但允許修改

先不要git add/commit
```

---

## 附錄：專案常駐規範（GEMINI.md）

```text
A. 將所有的prompts從頭到尾以及未來出現過的都記錄在PROMPT.md裡

B. 設計符合AI六層驗證框架 
階段 | 驗證重點 | 建議通過標準
1. 形式審查 | 結構、文件、命名與相依性 | 100% 必要欄位完整
2. 功能驗證 | 是否能正確觸發、呼叫工具、產生輸出 |核心測試案例通過率 ≥95%
3. 品質評估 | 正確性、完整性、可執行性 | 人工或 LLM Judge ≥4/5
4. 安全與治理 | 權限、資料洩漏、Prompt Injection | 零 Critical/High 風險
5. 穩定性與效能 | 延遲、失敗率、Token 與成本 | 成功率 ≥98%，P95 延遲符合 SLA
6. 實際成效 | 是否真的改善使用者工作 | A/B Test 達到預定改善幅度
 
C. 設計盡量能讓手機Android和Iphone也能輕易使用

D. 將每次所有產出結果紀錄在html與md檔案裡

E. 等我的指令先不要git add/commit與push
```

---

## Prompt #2 — CLEC 策略比對與總資產 10 年歷史回溯曲線圖

- **時間**：2026-11-27 21:22 (UTC+8)
- **規則依據**：`GEMINI.md`（規則 A～E）
- **原文內容**：

```text
"股票 / 現金占比"改成Beta=1, Beta=2, 與現金比 可比較是否符合James老師CLEC的策略
加入總資產"歷史回溯"曲線圖
可選擇顯示 5D 1M 3M 6M YTD 1Y 3Y 5Y 10Y 分佈
顯示計算區間的漲跌額度與回報率
且允許電腦用滑鼠或手機點選曲線上當天顯示數值
```

---

## Prompt #3 — 推送專案至 GitHub 倉儲

- **時間**：2026-11-27 21:36 (UTC+8)
- **規則依據**：`GEMINI.md`（規則 A、D、E）
- **原文內容**：

```text
git push上https://github.com/vicabon/dwz_beta.git
```

---

## Prompt #4 — 調整預設頁面資產組合

- **時間**：2026-11-27 21:45 (UTC+8)
- **規則依據**：`GEMINI.md`（規則 A～E，未指示推送前不執行 git add/commit/push）
- **原文內容**：

```text
預設頁面資產改成0050 006208 00662 00685L 與現金
```

---

## Prompt #5 — 提交並推送預設資產更新至 GitHub

- **時間**：2026-11-27 21:48 (UTC+8)
- **規則依據**：`GEMINI.md`（規則 A、D、E）
- **原文內容**：

```text
git add、commit 並 push 至 GitHub
```
