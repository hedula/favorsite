# Chrome 線上應用程式商店：權限用途說明

用於開發人員資訊主頁 →「隱私權」分頁。每個欄位的英文段落可直接貼上（皆在 1000 字元以內），中文段落是給你自己核對用的。

對應 manifest：`permissions: bookmarks, nativeMessaging, offscreen, activeTab, scripting, storage, sidePanel, favicon, contextMenus`，`optional_host_permissions: https://*/*, http://*/*`。

---

## 單一用途 / Single purpose

```text
Favorsite helps users organize their own Chrome bookmarks: search, tag, classify, de-duplicate, move, and check for broken links, with a diff preview before every change and one-click undo. Users can also save pages they choose into a local knowledge base. By default all processing, including AI classification, runs on the user's device; an optional AI endpoint the user configures is used only when they turn it on.
```

中文：整理使用者自己的 Chrome 書籤（搜尋、標籤、分類、去重、搬移、失效連結檢查），每次變更前先預覽差異，並可一鍵復原。也可把使用者選定的頁面收進本機知識庫。預設所有處理，包括 AI 分類，都在裝置上進行；使用者自行啟用的選用 AI 端點除外。

---

## bookmarks

```text
Core function. Favorsite reads the user's bookmark tree to display, search, and classify it, and writes changes (create folder, move, rename, remove duplicates) only after the user reviews a diff preview and clicks Apply. Every change is snapshotted locally so it can be undone. Bookmark data is never sent off the device.
```

中文：核心功能。讀取書籤樹以顯示、搜尋與分類；只有在使用者看過差異預覽並按下「套用」後才寫入變更。每次變更都會先存本機快照，可以復原。書籤資料不會離開裝置。

## storage

```text
Stores this device's interface preferences (light/dark theme, list density, list or grid view, whether to take a screenshot when bookmarking, and whether the toolbar icon opens the popup, the side panel, or the full-page studio) and, only if the user enables the optional Generic AI API, its endpoint URL, model name and the user's API key. The key is kept in chrome.storage.session by default (cleared when the browser closes) or in chrome.storage.local if the user chooses; nothing is ever synced, and no bookmark data or browsing data is stored here.
```

中文：保存這台裝置的介面偏好（淺色／深色主題、清單密度、清單或格狀檢視、加入書籤時是否擷取截圖，以及工具列圖示要開啟快速視窗、側邊欄還是全頁工作台），以及使用者啟用選用的通用 AI API 時填寫的端點、模型名稱與 API 金鑰。金鑰預設存在 chrome.storage.session（關閉瀏覽器即清除），使用者選擇時才存在 chrome.storage.local。一律不同步，不含書籤或瀏覽資料。

## sidePanel

```text
Provides an optional side panel so the user can search bookmarks, bookmark the current page into a chosen folder, and jump to the full studio while browsing. It opens only when the user chooses it (toolbar icon set to "side panel" in Settings, or Chrome's side panel menu). It reads the current tab's title and URL only while activeTab access is granted, and sends nothing off the device.
```

中文：提供選用的側邊欄，讓使用者邊瀏覽邊搜尋書籤、把目前頁面加入指定資料夾，或跳到全頁工作台。只在使用者選擇時開啟（在設定把工具列圖示設為「側邊欄」，或從 Chrome 側邊欄選單）。只在 activeTab 授權期間讀取目前分頁的標題與網址，不會傳出裝置。

## contextMenus

```text
Adds three right-click menu entries: "Save this page with Favorsite" (on web pages), "Save this link with Favorsite" (on http/https links), and "Open Favorsite studio" (on the toolbar icon). Each entry only opens the side panel or the studio; the bookmark is created only after the user picks a folder and clicks Add. The link's URL (and any text the user selected) is kept in chrome.storage.session for up to 10 minutes so the side panel can show it, and is never sent off the device.
```

中文：新增三個右鍵選單項目：網頁上的「用 Favorsite 收藏這個頁面」、http/https 連結上的「用 Favorsite 收藏這個連結」，以及工具列圖示上的「開啟 Favorsite 工作台」。每個項目只會開啟側邊欄或工作台，要等使用者選好資料夾並按「加入書籤」才會建立書籤。連結網址（與使用者選取的文字）暫存在 chrome.storage.session 最多 10 分鐘，供側邊欄顯示，不會傳出裝置。

## activeTab

```text
Used only on a tab where the user has clicked the Favorsite toolbar icon, a Favorsite right-click menu entry, or the Favorsite keyboard shortcut. It grants temporary access to that tab so Favorsite can (1) read the page's URL and visible text when the user clicks "Capture this page" and save it to the local knowledge base, and (2) take a screenshot of the visible area with tabs.captureVisibleTab when the user clicks "Take screenshot" or bookmarks that page, stored as a small local thumbnail for the bookmark grid. The screenshot setting can be turned off. No other tab is accessed and nothing is uploaded.
```

中文：只用在使用者按過 Favorsite 圖示、右鍵選單項目或快捷鍵的分頁，暫時取得該分頁的存取權：(1) 按「收錄本文」時讀取網址與可見文字，存進本機知識庫；(2) 按「擷取截圖」或把該頁加入書籤時，用 tabs.captureVisibleTab 擷取可見區域，縮成小圖存在本機，供格狀檢視使用。截圖可在設定關閉。不存取其他分頁，也不上傳。

## favicon

```text
Shows each site's icon on bookmarks that have no screenshot yet, using Chrome's built-in favicon cache (chrome-extension://<id>/_favicon/). No network request is made by Favorsite and no data leaves the device.
```

中文：在還沒有截圖的書籤上顯示網站圖示，使用 Chrome 內建的網站圖示快取。Favorsite 不會因此發出網路請求，資料不會離開裝置。

## scripting

```text
Used together with activeTab, only after the user clicks "Capture this page". Favorsite injects a single bundled function into that tab to extract the visible article text (skipping navigation, hidden elements, and editable fields). The extension never injects remote code and does not use content scripts on any other page.
```

中文：搭配 activeTab，只在使用者按「收錄本文」後，於該分頁注入一個打包在擴充功能內的函式，擷取可見正文（略過導覽列、隱藏元素與可編輯欄位）。不注入遠端程式碼，也不在其他頁面執行內容腳本。

## offscreen

```text
Runs the bundled on-device semantic model (multilingual-e5-small via WebAssembly) in an offscreen document with the WORKERS reason, because MV3 service workers cannot host the Web Worker the model needs. This powers semantic bookmark search and classification locally. No data leaves the device.
```

中文：MV3 的 service worker 無法啟動模型所需的 Web Worker，所以在 offscreen 文件中執行內附的本機語意模型（WebAssembly），用於語意搜尋與分類。資料不會離開裝置。

## nativeMessaging

```text
Optional and off by default. If the user installs Favorsite's local MCP bridge and creates a connection in Settings, the extension talks to that program on the user's own computer so desktop AI apps (e.g. ChatGPT, Claude Desktop) can run read-only searches over the folders the user selected. Each connection is token-authenticated and can be revoked at any time. If no connection is enabled, the extension never opens a native port.
```

中文：選用，預設關閉。使用者安裝本機 MCP 橋接程式並在設定中建立連線後，擴充功能才會與使用者電腦上的該程式通訊，讓桌面 AI 應用程式對使用者選定的資料夾做唯讀查詢。每個連線都以權杖驗證，可隨時撤銷。沒有啟用任何連線時，不會開啟原生通訊埠。

## Host permissions（optional_host_permissions: http://*/*, https://*/*）

```text
Optional; nothing is granted at install time. Requested at runtime in two user-initiated cases only:
(1) Broken-link check: when the user starts a check, only for the origins of the bookmarks being checked. Favorsite sends a HEAD request (or a small GET if HEAD is unsupported) to each bookmarked URL to see whether it still exists, with no cookies, no credentials, no referrer, and no redirect following. Localhost and private-network URLs are skipped.
(2) Optional AI endpoint (off by default): when the user enables "Generic AI API" in Settings and enters an OpenAI-compatible endpoint (for example a local Ollama/LM Studio server or a cloud provider), only that endpoint's origin is requested. When the on-device engine cannot produce a plan, Favorsite sends the titles, domains, existing tags and folder names of the bookmarks in the chosen scope to that endpoint to get an organize suggestion; the plan is marked "data leaves this device" for non-local endpoints. Cloud endpoints must use https. The user's API key is stored in chrome.storage (session-only by default, never synced).
Users can revoke these permissions in Settings.
```

中文：選用，安裝時不授予任何網站權限，只在兩種由使用者觸發的情況下請求：

1. 失效連結檢查：針對要檢查的書籤網域請求。對每個書籤網址送出 HEAD（不支援時改用少量 GET）確認網頁是否還在，不帶 Cookie、憑證或 Referrer，不跟隨重新導向。略過本機與內網網址。
2. 通用 AI API（預設關閉）：使用者在設定中啟用並填寫 OpenAI 相容端點後，只請求該端點的網域。裝置上的引擎無法產生方案時，會把範圍內書籤的標題、網域、既有標籤與資料夾名稱送到該端點；非本機端點的方案會標示「資料會離開裝置」。雲端端點必須用 https。金鑰存在 chrome.storage（預設只保留到瀏覽階段結束，不同步）。

兩者都可在設定中撤銷。

## 遠端程式碼 / Remote code

選擇：**否，我沒有使用遠端程式碼（No, I am not using remote code）**

```text
All JavaScript and WebAssembly (including the ONNX Runtime and the semantic model weights) are bundled in the package. The CSP is script-src 'self' 'wasm-unsafe-eval'; 'wasm-unsafe-eval' is required to compile the bundled WebAssembly runtime. The transformers.js library contains a default CDN path string, but Favorsite overrides it at runtime to load files from the extension package and disables remote model loading (env.allowRemoteModels = false).
```

中文：所有 JavaScript 和 WebAssembly（含 ONNX Runtime 與模型權重）都打包在擴充功能內。CSP 中的 `'wasm-unsafe-eval'` 是編譯內附 WebAssembly 所必需的。transformers.js 程式庫內留有預設 CDN 路徑字串，但 Favorsite 在執行時改為讀取擴充功能內的檔案，並關閉遠端模型載入。

---

## 資料使用揭露（勾選題）

Chrome 線上應用程式商店所說的「蒐集」，指的是把資料傳出使用者裝置。依目前的程式碼：

| 類別 | 建議 | 理由 |
| --- | --- | --- |
| 網站內容（Website content） | **勾選** | 使用者收錄的正文可經選用的 MCP 連線，交給使用者指定的本機 AI 客戶端。採保守揭露。 |
| 網頁瀏覽記錄（Web history） | **勾選** | 書籤網址可經 MCP 連線提供給本機 AI 客戶端；失效連結檢查會連線到書籤網址。採保守揭露。啟用通用 AI API 時，書籤標題與網域會送到使用者指定的端點。開啟實驗性 WebMCP 時，書籤標題與網址可交給瀏覽器內建 AI 代理（預設關閉、唯讀）。 |
| 驗證資訊（Authentication information） | 不勾選（需留意） | 使用者自填的 API 金鑰只存在本機，只送到使用者指定的端點做該端點自己的驗證，開發者不經手。若審查認定屬於傳出，改為勾選。 |
| 個人識別資訊、健康、財務、個人通訊、位置、使用者活動 | 不勾選 | 程式碼中沒有讀取或傳送這類資料。 |

三項聲明全部勾選：
- 不會將使用者資料出售或轉移給第三方（核准用途除外）
- 不會將使用者資料用於與單一用途無關的目的
- 不會將使用者資料用於判斷信用或放貸

隱私權政策網址：`https://hedula.dev/favorsite/privacy`（內容來源為 [privacy-policy.md](privacy-policy.md)，修改時兩邊同步）。
