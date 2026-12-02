# 語音輸入

在 DSH 的語音輸入裡多加一個識別服務 `sensevoice-hant`：辨識仍由內建的 `sensevoice-local`（SenseVoice 本機模型）完成，只把結果文字轉成繁體後回傳。左側欄另有一個測試台，方便錄音比對、播放、複製結果，並把藍牙遙控器的按鍵綁成開始／停止錄音。

## 兩半

- **宿主端**（`index.js`、`lib/`）：向 `ctx.speechToText` 註冊一個 provider。它把收到的 WAV **原封不動**轉給 `sensevoice-local`，只改寫最後的文字；`preparation` 完全鏡射上游，所以「下載模型／取消」按到的就是真正在用的那份模型。
- **客戶端**（`client.js`）：純 JS 的 module factory（沒有建置步驟）。它做兩件事：
  - 在左側欄註冊一個入口（`sidebar.panellist`，id `stt-hant`，圖示是「语／語」兩道筆畫）；
  - 註冊一個 `main` 面板（key `stt-hant`），點左側欄入口就在中間欄打開測試台。
- 測試台透過既有的 `ctx.remote.speech` 呼叫宿主（`catalog`／`configure`／`prepare`／`cancelPreparation`／`transcribe`），沒有第二套辨識、也不碰音訊裝置的系統設定。

## 測試台怎麼用

面板由上而下就是一條完整的路：頂部一條**流程摘要**（麥克風 → 錄音鍵 → 輸出）先回答「現在按什麼、文字去哪裡」，下面用編號分五步。

1. 左側欄點「語音轉繁體」。
2. **① 麥克風（麥克風與試錄）**：選麥克風、允許權限、重新整理；按「開始錄音」試錄，波形會跟著音量跑，最多到服務上限（面板會顯示秒數上限）；按「停止並辨識」送出，結果分成「繁體結果」與「簡體原文」兩欄並排，兩欄都能複製；錄音可以按播放器重聽，下面顯示音訊長度、推論時間與往返時間；錄音中按「取消」或 Esc 會丟棄這次錄音。
3. **② 錄音按鍵**：顯示目前的收音設備；綁一組鍵（鍵盤或遙控器都可以），按一下開始、再按一下停止（或按住說話）。結果會辨識、轉繁體並插入對話草稿；也可改成複製到剪貼簿。遙控器自己的麥克風在「遙控器麥克風（ATVV）」卡另有一列自己的錄音按鍵。詳見「錄音按鍵（麥克風）」一節。
4. **③ 輸出**：辨識完的文字去哪裡——插入 DSH 草稿（預設）或貼到你當時正在用的視窗；也可以「複製到剪貼簿」。「測試注入（3 秒倒數）」會把上一次試錄的結果貼到前景視窗，用來確認原生小幫手在你的電腦上能運作。
5. **④ 辨識與繁體**：
   - **識別服務**：列出所有已註冊的識別服務，電臺鈕就是「設為預設」（會寫入 DSH 的語音設定）。每個服務旁有狀態徽章：
     - 尚未準備 → 可選下載源（服務有提供時）並按「下載模型」；
     - 下載中 → 顯示資源名、已完成／總量與百分比；
     - 失敗 → 顯示原因並可重試（已下載且通過校驗的檔案會保留）；
     - 檢查中／載入中／喚醒中 → 顯示目前步驟。
   - **識別語言**：跟著所選服務的語言清單，選了就直接寫入 DSH 設定。
   - **繁體轉換**：辨識後獨立的一步——可切啟用／停用、選 `s2hk`／`s2twp`／`s2tw`／`s2t`、編輯詞表；改了即時生效（不用重啟）。
6. **⑤ 遙控器（選配）**：遙控器綁定與遙控器麥克風（ATVV），見下一節。
7. **診斷（可摺疊）**：最近收到的按鍵。按鍵沒反應時先打開這裡——它只記錄這個視窗真的收到的鍵，所以「完全沒出現」就代表按鍵被系統截走或視窗沒有焦點。

## 沒有遙控器也能用

遙控器是選項，不是前提。沒有遙控器時，以下三條路都完整可用：

1. **一組錄音按鍵（鍵盤或遙控器）**：面板「錄音按鍵」卡錄一組鍵（「開始／停止」＋可選的「停止（錄音中）」）。遙控器對作業系統來說只是另一把鍵盤，所以同一組鍵用鍵盤按或用遙控器按都可以，**不需要先綁定遙控器**。卡片會顯示目前使用的收音設備；按鍵用那個麥克風錄音、辨識、轉繁體，再插入草稿（或依設定複製到剪貼簿）。支援按住說話；設定存在頁面 localStorage。遙控器自己的麥克風是**另一個麥克風**，它的錄音按鍵在「遙控器麥克風（ATVV）」卡裡自己一列。
2. **內建語音輸入**：在「識別服務」卡選 `SenseVoice（繁體）`（等於寫入 DSH 的語音設定），之後對話框自己的麥克風按鈕就直接回傳繁體。辨識仍是本機 SenseVoice，插件只多一步轉換。
3. **試錄（麥克風與試錄）**：面板「麥克風與試錄」卡用系統麥克風錄音，同時顯示繁體結果與簡體原文，可以回放，用來驗證整條鏈路。它和錄音按鍵共用同一個麥克風選擇。

對話框左邊的小控制不再回報遙控器綁定狀態，而是顯示**目前的收音設備**和已設定的錄音鍵；沒有遙控器時這就是完整可用的設定。遙控器綁定與遙控器麥克風（ATVV）是額外的選項。

## 遙控器綁定（手動）

功能不是自動抓最近的裝置，而是**由你手動綁定**，避免和同一個空間裡的其他 BLE 遙控器搞混：

1. 先在 macOS 的藍牙設定配對並連上「小米藍牙語音遙控器」。
2. 打開左側欄「語音轉繁體」→「遙控器綁定」→「掃描已配對的遙控器」。
3. 列表只會出現符合 RC003 身份的裝置（VID `0x2717`／PID `0x32B8`）；按「綁定」。
4. 綁定會寫入 `~/.dsh/cache/dsh-stt-hant/settings.json`；之後第一次啟動遙控器麥克風時，會把 BLE peripheral id 一併寫回，方便下次更快連上。
5. 「解除綁定」會停止 helper 並清掉綁定；未綁定時只影響遙控器自己的麥克風（ATVV），不影響「錄音按鍵」——遙控器按鍵仍會以一般鍵盤事件送到視窗。

暫時**只支援小米藍牙語音遙控器 2 Pro（RC003）**；其他型號（例如普通款、其他品牌）以後再加。

## 錄音按鍵（麥克風）

**每個麥克風有自己的錄音按鍵**：面板「錄音按鍵」卡那兩列管的是**系統麥克風**（就是「麥克風與試錄」選的那顆）；「遙控器麥克風（ATVV）」卡另有一列「錄音按鍵」，管的是**遙控器自己的麥克風**。兩個麥克風各有各的鍵，互不干擾。

遙控器對作業系統來說就是一把鍵盤，按鍵只會變成 keyboard event；但**鍵盤用的鍵和遙控器用的鍵不會是同一顆**（鍵盤是 F9 之類，遙控器的語音鍵是右 Ctrl），所以每一列可以綁**兩顆**鍵，兩顆都會觸發，不需要先綁定遙控器：

1. 在面板「錄音按鍵」卡的「開始／停止」或「停止（錄音中）」列按「綁定」。
2. 面板會顯示「正在等按鍵」，接著按一下想用的按鍵；它送出的 key／code 會顯示在「最近收到的按鍵」並寫進綁定。按 Esc 取消這次綁定。
3. 同一列再按「再綁一顆」，可以再加上第二顆（例如先綁鍵盤的 F9，再綁遙控器的右 Ctrl）。每一顆晶片右邊的「×」只移除那一顆。
4. 之後按其中任何一顆：
   - 綁在「開始／停止」：閒置時開始錄音，錄音中停止並辨識；
   - 綁在「停止（錄音中）」：只在錄音中停止，其餘時候不動。
5. 「按住說話（放開停止）」開關就放在「開始／停止」那一列下面，預設關閉（＝切換模式）。打開後，按住期間錄音、放開就送出辨識；適合有實體按住感的遙控器。若遙控器只送按下、不送放開，請保持關閉，否則會一直錄到時間上限。
6. 「清除」清掉該列所有鍵，「全部清除」清上面兩列；綁定與模式存在瀏覽器的 localStorage，換瀏覽器或清站台資料後要重綁。舊版的單一「鍵盤快捷鍵」與遙控器按鍵（單一物件）會自動移入這個設定，讀取時會轉成清單。

「遙控器麥克風（ATVV）」卡的那一列（只收一顆鍵，因為遙控器只有一顆語音鍵）行為不一樣：

- **ATVV 連得上時**：那顆鍵就是遙控器自己的語音鍵。按下時遙控器已經在 BLE 上把語音串流送給小幫手，所以插件**不會**再開系統麥克風——否則同一句話會被兩個麥克風各錄一次、各貼一次。
- **ATVV 未連線／未啟用時**：那顆鍵退回鍵盤路徑，用「麥克風與試錄」選的麥克風錄音（等於上面兩列的鍵）。所以即使 ATVV 在這台機未通，遙控器鍵仍然可用。
- 判斷依據是宿主回報的 ATVV 狀態（`support === 'supported'`、`enabled`、`phase` 是 `ready`／`recording`）；面板那一列下面的說明會直接寫出目前是哪一種。

行為邊界：

- **視窗有焦點時生效**：按鍵監聽掛在 `window` 上，面板關著也能用；DSH 視窗沒有焦點時收不到。要跨 App 就打開下面「全域按鍵」（Windows 已支援）。
- **綁定的鍵會被攔下來**：該鍵的 `keydown` 會 `preventDefault`，不會再傳給頁面其他部分。**綁一般字母或 Enter 會和打字衝突**，建議綁 F 鍵或遙控器專用鍵。
- **打字時仍會觸發**：錄音鍵是使用者明確綁定的，所以在輸入框內也會觸發；這是和舊版「只在面板開著、輸入框內不觸發」不同的地方。請選不會打字的鍵。
- **一顆鍵只屬於一個插槽**：同一個鍵綁到另一列（包括遙控器麥克風那一列）時，會自動從原本那列移除，避免「按一下同時開始又停止」或兩個麥克風同時錄。
- **多媒體鍵可能收不到**：音量、播放、暫停這類鍵會被作業系統（macOS 媒體鍵處理、Windows 媒體鍵服務）先截走，網頁端永遠看不到；「最近收到的按鍵」沒有出現就是這個原因，改綁方向鍵／OK 鍵這類一般按鍵。
- **綁定模式會自己收尾**：8 秒內沒按鍵、按 Esc、或在面板外點一下，都會取消綁定；可以綁組合鍵（會連修飾鍵一起記下、精確比對），也可以**單獨綁一顆修飾鍵**（遙控器的語音鍵就是右 Ctrl）——單獨的修飾鍵只比對 key＋code，所以左右 Ctrl 分得開。綁左邊的 Ctrl／Shift 會和系統快捷鍵撞，請綁右邊那顆。
- 「開始／停止」「停止（錄音中）」兩列最多各兩顆，遙控器麥克風那一列只有一顆；兩列不小心有同一個鍵時會提示，且以「開始／停止」優先。

### 全域按鍵（Windows）

錄音鍵預設只監聽 DSH 視窗的 `keydown`，所以視窗沒有焦點時按下去沒有反應。面板「② 錄音按鍵」卡有一個「DSH 沒焦點時也收得到（全域按鍵）」開關，打開後由宿主跑一支小幫手。

**運作模式是系統快捷鍵（`RegisterHotKey`），加上對單一修飾鍵的狀態查詢，不是讀鍵盤。** 面板把綁定（`toggle`／`stop`／`remote`）交給宿主，宿主用 `lib/key-map.js` 的 `virtualKeyFor()` 換成 virtual-key，再經 stdin 的 `clear` / `bind <slot> <vk>` / `watch <slot> <vk>` / `commit` 指令叫小幫手訂閱。普通鍵（F 鍵、字母、方向鍵…）註冊成系統快捷鍵：之後 Windows 只會通知小幫手「你訂閱的那顆鍵被按了」（`WM_HOTKEY`），其他按鍵它一個都看不到——這正是它跟 keylogger 的分界。單獨的修飾鍵（遙控器那粒右 Ctrl）**不可能**當快捷鍵（Windows 的快捷鍵一定是 `MOD_* + 一個普通鍵`），所以改用 `watch`：小幫手只對那一顆鍵問 `GetAsyncKeyState`，按落與放開都會報，而且不會吞掉那顆鍵。

1. **小幫手**（`native/global-key.cs`，第一次使用時用 `csc.exe` 編譯，或先跑 `native/build.ps1 -Target globalkey`）：建立 message-only 隱藏視窗，把宿主要求的鍵註冊成系統快捷鍵，收到 `WM_HOTKEY` 就吐一行 `{"t":"hotkey","id":"toggle","vk":120}`。被 `watch` 的修飾鍵則靠一個 30 ms 的 `SetTimer`（`WM_TIMER`）查 `GetAsyncKeyState`，只在狀態改變時吐 `{"t":"hotkey","id":"remote","vk":163,"down":true,"poll":true}`（放開時 `down:false`）。`{"t":"bound","keys":[...],"failed":[...]}` 回報實際訂閱成功的鍵（`failed` 帶 Win32 錯誤碼，最常見是 1409 已被其他程式佔用）。
2. **宿主換名字**：`lib/key-map.js` 的 `mapVirtualKey()` 把 vk 換回瀏覽器的 `{key, code}`，事件經 SSE（`/stt-hant/keys/events`）推給面板與對話框控制，兩邊都餵同一個 `recordingKeys.handleDown`——所以「哪顆鍵錄音」的邏輯只有一份。
3. **不會觸發兩次**：串流活著時（`globalKeysOwnInput()`），頁面自己的 `keydown` 監聽會讓路；串流斷線或未開啟時，頁面監聽接手，錄音鍵仍然可用。
4. **事件只送一次**：狀態帶著最近 8 個事件的遞增 id，重連或輪詢回看時只補未見過的；第一次收到的狀態只當基準線，不會拿歷史事件去開錄音。
5. **編譯版被端點防護隔離時自動降級**：宿主先試編譯好的 exe；它若在說 `ready` 之前就死掉（Cortex XDR 的隔離就是這樣），宿主會改用 `native/global-key.py`——同一份協議、同一個行為，但載體是已受信任的 `python.exe`，不編譯任何執行檔。`DSH_STT_HANT_PYTHON` 可指定解譯器。
6. **遙控器兩條路都通**：遙控器語音鍵走 ATVV 音訊流（`voice-start` / `voice-stop`）時，按住說話由音訊流本身決定；ATVV 沒連上時，同一粒鍵（右 Ctrl）經上面的 `watch` 路徑仍然可以在任何視窗觸發系統麥克風錄音，而且有 key-up，所以按住也成立。

路由：`GET /stt-hant/keys/status`、`POST /stt-hant/keys/start`、`POST /stt-hant/keys/stop`、`POST /stt-hant/keys/bind`、`GET /stt-hant/keys/events`（SSE），全部走同一套同源 loopback 防護（`lib/http-fence.js`）。

限制：

- **輸出預設跟隨全域按鍵**：全域按鍵開著、而使用者未明確選過輸出模式時，完成的文字會**貼到前景視窗**（經 `native/textin.exe`：備份剪貼簿 → Ctrl+V → 還原），而不是留在 DSH 草稿。否則就會出現「外面按鍵有反應、但看不到文字」——文字其實進了 DSH 的草稿。在面板選過一次就以使用者的選擇為準（`dsh-stt-hant.output.mode`）。
- **快捷鍵只有「按一下」，沒有 key-up**：Windows 的快捷鍵不報放開，所以綁 F 鍵時是「按一下開始、再按一下結束」，面板的「按住說話」對它無效。綁單獨修飾鍵（遙控器那粒右 Ctrl）則走 `watch`，有 key-up、可以按住、也不會吞掉那顆鍵。
- **快捷鍵會吞掉那顆鍵**：註冊成快捷鍵後其他程式收不到它，所以請綁 F 鍵。綁一般字母會令該字母在整個系統打不出來；`watch` 的路徑不會吞鍵，但也只有修飾鍵（左右 Ctrl／Shift／Alt／Win）能走這條路，其他鍵一律當快捷鍵。
- **同一個鍵綁在麥克風列（而不是 ATVV 卡）**：ATVV 連上時，同一次按下會同時開系統麥克風。client 見到 ATVV 狀態轉為 `recording` 就丟棄系統麥克風那一份（`micSession.polledTrigger`），所以同一句話不會出兩段字。想完全避免就把它綁在 ATVV 卡的按鍵列。
- **管理員權限的視窗**：快捷鍵是全域的，這條限制在 hotkey 模式下不存在。
- **端點防護**：編譯版 exe 仍可能被當成 keylogger 隔離（見 `docs/PITFALLS.md`）。宿主會自動降級到 Python 版；若連 Python 都沒有，面板會寫出原因。
- **不要重複試 exe**：第一次降級成功後，宿主會在 cache 目錄寫 `global-key.no-exe` 標記，之後每次啟動直接走 Python，不再編譯、不再啟動任何執行檔。`DSH_STT_HANT_GLOBAL_KEY_RUNTIME=script` 亦可強制腳本版（`=exe` 則強制執行檔）；`DSH_STT_HANT_PYTHON` 指定解譯器。
- **macOS 未支援**：要「輸入監控／輔助使用」權限，排在最後。

### 遙控器自己的麥克風（ATVV）

RC003 有麥克風，但**它不是作業系統的音訊端點**，所以面板的麥克風清單裡永遠不會出現「遙控器」：

- 遙控器在 BLE 上只以 HID 連上（`Services: 0x400020 <HID BLE>`）；語音走 **ATVV**（Android TV Voice-over-BLE）私有 GATT：服務 `ab5e0001-5a21-4f05-bc7d-af01f617b664`、命令寫 `ab5e0002`、音訊通知 `ab5e0003`、控制通知 `ab5e0004`，音訊是 headerless 的 16 kHz IMA/DVI ADPCM、120 bytes 一幀，按住（HTT）開始、放開結束。
- **DSH 外掛不可能用瀏覽器直接讀它**：Electron 沒有實作 Web Bluetooth 的選機流程，瀏覽器就算拿到 GATT 音訊也不能把它變成麥克風。所以這個功能由插件自帶的原生小幫手完成，而不是「選一個麥克風」。

使用前提：先在面板的「遙控器綁定」綁定遙控器（見上一節）。macOS 在「系統設定 → 藍牙」配對；Windows 在「設定 → 藍牙與其他裝置」配對並讓它保持連線。

#### 插件怎麼做（免安裝任何 App）

1. 插件自帶兩份同一個協議的原生小幫手：macOS 是 `native/atvv-capture.swift`（CoreBluetooth），Windows 是 `native/atvv-capture.cs`（WinRT GATT）。兩者都是：連 RC003 → ATVV 握手（GET_CAPS／STREAM_START／STREAM_STOP）→ 解 IMA/DVI ADPCM → 寫 16 kHz 單聲道 WAV，stdout 只吐 JSON lines。
2. **第一次啟用時**宿主把對應平台的原始碼編譯到插件自己的 cache：
   - macOS：系統內建 Swift 編譯器 → `~/.dsh/cache/dsh-stt-hant/native/<source-hash>/atvv-capture`。
   - Windows：系統內建 `csc.exe`（.NET Framework 4.x）＋ Windows SDK 的合併 WinRT 中繼資料 `Windows.winmd` → `%USERPROFILE%\.dsh\cache\dsh-stt-hant\native\<source-hash>\atvv-capture.exe`。
   不是安裝 App、不寫 `/Applications`、不加登入項目、不改系統音訊設定。
3. **想避開執行時編譯**：把事先編好的 `atvv-capture.exe` 放在 `native/`（或設定 `DSH_STT_HANT_HELPER` 指向它），宿主會直接 spawn，不再編譯。`native/build.ps1` 就是手動編譯用的腳本。
4. 之後每次啟用只 spawn 這個 binary；插件停用或 DSH 退出時自動停止（`ctx.effect` 清理）。停止是三段式：先關 helper 的 stdin（它把 EOF 當正常關機，會先關麥克風再退出），再送 SIGTERM，三秒後還在就 SIGKILL；宿主正常退出時另有一個 `process.once('exit')` 鉤子做同樣的事。helper 的 pid 會寫進 `<cache>/helper.pid`，所以**就算宿主被強制殺掉**，下次啟動的外掛會讀到這個檔案、確認原宿主已經不在、先殺掉殘留的 helper 再 spawn 新的；若原宿主還活著就不動它，避免兩個 DSH 實例互搶同一顆遙控器。
5. 每次按住遙控器語音鍵：helper 收到 `STREAM_START`（HTT）→ 緩衝音訊 → 放開收到 `STREAM_STOP` → 寫一個 `utt-*.wav`（宿主沙箱擋寫檔時改由宿主寫入內嵌的 base64 WAV）。宿主一收到 `voice-stop` 就自己讀檔、辨識、轉換，再把結果經 SSE 推送給面板與對話框；面板同時保留 1.5 秒輪詢作備援，事件流斷線時仍會更新。
6. 面板上的「遙控器麥克風（ATVV）」卡提供啟用／停止與狀態（編譯中／連線／收音／重連／錯誤）；第一次啟用可能需要你允許一次藍牙權限（macOS 是藍牙授權；Windows 只要遙控器已在「設定 → 藍牙與裝置」配對即可）。這張卡也放**遙控器自己的麥克風**的錄音按鍵（見上面「錄音按鍵（麥克風）」）：ATVV 連得上時那顆鍵就是遙控器語音鍵，插件不會再開系統麥克風；連不上時它退回鍵盤路徑，用選定的麥克風錄音。
7. **不用開面板也會出字**：對話框左側會多一個小控制；插件在背景維持同一條事件流，收到新的遙控器錄音就自動辨識，並用 `inputActions.insertText()` 把文字插進目前草稿。插入失敗（例如草稿被改動）會退回剪貼簿，面板仍會保留結果。
8. **延遲**：宿主在 `voice-stop` 當下就開始辨識，臨界路徑是：helper 放手 → 宿主讀 WAV → 推論（實測 40–90 ms）→ 轉換 → SSE 推送 → client 插入。SSE 是長連線，連上後由 `res` 的 `close` 決定何時結束，**不是** `req` 的 `close`——GET 的 `req` 會立刻觸發 `close`，之前因此令事件流一連上就斷，反應時間時快時慢。斷線時退回 1.5 秒輪詢。
9. **模型／路徑選擇**：遙控器與面板都跟「識別服務」卡選的 provider（即 DSH 的 `defaultProvider`）；`sensevoice-hant` 會被映射回 `sensevoice-local`，避免重複轉換。要換模型就在那張卡切換。每次辨識的時間數字會寫入 `~/.dsh/cache/dsh-stt-hant/telemetry.jsonl` 方便診斷。

限制與邊界：

- **按鍵攔截／映射尚未實作**：現階段遙控器的普通按鍵仍然會以一般鍵盤事件送到作業系統（與物理鍵盤混在一起）。要把它「折斷」需要擷取遙控器的 HID 裝置並獨佔：macOS 需要**輸入監控**授權，Windows 還沒實作（面板的「按鍵接管」卡在 Windows 上會隱藏）。這部分排在下一階段。
- macOS 已實作並直接對 RC003 驗證過握手與收音；**Windows 版沿用同一套協議與 JSON 契約，也已在一台真實 RC003 上跑完整條流程**（配對 → 握手 → 按住語音鍵 → WAV → 繁體結果），並修掉兩個 Windows 才有的連線問題：GATT 快取要用 `Uncached` 才連得上（見 `docs/PITFALLS.md`），以及遙控器睡著時 WinRT 只回 `Unreachable`、不會替你把裝置喚醒——所以失敗後小幫手改為監聽 BLE 廣播，使用者一按鍵（約 1 秒內）就立刻重連，等待期間面板顯示「等待遙控器」。
- **Windows 的三個環境前提**：① 需要 Windows SDK 的 `Windows.winmd`（`C:\Program Files (x86)\Windows Kits\10\UnionMetadata\<ver>\Windows.winmd`）才能編譯 C# 小幫手；② 端點防護若把「編譯並執行」當成惡意行為（例如 Cortex XDR 的 `script_compile_and_run`），第一次啟用可能被隔離——把插件 cache 目錄加入白名單，或改用事先編好的 `atvv-capture.exe`；③ DSH 會把外掛 spawn 的子程序放進低完整性沙箱，`~/.dsh/cache/...` 對它是唯讀的——helper 寫檔失敗時改把 WAV 以 base64 內嵌在 `voice-stop` 事件，由宿主寫入（見 `docs/PITFALLS.md`）。
- 小幫手是唯一所有者：同一時間不要再開其他 ATVV 客戶端（例如 open-voice-bridge）連同一個遙控器，兩個 central 會互相搶連線。
- WAV 只留在本機 cache，最多保留 20 個；面板不會上傳。
- 路由：`/stt-hant/remote-mic/status|start|stop` 與 `/stt-hant/remote-mic/utterances/<id>`，只接受同源 loopback 請求（`lib/http-fence.js`；LAN 代理部署可用 `DSH_STT_HANT_TRUSTED_HOSTS` 加白名單）。
- 改動宿主端（新增路由）後要**重啟 DSH** 才生效；只改 `client.js` 重新載入頁面即可。
- 可選的其他路線（本插件不需要）：ESP32-S3 + [RemoteMapper-ESP32](https://github.com/cuicui-V5/RemoteMapper-ESP32) 把遙控器麥克風變成 USB UAC 麥克風（跨 OS）；或 macOS 的 [open-voice-bridge](https://github.com/nijez/open-voice-bridge) + BlackHole。

## 辨識引擎／路徑

- **目前路徑（預設）**：`helper → 宿主端辨識（DSH 選定的 provider）→ 宿主端轉換 → SSE 推送 → client 插入`。模型選擇就是面板「識別服務」卡（寫入 DSH 的 `defaultProvider`）；`sensevoice-hant` 會被映射回 `sensevoice-local`，避免重複轉換。
- 實測（M1 Max，模型已載入）：SenseVoice worker 首次載入約 0.9 秒；1–2 秒音訊的推論約 **40–60 ms**。所以慢的地方幾乎不會是模型本身，而是辨識的觸發／傳輸路徑——現在已改成宿主端即時辨識。
- **Apple 內建語音（選項，未實作）**：macOS 的 `SFSpeechRecognizer` 要求呼叫端的 App bundle 在 `Info.plist` 帶 `NSSpeechRecognitionUsageDescription`。我們的 helper 是 CLI，直接呼叫會因缺少 usage description 被 TCC 中止（已實測 SIGABRT）。要支援它，需要多一個獨立的小 `.app`（自帶 Info.plist、用 socket 跟宿主通訊）並讓使用者授權一次「語音辨識」。是否加入由使用者決定。
- 每次辨識的時間會寫入 `~/.dsh/cache/dsh-stt-hant/telemetry.jsonl`（`transcribeMs`／`convertMs`／`totalMs`），用來判斷慢在哪一段。

## variant

辨識與轉換是**兩個步驟**：本機 SenseVoice 先出文字，之後才用這一節的設定轉成繁體。設定可以在面板的「繁體轉換」卡即時改（啟用／變體／詞表），也會即時套用到面板、遙控器麥克風，以及內建「SenseVoice（繁體）」provider。預設值來自插件的 `config`，執行時的覆寫存在 `~/.dsh/cache/dsh-stt-hant/convert.json`；路由是 `GET/POST /stt-hant/convert-settings` 與 `POST /stt-hant/convert`。

| variant | opencc 目標 | 例：软件和打印机 → | 例：内存 →
|---|---|---|---|
| `s2hk`（預設） | `hk` | 軟件和打印機 | 內存 |
| `s2twp` | `twp` | 軟體和印表機 | 記憶體 |
| `s2tw` | `tw` | 軟件和打印機 | 內存 |
| `s2t` | `t` | 軟件和打印機 | 內存 |

差別是「用詞」不只是「字形」：香港用「軟件／打印機／內存」，台灣用「軟體／印表機／記憶體」。`s2t` 只換字不換詞。

`config.keepModelWarm`（預設 `true`）會讓插件每 15 秒檢查一次 `sensevoice-local`：如果它已經下載好卻掉到 `standby`（模型被卸載），就重新載入，避免每次錄音都要「喚醒」模型。它**不會**替你下載未下載的模型；不想常駐記憶體就設 `false`。

插件的 bundle patch 另外把上游 `speech-to-text-sensevoice` 設成 `idleTimeoutMs: 0`（worker 永不因閒置被卸載）與 `threads: 6`（加快推論）；這是完整覆寫該列 config，你自己的 profile `cordis.patch.yml` 仍然優先。改了 patch 之後要**重啟 DSH** 才生效。

`config.glossary`（或面板詞表）是轉換後的最長匹配覆寫，鍵可以寫簡體或繁體（會用同一個轉換器先正規化），例如 `{ "軟體": "軟件" }` 或 `{ "软件": "軟件" }`。

## 已知邊界

- **是字面轉換，不是翻譯。** 不懂語意，只換字與常用詞。
- **只保護作者標記過的程式碼。** 圍欄區塊、行內 code span、URL、ASCII 路徑會原樣保留；`printf("干")` 這種字串字面值仍會變 `幹`。含漢字的路徑（`src/組件/按鈕.js`）會被當一般文字轉換。
- **漢字與 ASCII 混排的 `/` 不保護**：`async/await` 受保護，`或/和` 照常轉換。
- `languages` 清單即時跟隨 `sensevoice-local`；上游新增語言不必改這裡。
- `sensevoice-local` 不存在時直接報錯，**不會**改用別的 provider。
- **試錄本身不插字**：那張卡的結果只顯示在面板裡；把文字插進對話草稿的是「錄音按鍵」或遙控器麥克風事件流，兩者分開。
- **錄音按鍵在整個 DSH 視窗生效**（面板關著也可以），但只綁得到瀏覽器收得到的按鍵；視窗要有焦點，跨 App 未支援。
- 轉換規則（`variant`／`glossary`）改動後要重啟 DSH 才生效（宿主端 ESM 快取）；只改 `client.js` 時重新載入頁面即可，client HMR 有時會自動替換。

## 驗證

- `node --test`：涵蓋宿主端轉換／provider／遞迴回歸、遙控器麥克風的 bridge（平台探測、Windows 編譯參數、預編譯優先、spawn 協議、沙箱內嵌 WAV）、SSE 事件流（單元層：GET 的 req close 不會結束串流；真實 socket：連線後 300 ms 仍開著、狀態變更即推送、斷線即退訂）與 8 個客戶端冒煙測試（module id、locale 字典對齊、靜態文案鍵、slot 註冊、disposer、CSS class 對齊、面板／對話框 render、沒有遙控器時錄音鍵仍會啟動麥克風路徑）。
- `node --check client.js`／`index.js`：語法。
- 執行中的 DSH：`sidebar.panellist` 與 `main` 兩個 slot 都已註冊（`cordis_inspect_query`）。
- 本文件沒有在運行頁面上做視覺驗證；面板若 render 失敗，內建的 error boundary 會把錯誤顯示在面板裡，不會只剩空白。
