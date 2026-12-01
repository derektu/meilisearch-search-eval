# 搜尋改用 SQLite FTS5 的評測（#407）

本報告評估 XR Collector 的搜尋能不能只用 SQLite FTS5，不再附帶 Meilisearch。判斷標準有兩條：搜尋要準；記憶體不隨文件數量增加。搜尋片段（snippet）只要能用，好壞不計分。

結論是採用 F2（只用 FTS5）加上英文查詢的 A 規則，實作票為 #408。機器可讀的數字在同目錄的 `summary.json`，由 `tools/report-407.mjs` 從 `results/` 產生。

## 方案

| 代號 | 做法 |
| --- | --- |
| B4 | 目前產品：Meilisearch＋常駐記憶體的中文片段索引 |
| F1 | Meilisearch 照舊，中文片段索引改放 SQLite FTS5（兩字一組） |
| F2 | 只用 FTS5：兩字一組的中文片段索引，加上一張詞索引（COCT 切出的中文詞與英文字）以 bm25 排序 |
| M1 | 不用 SQLite，在 Meilisearch 多存一個兩字一組的欄位 |

M1 不做：Meilisearch 每個欄位只索引前約 65,535 個位置，長文件放不下兩字一組的欄位。

F2 的英文查詢比較三種做法：

| 代號 | 做法 |
| --- | --- |
| F2 基本 | 完全相符、最後一字前綴，以及依長度容錯的拼錯候選字 |
| A | 照 Meilisearch 文件的規則，用 SQLite 字表實作（見下節） |
| B | 用 SymSpell（Rust `symspell` 0.5.2 編成 WASM）的 `lookup_compound` 先修正查詢，再交給 F2 基本 |

## 結論

- **採用 F2＋A。** 三組標註測資與目前產品相同；大規模下中文命中集合與暴力掃描全部一致；長文件的查詢從秒級降到百毫秒級；JS heap 固定在約 144 MB，不隨文件數增加；英文查詢與 Meilisearch 的差異是三種英文做法中最小的。
- **B 不採用。** 字典常駐約 127 MB（20 萬篇短文）到 211 MB（1.2 萬篇長文），而且會把索引裡沒有的公司名改成別的字，準確度比 F2 基本還差。
- **F1 不採用。** 它解決了常駐記憶體，但留著 Meilisearch，長文件查詢仍是秒級。

## A 規則

| 規則 | 例子 |
| --- | --- |
| 英文字在字母與數字交界處切開，建索引與查詢用同一套切法 | `8point3` → `8 point 3` |
| 同一個字拆出的字母與數字片段必須相鄰，不做前綴比對 | `usb4` 命中「usb 4」「usb 4.0」 |
| 相鄰查詢字可以併成一個字，算 1 個錯 | `Mee Go` 命中「meego」 |
| 一個查詢字可以拆成兩個相鄰的字，兩半都必須是索引裡的字，算 1 個錯 | `JPMorgan` 命中「jp morgan」 |
| 4 個字母以下不容錯，5～8 個容 1 個錯，9 個以上容 2 個錯 | `Nvdia` 命中「nvidia」 |
| 開頭字母錯算 2 個錯 | `Bindows` 不命中「windows」 |
| 最後一個查詢字允許前綴加拼錯 | `semicondcu` 命中「semiconductor」 |
| 純數字不做拼錯比對 | `20240` 不命中「20241」 |

拼錯候選字來自一張只收 4 個字母以上純英文字的字表，每個字記錄出現在幾篇文件；文件更新或刪除時同步扣除。每個查詢字最多取 100 個候選，依文件數排序。

## 正確性：三組標註測資

| 測資 | 方案 | 應命中 | 不應命中卻命中 | 排序案例 |
| --- | --- | --- | --- | --- |
| zh-semantics-v1 | B4 | 38/38 | 0 | 1/1 |
| zh-semantics-v1 | F2＋A | 38/38 | 0 | 1/1 |
| real-34-v1 | B4 | 49/50 | 0 | — |
| real-34-v1 | F2＋A | 49/50 | 0 | — |
| zh-contiguous-holdout-v1 | B4 | 63/63 | 0 | — |
| zh-contiguous-holdout-v1 | F2＋A | 63/63 | 0 | — |

F2＋A 每一題的命中集合與 B4 相同；排序不同的題數為 4、12、3，來自 bm25 與 Meilisearch 排序規則的差異。real-34 漏的一題是錯字「台績電」，兩者都找不到。F1 每題的回應與 B4 完全相同。

產品的真實引擎搜尋測試改接 F2＋A 後，12 題通過 11 題。不通過的一題是拼錯命中時 `<mark>` 的長度：Meilisearch 標出使用者打的字數，F2 標出文件裡的整個字。

## 規模（Mac）

語料是本機的嘉實／MoneyDJ 財經新聞。短文件取 20 萬篇；長文件把同一天的新聞串接成逐字稿的長度，共 12,125 篇，總字數約為短文件的兩倍。查詢共 770 題：624 題含中文（三組測資、財經百科詞條、新聞抽出的公司名與片段、最壞情況），146 題純英文。中文的標準答案由離線暴力字串掃描產生，逐篇比對命中集合。

執行環境：Mac arm64，Node 22.23.2，SQLite 3.51.3。延遲是同一題連查 4 次的後 3 次；第一次查詢的數字在 `summary.json`。

**20 萬篇短文件**

| 項目 | B4 | F1 | F2＋A |
| --- | --- | --- | --- |
| 索引大小 | 6.4 GB | 7.8 GB | 2.3 GB |
| 全量建立 | 4.6 分 | 6.6 分 | 4.5 分 |
| JS heap（查詢後） | 3,138 MB | 156 MB | 144 MB |
| 程序 RSS（查詢後） | 3,720 MB | 959 MB | 1,418 MB |
| 中文查詢 中位數／p95 | 68／648 ms | 54／667 ms | 39／278 ms |
| 英文查詢 中位數／p95 | 3.4／67 ms | 3.4／62 ms | 5.8／52 ms |
| 單篇更新 中位數／最慢 | — | 0.4／2.4 ms | 1.5／21 ms |
| 中文命中與暴力掃描不一致 | — | 0 題 | 0 題 |

**1.2 萬篇長文件**

| 項目 | B4 | F1 | F2＋A |
| --- | --- | --- | --- |
| 索引大小 | 7.0 GB | 8.9 GB | 3.2 GB |
| 全量建立 | 10.0 分 | 12.2 分 | 5.4 分 |
| JS heap（查詢後） | 1,537 MB | 160 MB | 144 MB |
| 程序 RSS（查詢後） | 5,658 MB | 848 MB | 692 MB |
| 中文查詢 中位數／p95 | 2,248／4,049 ms | 1,929／3,551 ms | 145／261 ms |
| 英文查詢 中位數／p95 | 7／4,500 ms | 8.4／4,080 ms | 12.7／251 ms |
| 單篇更新 中位數／最慢 | — | 19／88 ms | 47／259 ms |
| 中文命中與暴力掃描不一致 | — | 0 題 | 0 題 |

B4 的啟動另外要把每篇文件的內容雜湊與 Vault 比對一次，20 萬篇要 64 秒、長文件要 87 秒。這一步屬於 #406 的文件目錄，F2 的數字不含它，所以表中不列啟動時間。

### 查詢後的程序記憶體

F2 的 JS heap 在每一級都是 144 MB，但查詢後的程序 RSS 隨規模上升：以 F2 基本規則量測，短文件 1 萬、5 萬、10 萬、20 萬篇分別是 784、963、1,104、1,397 MB（`results/407-scale-1/`）。以 A 規則在 20 萬篇上把 770 題連跑三輪，RSS 停在 1.0～1.1 GB，不再上升；關閉資料庫後也不下降。這是查詢時 SQLite 原生配置的最高用量被 allocator 保留，不是外洩；最高用量本身隨語料變大，來源最可能是高頻兩字組與單字前綴查詢讀入的整段 doclist。#408 在 App 程序裡量這一項。

## 英文查詢

範圍是 F2 基本與 Meilisearch 結果不同的 62 題英文查詢，在最大兩級上逐題比較命中集合。「只有 Meilisearch 命中」與「只有 F2 命中」是文件篇數的合計。

| 項目 | F2 基本 | A | B |
| --- | --- | --- | --- |
| 短文件：與 Meilisearch 完全相同的題數 | 45 | 57 | 43 |
| 短文件：只有 Meilisearch 命中 | 1,178 | 1,020 | 1,178 |
| 短文件：只有 F2 命中 | 1,534 | 1,027 | 2,478 |
| 長文件：只有 Meilisearch 命中 | 489 | 2 | 490 |
| 長文件：只有 F2 命中 | 4,685 | 607 | 4,727 |
| 查詢中位數 短／長 | 32／158 ms | 9／142 ms | 37／155 ms |
| 常駐記憶體增加 | — | 0 | 127／211 MB（WASM） |

- 短文件 A 剩下的 1,020 篇全部來自一題常見的財報縮寫：兩邊都命中超過 1 萬篇，在 1 萬筆上限內取了不同的文件。
- 長文件 A 剩下的 2 篇來自一題四個字的產品名稱。
- A 找回的題目包括公司名的拆字與併字、拼錯（例如 real-34 的 `Nvdia`、`Windwos`）、字母與數字相連的公司名，並排除型號或代號拆成字母與數字後，數字散落在文件各處造成的雜訊。
- 長文件「只有 F2 命中」的 607 篇，大多在 F2 基本就已存在，例如單字的公司名與縮寫查詢，三種做法的數字相同。長文件常超過 6 萬字，抽樣中一半以上的命中位置在 6 萬字之後，最可能是 Meilisearch 的 65,535 位置上限；其餘的原因未確認。
- B 的 SymSpell 不改字典裡已有的字，所以語料中本身出現過的錯字（`nvdia`、`windwos`）不修；`lookup_compound` 不會把兩個正確的字併起來，被拆成兩個字的公司名找不回來；索引裡沒有的公司名與縮寫會被改成相近的常見字，例如四個字母的縮寫被改成三個字母的另一個字。

## 目前產品的兩個問題

- **長文件後段的英文字搜不到。** Meilisearch 每個欄位只索引前約 65,535 個位置，超過約 8 萬字的文件，後段的英文字幾乎搜不到。F2 沒有這個限制。
- **長文件的結果頁慢。** 產品取當頁結果時，向 Meilisearch 要回每篇的完整正文與命中位置，再對整篇正文做正規化來產生 snippet（`src/domain/search/meilisearch-backend.ts`）。長文件上中文查詢中位數因此是 2.2 秒。F2 只對當頁結果逐段尋找命中，不對整篇正規化。

## Windows

在 Windows 11 ARM64 的 VM（Parallels，4 vCPU、32 GB）上，用同一份語料、查詢與程式重建 F2＋A 的索引並量測。Node 22.22.3 與 SQLite 3.51.3 是 x64 版本，在 ARM64 上模擬執行，數字不代表原生 x64 的速度。

| 項目 | 20 萬篇短文件 | 1.2 萬篇長文件 |
| --- | --- | --- |
| 索引大小 | 2.3 GB（與 Mac 相同） | 3.2 GB（與 Mac 相同） |
| 全量建立 | 12.7 分 | 12.4 分 |
| JS heap（查詢後） | 145 MB | 145 MB |
| 程序 RSS（查詢後） | 830 MB | 399 MB |
| 中文查詢 中位數／p95 | 115／1,713 ms | 363／640 ms |
| 英文查詢 中位數／p95 | 16／206 ms | 27／479 ms |
| 單篇更新 中位數／最慢 | 4.4／40 ms | 111／508 ms |
| 中文命中與暴力掃描不一致 | 0 題 | 0 題 |

中文命中與 Mac 一樣全部符合標準答案，建立與查詢時間約為 Mac 的 2.5～3 倍。程序 RSS 低於 Mac，因為 Windows 回報的是會被系統修剪的 working set。長文件有一題四字的財經詞條，四次查詢分別是 1.8、18.2、5.7、0.5 秒，在 Mac 上穩定在 0.16 秒左右，屬於 VM 的不穩定，不列入結論。

## 最慢的查詢

兩個平台最慢的都是單一常見字，例如「月」「元」「上」，在 20 萬篇短文件都命中超過 1 萬篇。F2＋A 在 Mac 約 0.6～1.0 秒（B4 約 0.65 秒），在 Windows VM 是 5～10 秒。一題含數字的財經詞條在兩種做法都約 1.3 秒。這類查詢讀入最大量的 doclist，最可能也是查詢後 RSS 最高用量的來源。

## 未解決與交給 #408 的事

- 查詢後的程序 RSS 隨語料規模上升，單一常見字查詢最慢（見上兩節）。要在 App 程序裡量，必要時限制高頻查詢讀入的資料量。
- 長文件上 F2 比 Meilisearch 多命中的文件，有一部分原因未確認。
- 債券代碼這類字母與數字混合的代碼，拆開後的字母段會被最後一字的前綴比對命中，例如一題三個字母的縮寫在長文件多 29 篇。
- 量測用 Node 22.23.2 與 SQLite 3.51.3；App 執行在 Electron 44 內附的 Node 24.22.1 與 SQLite 3.53.4，兩個平台的 FTS5 都已確認可用，但沒有在這個版本上重跑量測。

## 重現

語料、查詢、標準答案與帶原文的結果只留在本機（`.cache/`、`results/`），不進 repo。產品 checkout 為 `6e1e4bc`。

```sh
APP=<XR Collector checkout>
C=.cache/corpora/news-v1
# 正確性（三組測資，B4／F1／F2）
F2_LATIN_RULES=A node tools/fts5-correctness.mjs --app-root $APP --port <預留 port> --out results/407-correctness-A
# F2 建索引與量測
node --expose-gc --max-old-space-size=12288 tools/scale/run-f2.mjs --app-root $APP --corpus $C --set short --tier 200000 --mode prepare --work .cache/scale --out results/407-scale-2
F2_LATIN_RULES=A node --expose-gc --max-old-space-size=12288 tools/scale/run-f2.mjs --app-root $APP --corpus $C --set short --tier 200000 --mode measure --work .cache/scale --out results/407-scale-A
# 英文查詢 A／B 比較
node --expose-gc --max-old-space-size=12288 tools/scale/ab-compare.mjs --app-root $APP --corpus $C --set short --tier 200000 --port <預留 port> --work .cache/scale --queries results/407-ab/queries-latin.json --out results/407-ab --modes baseline,A,B
# 報告數字
node tools/report-407.mjs --out reports/407-fts5-2026-12-01
# 產品的真實引擎搜尋測試改接 F2（tests-f2/node_modules 指向產品 checkout 的 node_modules）
cd tests-f2 && F2_LATIN_RULES=A XR_APP_ROOT=$APP npx vitest run --config vitest.config.mjs
```

Windows 的數字（`results/407-scale-win/`）用同樣的 `run-f2.mjs` 指令，在 VM 上對同一份語料先 `prepare` 再 `measure`。B4 與 F1 的規模數字來自 `tools/scale/run-scale.mjs`（`results/407-scale-1/`），語料與標準答案由 `tools/scale/build-corpus.mjs`、`build-queries.mjs`、`build-oracle.mjs` 產生。SymSpell 的 WASM 由 `tools/symspell/` 建置（需要 `wasm32-unknown-unknown` target 與 `wasm-bindgen-cli` 0.2.130）：

```sh
cd tools/symspell
cargo build --release --target wasm32-unknown-unknown
wasm-bindgen --target experimental-nodejs-module --out-dir pkg target/wasm32-unknown-unknown/release/symspell_wasm.wasm
```
