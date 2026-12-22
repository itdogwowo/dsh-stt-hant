# 教訓（Pitfalls）

## 2026-11-22：裝了插件，DSH 就開不起來

**症狀**

- 點 DSH 沒視窗；`pgrep` 看得到 host 進程，`ps -o %cpu` 是 100%（忙迴圈）。
- `~/Library/Logs/DeepSeek Harness/crash-*.log` 只有一句 `dsh desktop host stopped`，沒有任何 renderer 錯誤。
- `lsof -nP -iTCP -sTCP:LISTEN -a -p <host pid>` 沒有 web server 在聽：Desktop 要等 host 送出 `ready` 才建視窗，boot 沒完成就永遠沒畫面。

**根因**

`lib/provider.js` 的 `observe()` 每收到一個 snapshot 就無條件 `notify()`：

```js
for await (const snapshot of speechToText.follow(signal)) {
  ...
  notify()   // ← 錯在這裡
}
```

真服務在 `register()` 時用 `provider.preparation.subscribe(() => speechToText.changed())` 訂閱，
於是形成閉環：

```
follow() 吐 snapshot → observe() notify() → 服務的 listener 呼叫 changed()
      ↑                                              │
      └──────────── follow() 立刻再吐一個 snapshot ───┘
```

每一輪都在微任務佇列裡完成，event loop 完全被餓死（連 `setTimeout` 都跑不到），
profile boot 永遠不 settle，也**不會有任何錯誤訊息**。

**規則**

1. 消費 `follow()`／任何 `changed()` 型串流時，只有「值真的變了」才通知。
   用值比較（`samePreparation`、`sameLanguages`），不要比物件 identity——snapshot 每次都是新物件。
2. `preparation.snapshot()` 裡絕對不能呼叫 `speechToText.snapshot()` 或 `follow()`，會遞迴。
3. 動手前先把「誰訂閱誰、誰會回寫、誰會再觸發」畫出來；只要鏈路一端是服務的 `changed()`，就必須證明它會收斂。

**測試的坑（為什麼原本全綠）**

`test/provider.test.js` 的 `createService()` 在 `register()` 時傳給 `subscribe()` 的是空 listener：

```js
provider.preparation?.subscribe(() => {})   // 假服務
```

真服務傳的是 `() => this.changed()`。少了這一環，`notify → changed → follow 再吐 → notify`
的回饋鏈在測試裡根本不存在，所以 bug 通過了所有測試。

現在 fake 已改成跟真服務一致的語意（訂閱時傳 `() => notify()`，`follow()` 用
`changed` 旗標、通知落在 yield 期間就立刻再吐），並用 `calls.emitted` 計數斷言
`follow()` 的迭代次數有上限；把 `if (changed)` 改回無條件 `notify()`，這個測試會
立刻失敗（`follow() emitted 51 snapshots`），不會再靜默通過。

**排查手冊（下次快速定位）**

1. 先分辨 host 是「忙」還是「等」：`ps -o pid,%cpu,stat -p <host>`。
   100% ≈ JS 迴圈；0% ≈ 卡在永不 resolve 的 promise。
2. 看有沒有在聽埠；沒有就是 boot 沒完成，別去猜 UI。
3. 用 profile 複本二分，不要動真設定：
   ```sh
   rsync -a --exclude node_modules ~/.dsh/profiles/desktop/ /tmp/p/
   ln -s ~/.dsh/profiles/desktop/node_modules /tmp/p/node_modules
   # 從 /tmp/p/package.json 的 dsh.profile.bundles 逐一移除，直到能開機
   ```
4. 直接跑 host 時**一定要帶 IPC**，否則行為不等於真實啟動：
   用 `child_process.spawn(..., { stdio: ['ignore','pipe','pipe','ipc'] })`，
   entry 前可加 `--inspect-brk=9233` 抓 JS 堆疊（idle 時 `Debugger.pause` 不會觸發，忙迴圈才抓得到）。
5. 改完宿主端立刻重啟 DSH：host 模組有 ESM 快取，熱改不會生效。

## 2026-11-22：左側欄入口在，點下去面板卻空白

**症狀**

- 側欄出現「語音轉繁體」，點下去中間面板空白，DOM 上該格是 `data-slot-error="main"`。
- console 不一定看得到 JS 例外：slot 在 render 失敗後會把入口退場，錯誤只存在於那一次 render。

**根因（兩個，先後發生）**

1. `providerRows` 在「沒有 provider」時回傳的是**單一 React element**，render 時卻寫 `...providerRows` 展開。
   catalog 第一次還是 `null`（providers 空陣列）時必定拋 `object is not iterable`，所以面板第一次開就炸。
2. 直接讀 `ctx.remote.speech`：Cordis 會拋 `cannot get property "remote" without inject`；
   把 `remote` 加進 `export const inject` 之後它仍是 `undefined`，因為 `remote.speech` 這個命名空間是
   語音輸入插件的 `apply` 裡 `ctx.remote.$mount(...)` 才掛上的。
   正確寫法是 `export const inject = ['remote', 'slots', 'locale']`，再用
   `ctx.inject(['remote.speech'], (scope) => { scope.effect(() => { … }) })` 在命名空間出現時取得、消失時清理。
   期間看到的 `Maximum call stack size exceeded` 一度被誤判成 client 問題，真正來源是宿主的遞迴（上一節），
   遠端呼叫只是代罪羔羊。

**規則**

1. **任何會被 spread 的變數永遠保持陣列**：空狀態回傳 `[element]`，不要把單一 element 放進 `...`。
2. slot entry 的 render 拋錯時，slot 只會標 `data-slot-error` 然後把入口退場，畫面留白；
   **面板內一定要有 error boundary**，把錯誤留在畫面上，否則只能靠 CDP 挖。
3. `ctx.remote.<namespace>` 一律用 `ctx.inject([...])` 取：它同時處理「命名空間晚於本插件掛載」與「提供者卸載後消失」。
4. 只改 `client.js` 時重新載入頁面即可（client HMR 有時會自動替換）；改宿主端檔案一定要重啟 DSH。

**現在的防線**

- `test/client.test.js` 用 VM 載入 `client.js`，檢查 module id 與套件名一致、locale 字典 zh／en 鍵集一致、
  靜態文案鍵都存在、兩個 slot 都註冊、cleanup 可呼叫。這類「apply 沒拋、註冊沒少」的錯會先被測試擋下來。
- 面板的 `PanelBoundary` 會把 render 錯誤印在面板裡，不再只剩空白。


## 2026-11-22：「遙控器麥克風接不上」不是外掛的 bug

**事實**

- 小米藍牙語音遙控器 2 Pro（RC003，VID `0x2717`／PID `0x32B8`）在 macOS 上只以 **BLE HID** 連線
  （`Services: 0x400020 <HID BLE>`），不會多出一個音訊輸入裝置。
- 它的麥克風走 **ATVV** 私有 GATT（`ab5e0001-5a21-4f05-bc7d-af01f617b664`，16 kHz IMA/DVI ADPCM、120 bytes 一幀、
  HTT 按住開始／放開結束），**不是**系統音訊端點，也不是 HFP/HSP。
- DSH 的 Electron **沒有實作 Web Bluetooth 的選機流程**（安裝包內沒有 `select-bluetooth-device` handler），
  DSH 外掛不可能直接連 GATT、更不可能把 GATT 音訊變成麥克風。

**規則（v0.2 起已實作成插件自帶的 Swift helper，見 `native/atvv-capture.swift`）**

1. 不要指望瀏覽器讀 ATVV；一定要有原生層。這個原生層放在插件裡、用系統 Swift 編譯，
   **不要**安裝第三方 App 或驅動當成必要條件。
2. helper 是唯一所有者：同一時間不要再開別的 ATVV 客戶端（open-voice-bridge 等）連同一個遙控器，
   兩個 central 會互搶連線。
3. helper 由插件生命週期管理：`ctx.effect` 清理時停止；不要在系統裡留 launch agent / login item。
4. 第一次啟用需要編譯（約 10–30 秒）與一次藍牙權限；失敗時面板要顯示可讀錯誤，不要靜默。
5. 改宿主端（新增路由/manager）後要重啟 DSH 才生效；只改 `client.js` 重新載入頁面即可。
6. Windows 版沿用同一套協議與 JSON 契約（`native/atvv-capture.cs`，WinRT GATT）：後端協議（JSON lines + WAV spool + 同一組 HTTP 路由）不變，只加一個同介面的 helper 實作。實作見 `lib/native-bridge.js` 的 `provisionWindows()`。

**出處**

- ATVV UUID／握手／ADPCM 行為：`dsh-xiaomi-remote-2-pro` 的 `docs/EVIDENCE.md`、`cuicui-V5/RemoteMapper-ESP32` 的 `src/ble/ble_remote_client.cpp`。
- macOS 已驗收的 ATVV 實作：`nijez/open-voice-bridge`（CoreBluetooth → BlackHole）。

## 2026-11-22：`atomic-write: timed out waiting for the writer lock`

**症狀**

- DSH 回報 `atomic-write: timed out waiting for the writer lock at ~/.dsh/profiles/desktop/package.json.lock`，
  之後任何要改 profile（安裝／停用插件等）的動作都失敗。

**根因**

- 鎖檔是 17:20 那次宿主崩潰留下的：內容是當時寫入者的 PID，但那個 PID 後來被別的程式（嘉立創 EDA 的
  crashpad handler）重用。atomic-write 的「寫入者還活著嗎」檢查因此永遠判定活著，鎖不會自己過期。

**規則**

1. 先確認沒有 process 真的握著它：`lsof ~/.dsh/profiles/desktop/package.json.lock` 應為空。
2. 鎖檔的 mtime **早於目前宿主啟動時間** 就幾乎一定是崩潰殘留，可安全刪除：
   `rm ~/.dsh/profiles/desktop/package.json.lock`。
3. 刪除後不要重跑安裝指令前先確認 DSH 本身沒有在寫入；宿主重啟後不會重建殘留鎖。

## 2026-11-23：端點防護把「編譯並執行」當成惡意行為（Cortex XDR）

**症狀**

- 第一次啟用遙控器麥克風時，面板顯示編譯失敗或 spawn 失敗；端點防護告警：
  `Behavioral Threat Protection / script_compile_and_run / Quarantined: True`，來源是 `DeepSeek Harness.exe`。

**根因**

- 插件在第一次啟用時用 `csc.exe` 編譯 `native/atvv-capture.cs`，然後立刻 spawn 產物。這正是 behavioral rule 的形狀（腳本編譯後執行）。

**規則**

1. 先試白名單：把插件 cache 目錄 `%USERPROFILE%\.dsh\cache\dsh-stt-hant`（或整個插件目錄）加入端點防護的排除。
2. 不想改防護設定：事先手動編譯（`native/build.ps1`），把 `atvv-capture.exe` 放回 `native/`，或設定 `DSH_STT_HANT_HELPER` 指向它。`provisionWindows()` 會優先用預編譯檔，不再編譯。
3. 錯誤訊息要能指向這兩條路，不要只丟「編譯失敗」。

## 2026-11-23：csc 編譯 WinRT 需要 Windows SDK 的合併中繼資料

**症狀**

- `csc.exe` 編譯 `atvv-capture.cs` 出現 `CS0012: System.Attribute ... System.Runtime`、`CS1545: 語言不支援事件`，或 `add_ValueChanged` 找不到。

**根因**

- .NET Framework 的 WinRT 投影要三件事同時成立：
  1. 參考**合併的** `Windows.winmd`（`C:\Program Files (x86)\Windows Kits\10\UnionMetadata\<ver>\Windows.winmd`），不是 `C:\Windows\System32\WinMetadata` 裡的分命名空間 `.winmd`——那組缺 `Windows` 契約組件，`IAsyncOperation` 會找不到。
  2. 參考 `System.Runtime.dll`、`System.Runtime.InteropServices.WindowsRuntime.dll`、`System.Runtime.WindowsRuntime.dll`。
  3. 原始碼是 UTF-8 無 BOM → 一定要 `/codepage:65001`，否則中文變亂碼。

**規則**

1. `provisionWindows()` 依序找 csc 與 `Windows.winmd`；找不到時錯誤訊息要說「裝 Windows SDK 或改用預編譯 exe」。
2. 參考組齊全時，WinRT 事件可以用 `+=`（投影生效）；只缺 `System.Runtime.InteropServices.WindowsRuntime.dll` 時會退化成 `add_`／`remove_` 存取子。不要為此改寫程式碼，先把參考補齊。
3. 沒有 Windows SDK 的機器：直接走預編譯 exe 路線。

## 2026-11-23：Windows 檢出（`core.autocrlf=true`）讓依賴 LF 的測試失敗

**症狀**

- `test/client.test.js` 的「every stt- class is styled」在 Windows 上失敗：`assert.ok(cssMatch)` 收到 null；其他測試正常。

**根因**

- 測試用 `/\n/` 切 `client.js` 的樣式字串；Windows 檢出是 CRLF，`\n` 前多一個 `\r`，regex 不匹配。

**規則**

1. 測試裡需要匹配行尾時用 `\r?\n`。
2. 不要假設 `git checkout` 的換行；CI 與本機可能不同。

## 2026-11-23：測試用的假 helper 用 shebang，Windows 上 spawn 失敗（EFTYPE）

**症狀**

- `test/native-bridge.test.js` 在 Windows 上 `spawn` 直接 EFTYPE；macOS 正常。

**根因**

- 假 helper 是 `#!` 腳本 + `chmod`；Windows 沒有 shebang，`spawn` 不會自己找解譯器。

**規則**

- 測試裡用 `spawn`／`execFile` 注入 `node <script>` 包一層（`createFakeHelper` 回傳 script 路徑，`native-bridge.test.js` 的 `nodeSpawn`／`nodeExec`），不要依賴 shebang。

## 2026-11-23：DSH 把外掛的子程序關進沙箱，helper 寫不進 cache（Windows）

**症狀**

- 遙控器連得上、按鍵事件（`control 00 02`、`voice-started`）都有進來，但每次放手都出現
  `write-failed 無法寫入錄音檔：拒絕存取路徑 '...\cache\dsh-stt-hant\utterances\utt-*.wav'`。
- `/stt-hant/remote-mic/status` 的 `phase` 卡在 `error`，`utterances` 永遠是空的。

**根因**

DSH 在 Windows 用低完整性（AppContainer／Low IL）沙箱執行外掛 spawn 的子程序：
`DeepSeek Harness.exe` 是 Medium，它 spawn 的 `atvv-capture.exe` 是 Low（`TokenIntegrityLevel` 0x1000）。
`%USERPROFILE%\.dsh\cache\...` 是 Medium 標籤的目錄，Low 程序寫不進去——即使 ACL 寫著 FullControl 也一樣，
因為那是完整性層級（mandatory integrity）而不是 ACL 在擋。沙箱另外給每個子程序一個 `%TEMP%\dsh-subprocess-*`，
但 helper 拿到的是繼承來的 TEMP，不是那個目錄。

**規則**

1. 不要假設外掛 spawn 的子程序能寫 `~/.dsh`。helper 寫檔失敗時，把整份 WAV 以 base64 內嵌在
   `voice-stop` 事件裡（`{"event":"voice-stop","name":"utt-*.wav","wav":"<base64>"}`），由宿主寫進自己的 spool。
   宿主是 Medium，寫得進去；契約仍然是同一條 JSON lines 通道。
2. `Directory.CreateDirectory(outDir)` 也要包 try/catch：沙箱下它同樣會失敗，不能讓 helper 在啟動時就掛掉。
3. 排查方法：`Get-Process atvv-capture` 看有沒有 helper，再查它的 token 完整性；或直接看
   `~/.dsh/cache/dsh-stt-hant/status.log` 的 `write-failed`。沙箱的證據是「同一個路徑，宿主寫得進去、helper 寫不進去」。
4. 這個沙箱不是使用者設定的，是 DSH 的執行環境；不要叫使用者關掉沙箱，讓外掛自己適應。

## 2026-11-23：Windows GATT 快取讓 ATVV 服務「少了特徵」，遙控器睡著時只回 Unreachable

**症狀**

- 第一次成功收音之後，helper 陷入 `reconnecting → connecting → error` 迴圈，
  `status.log` 出現 600 多次 `error atvv-incomplete ATVV 服務缺少必要特徵。`，久久才成功一次。
- 換成新 exe 之後仍然失敗，但診斷行換了：`gatt discovery (Uncached) failed: gatt failed: Unreachable`
  與 `notify audio=Unreachable / Unreachable`。

**根因（兩件事，先分開看）**

1. **快取表可能不完整。** Windows 會把每台裝置的 GATT 表存在 OS 裡。韌體換版、上次連線中斷、
   或別台主機配對過，都可能留下一份「有 ATVV 服務、卻沒有三個特徵」的快取表。
   `GetGattServicesAsync()` 預設走快取，於是服務找得到、特徵找不到 → `ATVV incomplete`，然後無限重連。
2. **快取表可以「不連線」就讀到。** 這是同一個坑的另一半：先讀快取看起來成功（表是完整的），
   但裝置其實沒有連上，接下來第一個 CCCD 寫入就回 `Unreachable`，而 `GET_CAPS` 的寫入會一直掛住不回來。
   所以「先試快取、失敗再 uncached」的順序是錯的——它會把「表存在」誤判成「連線成功」。

**規則**

1. **先 Uncached 再 Cached。** 在 Windows 上 uncached 的 GATT 查詢才會真的建立 BLE 連線；
   快取只當「連線已經在、表也還在」時的退路。兩次都失敗才回報錯誤（錯誤只由最後一次帶 `report` 的嘗試發出，避免重連時洗版）。
2. **`Unreachable` 不等於程式壞了，通常是遙控器在睡覺。** BLE 週邊只在自己廣播時才連得上；
   WinRT 不會替你喚醒它，只會回 `Unreachable`。所以失敗後改為監聽 `BluetoothLEAdvertisementWatcher`
   （Active 模式、比對已綁定的位址），使用者一按鍵就立刻重連；每三次跳過仍強制嘗試一次連線，
   以涵蓋「裝置醒著但已連線、不廣播」的情況。
3. **錯誤訊息要說人話。** `Unreachable` 直接丟給使用者沒有意義；面板要說「遙控器沒有回應，按一下按鍵把它喚醒」。
4. **`notify` 與 `GET_CAPS` 失敗要立刻拋。** 不拋的話 `WriteValueAsync` 會掛住，helper 看起來「活著但沒反應」，
   上層只會看到一個永不結束的 `starting`。
5. **用 UUID 直接要服務，不要列整張表。** 診斷行 `atvv characteristics (Cached, AccessDenied): `（特徵清單是空的）
   才是真正的根因：從**整表列舉**拿到的 `GattDeviceService` 一旦快取過期，查它的特徵就回 `AccessDenied`。
   改用 `GetGattServicesForUuidAsync(<ATVV UUID>, mode)` 直接要那個服務，特徵就正常回來；
   同樣的寫法也用在 DeviceInfo（讀型號）上。這一條取代了「先 Uncached 再 Cached」的整表列舉。
6. **重連要退避。** 睡著的裝置不會因為每兩秒敲一次就醒；連線嘗試本身要等一個 GATT 逾時（約 15 秒）。
   連續失敗改成 2 → 4 → 8 → 16 → 30 秒退避，成功一次就歸零。
7. 診斷資訊（`gatt discovery (...)`、`notify audio=...`）走 stderr，宿主會把它併進 `lastLog`；
   排查時先看 `/stt-hant/remote-mic/status` 的 `lastLog`，比猜快。

## 2026-11-23：宿主被殺掉後 helper 變成孤兒，兩個 helper 搶同一顆遙控器

**症狀**

- 遙控器突然「不能用」：按鍵不再控制盒子，面板卻一直顯示重連。關掉插件後才恢復。
- 或重啟 DSH 後遙控器時好時壞，`status.log` 裡連線與斷線交錯。

**根因**

helper 是宿主 spawn 的子程序，正常情況會跟著宿主一起結束（宿主關掉它的 stdin，helper 把 EOF 當關機指令）。
但宿主被強制殺掉（當機、工作管理員結束、筆電強制關機）時，helper 可能還在一個 GATT 呼叫裡，
最長會多活十幾秒；如果宿主很快重啟，新舊兩個 helper 會同時連同一顆遙控器，互相把對方踢掉。
遙控器的 BLE 連結被兩邊輪流搶，它的 HID 按鍵就跟著失效。

**規則**

1. **用 pid 檔**：spawn 後把 `{ pid, hostPid }` 寫進 `<cache>/helper.pid`，exit 時刪掉。
2. **啟動時清理**：插件載入時（以及每次 spawn 前）讀 pid 檔——原宿主還活著就**不要動**（那是另一個 DSH 實例的），
   原宿主不在了才殺掉殘留的 helper（SIGTERM，等兩秒，再 SIGKILL）。
3. **關閉要三段式**：關 stdin（helper 的正常關機路徑）→ SIGTERM → 三秒後 SIGKILL；
   宿主另加 `process.once('exit')` 鉤子，正常退出時也帶走 helper。
4. **不要假設 stdin 一定關得掉**：helper 若卡在 GATT 呼叫裡，EOF 要等它回到事件迴圈才處理得到，
   所以宿主端一定要有 SIGTERM／SIGKILL 的後手，不能只靠 stdin。

## 2026-12-01：沒有遙控器時，錄音鍵不能用

**症狀**

- 遙控器沒電、沒配對或連不上（`/stt-hant/remote-mic/status` 顯示 `reconnecting` / `ATVV incomplete`），
  面板的「遙控器」卡看起來一切正常，但對話框旁的小控制只說「未綁定遙控器」。
- 想用鍵盤或一般麥克風錄音，卻找不到地方設定；舊的「鍵盤快捷鍵」卡和遙控器按鍵卡是兩套互不相干的機制，
  遙控器按鍵那套還只在面板開著時才作用。

**根因**

1. 錄音觸發被綁在「遙控器」這個可選裝置上：按鍵監聽掛在面板的 `document`，而面板只在使用者打開時才存在。
2. 鍵盤快捷鍵走另一條 `window` 監聽，兩套綁定、兩套狀態，使用者無法用同一組鍵同時涵蓋鍵盤和遙控器。
3. 對話框控制只回報遙控器綁定狀態，沒有顯示真正在用的收音設備，所以「只有麥克風」看起來像不完整設定。

**規則**

1. **錄音觸發不能依賴可選裝置的綁定。** 遙控器對作業系統就是鍵盤；同一組綁定要能從 `window` 收到鍵盤與遙控器事件，
   面板關著也要有效。遙控器綁定只留給它自己的麥克風（ATVV）。
2. **一套綁定、一個錄音 session。** 把「開始／停止」「停止（錄音中）」、按住模式、複製模式收進同一個 runtime；
   面板與對話框只訂閱它，不要再各養一份 state。
3. **UI 要顯示現在的收音設備**，不是「有沒有遙控器」。沒有遙控器時，麥克風＋一組錄音鍵就是完整設定。
4. **舊綁定要遷移。** v0.1 的 `dsh-stt-hant.hotkey` 移入「開始／停止」並預設按住模式；舊的
   `dsh-stt-hant.remote.start`／`.stop`／`.hold` 沿用同一個鍵名，避免使用者重綁。
5. **綁定的鍵會攔截輸入。** 這是刻意的：明確綁定的鍵在輸入框內也要能觸發。說明文字要建議 F 鍵、修飾鍵或遙控器專用鍵，
   不要讓使用者把一般字母綁成錄音鍵後才發現打不了字。
6. **測試要覆蓋「沒有遙控器」這條路。** 客戶端冒煙測試要模擬一個已綁定的錄音鍵、沒有 remote 狀態，
   確認它會啟動麥克風 session；面板與對話框也要能 render，不能只有模組註冊成功。

## 2026-12-01：遙控器的語音鍵錄不進去（單獨的修飾鍵被擋）

**症狀**

- 在「錄音按鍵」卡按「綁定」，然後按遙控器的語音鍵，面板一直顯示「正在等按鍵」，8 秒後自己取消；
  「最近收到的按鍵」明明列出 `⌃Control` / `ControlRight`，代表按鍵有送到頁面，但綁不進去。

**根因**

1. 綁定流程刻意拒絕修飾鍵（`capture()` 見到 `MODIFIER_KEYS` 就直接 `return true`），規則來自舊版
   「修飾鍵不能單獨綁定，只能綁組合鍵」。
2. 小米藍牙語音遙控器的語音鍵**就是一顆單獨的右 Ctrl**（Raw Input 回報通用 `VK_CONTROL`，靠 `E0` 旗標分左右）。
   於是它唯一的按鍵剛好被那條規則擋死，遙控器等於完全不能用來觸發錄音。

**規則**

1. **單獨的修飾鍵是合法的錄音鍵。** 遙控器只送得出一顆鍵，擋掉修飾鍵等於擋掉整個裝置。
2. **左右要分得開。** 綁定存 `key` ＋ `code`（`ControlLeft` / `ControlRight`），不要只靠 `event.key`；
   否則綁右 Ctrl 會連左 Ctrl（日常快捷鍵）一起觸發。
3. **單獨修飾鍵只比對 key＋code，不比對修飾鍵旗標。** 修飾鍵自己的 `keydown` 上 `ctrlKey` 是甚麼，
   各平台不一致（Windows 報按下，有些平台報未按）；而同一組 key＋code 不會由其他按鍵產生，所以忽略旗標才可靠。
4. **面板要講清楚。** 建議綁右邊那顆（右 Ctrl／右 Shift），綁左邊會和系統快捷鍵撞；不要只寫「修飾鍵不能單獨綁定」。

## 2026-12-01：綁了遙控器鍵，鍵盤快捷鍵就不見了

**症狀**

- 使用者先用鍵盤的 F9 綁「開始／停止」，之後為了遙控器改綁右 Ctrl，結果 F9 失效；
  想兩者並存，但一列只有一個綁定，再綁一次就把原本那顆蓋掉。

**根因**

- 一列只存一個 binding（單一物件），把「鍵盤用的鍵」和「遙控器用的鍵」當成同一個設定。
  但這兩顆本來就不會是同一顆：鍵盤挑不影響打字的鍵（F9），遙控器只有右 Ctrl。

**規則**

1. **一個動作可以有多顆觸發鍵。** 每列存清單（上限兩顆：鍵盤一顆、遙控器一顆），比對時任一顆命中就觸發。
2. **儲存格式要能升級。** 舊資料是單一物件，讀取時要包成清單；寫回一律寫清單，不要讓新舊格式並存。
3. **一顆鍵只能屬於一列。** 綁到另一列時要自動從原本那列移除，否則同一顆鍵會同時「開始」和「停止」。
4. **面板要能看到每一顆、也能只刪一顆。** 一列只顯示一顆時，使用者無法判斷自己有沒有蓋掉舊的。




## 2026-12-01：兩個麥克風共用一套錄音鍵，同一句話會被錄兩次

**症狀**

- 遙控器的語音鍵對 Windows 來說同時是「右 Ctrl」鍵盤事件；綁在「錄音按鍵」卡時，
  按下去除了 ATVV 讓遙控器收音，系統麥克風也開始錄。ATVV 一通，同一句話就會被
  兩個麥克風各錄一次、各貼一次。
- 使用者要的是「每個麥克風有自己的錄音按鍵」，不是「一組鍵給所有麥克風共用」。

**根因**

- 綁定只有「動作」（開始／停止），沒有「是哪個麥克風」。遙控器自己的麥克風由
  ATVV 小幫手在 BLE 上開始，鍵盤事件叫不動它；但鍵盤事件又確實會到，於是兩條路
  同時被觸發。

**規則**

1. **綁定要綁到麥克風，不只綁到動作。** 現在有三個插槽：`toggle`、`stop`（系統麥克風）
   和 `remote`（遙控器自己的麥克風）。`remote` 只收一顆鍵，因為遙控器只有一顆語音鍵。
2. **一顆鍵只屬於一個插槽**（原本的「一顆鍵只屬於一列」擴大到三個插槽）。綁到
   `remote` 時要把它從 `toggle`／`stop` 移除，反之亦然。
3. **ATVV 連得上時，`remote` 的鍵只交給小幫手。** 判斷用宿主回報的狀態
   （`support === 'supported'`、`enabled`、`phase` 是 `ready`／`recording`），
   不要在 client 端猜「有沒有遙控器」。
4. **ATVV 連不上時要退回鍵盤路徑**，用選定的麥克風錄音。否則在 ATVV 未通的機器上
   綁了這顆鍵等於把它變成廢鍵——那正是使用者原本抱怨的狀況。
5. **提示要寫出「現在是哪一種」**：面板那一列下面直接寫「ATVV 連得上：由遙控器收音」
   或「ATVV 未連線：用上面選的麥克風」，使用者才不會以為綁定沒生效。
## 2026-12-01：面板是一堆卡片，沒有一條路

**症狀**

- 使用者原話：「下面那個插件有點跳脱，未有一個完整的邏輯。」麥克風能收音了，但面板由上到下
  是「識別服務 → 繁體轉換 → 錄音按鍵 → 遙控器綁定 → 遙控器麥克風 → 測試錄音」：
  真正要用的麥克風選擇排最後，錄音按鍵卡又叫你去「下面的測試錄音」選麥克風，
  輸出（插草稿／貼前景）藏在錄音按鍵卡裡面。

**根因**

- 卡片是按「功能」而不是按「使用順序」加的：每加一個功能就 append 一張卡，
  於是先做的設定項（辨識、轉換）排最前，後做的核心動作（收音）排最後。

**規則**

1. **面板要按使用順序排，不是按開發順序排。** ① 麥克風 → ② 錄音按鍵 → ③ 輸出 →
   ④ 辨識與繁體 → ⑤ 遙控器（選配）。設定項在後，動作在前。
2. **頂部要有一條流程摘要**（麥克風 → 錄音鍵 → 輸出），直接回答「現在按什麼、文字去哪裡」；
   它跟綁定和輸出的狀態一起更新，不要只在卡片裡面各自顯示。
3. **一張卡只講一件事。** 輸出設定（插草稿／貼前景／複製／測試注入）從錄音按鍵卡拉出來自己一張，
   錄音按鍵卡只管「哪顆鍵」。
4. **參照要用方向＋新名字。** 卡名改了（測試錄音 → 麥克風與試錄）就要同時改所有
   「上面／下面的某某卡」的文案，否則使用者照著找會找不到。
5. **診斷收起來。** 最近收到的按鍵是「按鍵沒反應」時才看的，放在 `<details>` 裡，
   不要夾在主要流程中間。
## 2026-12-01：全域按鍵小幫手被端點防護當成 keylogger

**症狀**

- 用 `csc.exe` 編好 `global-key.exe`，執行 `--version` 就被 Cortex XDR 隔離：
  `Cortex XDR code C0400055`、`Prevention description: 检测到可疑可执行文件`、
  `Quarantined: True`。同一個資料夾早前編的 `textin.exe` 反而照跑。

**根因**

- 一支「常駐、讀整個系統鍵盤」的程式，行為特徵就是 keylogger：註冊 Raw Input
  （`RIDEV_INPUTSINK`）、隱藏視窗、長時間收鍵。EDR 用行為＋靜態特徵判它，不是看
  有沒有惡意意圖。同樣是 `csc` 編出來的小幫手，只做剪貼簿注入的 `textin.exe`
  不會被攔。

**規則**

1. **不要把「本機驗證通過」當成「功能可用」。** 這台機上全域按鍵小幫手根本執行不到，
   所以只能驗到「編譯零錯誤 ＋ 宿主／路由／client 的單元測試」，實機收鍵要由使用者
   在白名單之後自己驗。
2. **提供 prebuild 路徑**：`native/build.ps1 -Target globalkey` 先編好
   `native/global-key.exe`，插件會優先用它（`DSH_STT_HANT_GLOBAL_KEY` 可指向別處），
   不需要宿主執行時編譯。
3. **要嘛白名單、要嘛沒有**：Managed 機器上這功能取決於 IT 是否放行插件 cache 目錄；
   沒有白名單就退回「視窗有焦點」模式，功能仍然完整可用，只是要切回 DSH。
   （後來改用 `RegisterHotKey`＋Python 降級，見下面兩則。）
4. **文件要寫清楚這個取捨**，不要讓使用者以為是插件壞了（`docs/DETAIL.md` 的
   「全域按鍵」一節有寫）。

## 2026-12-01：工具命令跑在 Low integrity，實機測試全部假陰性

**症狀**

- 小幫手明明印了 `ready`（還列出 3 個鍵盤裝置），但按實體鍵**零事件**。
- 同一個 shell 裡 `GetAsyncKeyState(F9)` 永遠是 0，`keybd_event` 回
  `ERROR_ACCESS_DENIED (5)`，`GetLastInputInfo` 的時間戳完全不動。

**根因**

- DSH 的沙盒把工具命令降到 **Low Mandatory Level** 執行（`whoami /groups` 顯示
  `Mandatory Label\Low Mandatory Level`）。Low IL 進程既收不到 Raw Input，也不准注入輸入，
  所以「收不到鍵」是測試環境的假象，不是產品的問題。

**規則**

1. **驗輸入一定要在正常（或更高）完整性層級跑。** 用 `danger-full-access` 重跑，
   `whoami /groups` 變成 `High Mandatory Level`，同一支 helper 立刻收到 `vk=120`（F9）。
   先確認層級，再判斷產品好壞。
2. **背景 job 才活得過調用邊界**：每次 `pwsh` 調用結束，它 spawn 的子進程都會被一起收掉；
   長時間的監聽要用 `run_in_background` 的 job。
3. **Raw Input 看不到 `SendInput`／`keybd_event` 注入的鍵**，這是正常行為。要驗「有沒有收到鍵」
   用注入可以（會收到，`dev:"0x0"`、`scan:0`），要驗「實體鍵」就要請使用者按。

## 2026-12-01：全域按鍵改用 RegisterHotKey（唔再旁聽全鍵盤）

**為甚麼改**

- 使用者問得很準：「禁止常駐全鍵盤讀取，應該並沒有吧？」——對，被攔的不是「讀鍵盤」這個動作，
  而是「即時編譯、無簽章、匿名的 exe ＋ 全鍵盤旁聽」這個組合。與其跟 EDR 鬥，
  不如改成**只訂閱使用者綁定的那一顆鍵**：`RegisterHotKey` 之後 Windows 只送 `WM_HOTKEY`，
  其餘按鍵小幫手一個都看不到，行為上根本不是 keylogger。實測同一部機即時通過。

**踩到的三個坑**

1. **`RegisterHotKey(NULL, …)` 綁到「呼叫它的執行緒」。** 綁定指令由 stdin watcher 執行緒處理，
   而 watcher 沒有 message loop，所以 `WM_HOTKEY` 永遠沒人收。→ 綁定指令要排隊，
   由**視窗所屬的執行緒**處理（`PostThreadMessage(WM_APP)` 叫醒它）。
2. **用別的執行緒的視窗去註冊會回 `1408 ERROR_WINDOW_OF_OTHER_THREAD`。** 同上：
   註冊與註銷都必須在視窗執行緒做。
3. **快捷鍵沒有 key-up，而且會吞掉那顆鍵。** 所以鍵盤版本只能是「按一下開始、再按一下結束」；
   `hold` 模式在 hotkey 路徑要自動退回 toggle，否則會錄不停。要按住說話請用遙控器
   （ATVV 音訊流的 `voice-start`／`voice-stop` 仍然有完整的按下與放開）。

**另一個順手修掉的 bug**

- 小幫手原本在 watcher 執行緒呼叫 `DestroyWindow` 來關機，但跨執行緒 `DestroyWindow` **不會叫醒**
  主執行緒卡住的 `GetMessage`，結果 stdin 關掉後它照樣常駐。→ 改成
  `PostThreadMessage(mainThreadId, WM_QUIT, …)`。這個 bug 兩份 helper（C# 與 Python）都有。

## 2026-12-02：遙控器那粒鍵「出邊感應唔到」——單獨修飾鍵永遠註冊唔到快捷鍵

**症狀**

- 面板綁好了錄音鍵（遙控器的右 Ctrl），DSH 裡面按得到，切去其他視窗就完全冇反應。
- 宿主一直見到 `bound keys=0`：面板送來的綁定全部落在 `skipped`。

**原因**

- Windows 的系統快捷鍵一定要是 `MOD_* + 一個普通鍵`（`RegisterHotKey(hwnd, id, MOD_NOREPEAT, vk)`），
  **單獨一粒 Ctrl／Shift 根本冇得註冊**。右 Ctrl 正好就係遙控器語音鍵，所以必然被
  `virtualKeyFor()` 拒絕、必然收唔到。

**解法：只查詢你綁定的那一粒鍵**

- 面板照樣把綁定送上去；宿主先試 `virtualKeyFor()`（快捷鍵），失敗再試新增的
  `pollVirtualKeyFor()`（修飾鍵 → 0xA0–0xA5、0x5B／0x5C）。
- 後者用 stdin 指令 `watch <slot> <vk>`，小幫手只對那一粒鍵每 30 ms 查一次
  `GetAsyncKeyState`，狀態有變就吐 `{"t":"hotkey",…,"down":true|false,"poll":true}`。
  用 `SetTimer`／`WM_TIMER` 在同一個視窗執行緒做，冇額外執行緒，亦避開跨執行緒註冊的坑。
- 有 key-up 之後，`hold`（按住說話）在 `watch` 路徑照樣成立：client 的 `recordingKeys.polled`
  由事件帶落嚟，`hotkeyOnly` 只對真正冇 key-up 的快捷鍵生效。
- **唔會吞鍵**：`GetAsyncKeyState` 只係問狀態，右 Ctrl 喺其他程式照用。

**驗證**

- 用 `keybd_event` 注入右 Ctrl（工具外殼要 High integrity 才注入得入），小幫手依次吐
  `down:true` 與 `down:false`，`bound` 回覆帶 `poll:true`，關 stdin 後正常退出。
- `test/key-map.test.js`、`test/global-key-bridge.test.js`、`test/global-key-routes.test.js`
  都補了 `watch` 路徑的斷言。
## 2026-12-02：端點防護（EDR）把 PowerShell 內容當 keylogger，整個 DSH 被終止

**症狀**

- 開發／使用插件時 DSH 突然消失，host 以 `3225419877` 退出；
  `status.log` 見到 `helper 結束（code=3225419877）`，`atvv-capture.exe` 一齊死。
- 端點防護記錄見到 `TerminateCausality`，被殺的是 `DeepSeek Harness.exe` 那棵樹。

**根因**

- 觸發的不是插件的音訊／辨識程式，而是 **端點防護的腳本掃描**，兩類誤報：
  - 命令列版本：用 `pwsh` 執行 `git commit`，訊息內文含鍵盤 API 名稱，
    整段指令成為掃描對象，被當成鍵盤側錄特徵。
  - DSH 內建功能：列「用哪個 App 開啟檔案」的 `associations.ps1`
    內含 user32 訊息迴圈的 C#，被誤判成同類腳本。
- 端點防護的動作是 `TerminateCausality`：整棵 DeepSeek Harness 連所有子程序
  （包括插件的 helper）一齊殺。所以插件只是「連坐」，不是被檢出的檔案。
- 同一天早上編譯版全域按鍵 helper 亦被隔離，已有 `global-key.no-exe`
  走 Python 版。

**規則**

1. **commit message 一律寫入檔案，用 `git commit -F <file>`。** 不要把含鍵盤 API
   名稱的字串放進 pwsh 指令；`-m "..."` 的內容會成為腳本掃描對象。
2. **開發時少用 DSH 的「開啟檔案／用其他應用開啟」。** 它會叫
   `associations.ps1`，有機會被端點防護誤判；要用就預期 DSH 可能被終止。
3. **不要嘗試關端點防護。** 受管機器由 IT 管理、有 tamper protection；
   要永久放行只能由 IT 在管理台加 scoped exception（process／路徑／規則）。
4. 這是 EDR 的**誤報**，不是插件要改行為；helper 已用 Python 降級，不需要再改。

## 2026-12-06：macOS 全域按鍵——唔要權限的那條路，同三個合成事件假象

**目標**：macOS 都想要「整個系統」錄音鍵，最好連「輸入監控」權限都不用。

**查證結果**

- **Carbon `RegisterEventHotKey` 在 macOS 27 仍然註冊成功**（bare F19、
  `Cmd+Shift+F18` 都回 `noErr`，`ref != nil`），唔需要 TCC。但它有兩個死穴：
  1. 表達不到「單獨一顆修飾鍵」——而遙控器嗰粒就係右 Ctrl；
  2. Sequoia 起，部分修飾組合（例如 option+shift）註冊會回 `-9868`
     （Apple Developer Forums 有報告，Hammerspoon #3699 亦中）。
  所以 macOS 唔行 hotkey 路線，改用 **listen-only `CGEventTap`**：
  按落／放開都有（按住說話成立）、唔會吞鍵、任何鍵都收得到。

- **tap 天生看整副鍵盤**：系統沒有「只訂閱一顆鍵」的 API。小幫手要在**自己
  內部**過濾，只把綁定的鍵寫入 stdout——DSH 進程永遠收不到其餘按鍵。
  專案文案不可以再寫「其他按鍵一個都看不到」，要寫「不會送進 DSH」。

**三個會令測試講大話的假象**

1. **合成鍵不一定送到 tap**：`CGEventPost` 要 Accessibility 才注入普通
   keyDown/keyUp；但**修飾鍵的 flagsChanged 不需要**。結果是「合成 F8 冇
   反應、合成右 Ctrl 有反應」，看上去似 tap 壞，其實係發射端冇權限。
   驗證時要同時印 `AXIsProcessTrusted()`；唔係 true 就唔可以用合成普通鍵。
2. **TCC 對未簽名執行檔按路徑認人**：同一份程式碼重新編譯到另一個路徑，
   授權就冇了；`AXIsProcessTrusted()` 會由 true 靜靜變 false。用舊的、
   已授權的那支 poster 才重現得到。
3. **合成／重映射的修飾鍵可能只有通用位**：真機 `flagsChanged` 帶左右裝置
   位（右 Ctrl `0x2000`），合成事件可能只有 `maskControl`。只認裝置位會把
   「按下」判成「放開」——要 `(flags & deviceBit) || flags.contains(genericMask)`。

**順手踩到的**

- tap 會被系統停用（`tapDisabledByTimeout`／`tapDisabledByUserInput`），
  要在回呼裡 `CGEvent.tapEnable(tap:enable:)` 重新啟用，否則用一陣就靜音。
- `swiftc` 的 module cache 預設在 `/var/folders/...`，DSH 的沙箱同 agent 的
  檔案政策都可能寫不進去；編譯時要 `-module-cache-path <cache>/module-cache`。
- 權限到手前唔好報 `ready`：小幫手要繼續等（每 2 秒檢查一次
  `CGPreflightListenEventAccess()`），一授權就自己接上；面板同時寫出系統設定
  路徑，唔好只寫「失敗」。

## 2026-12-08：「整個系統」的按鍵，文字卻只進 DSH 草稿

**症狀**

- 使用者原話：「這個按鈕的行為我預期是他會透過貼上在全域輸出文字，現在只能夠
  限制在 DSH 的對話框中，就算在 DSH 中都不是所有位置能夠輸出。」
- 面板寫「監聽範圍：整個系統」、狀態寫「全域按鍵：已啟動」，但錄完音文字只落在
  對話框草稿：人在記事本時一個字都看不到；在 DSH 裡把游標移到別的欄位（搜尋、
  設定）也不會出現在那裡——草稿是插進對話框的，跟游標在哪無關。

**根因**

- 面板把同一件事拆成兩個互不相干的控制項：設備區的「監聽範圍」決定**鍵**在哪裡
  聽得到，功能區的「文字去向」決定**字**去哪裡。兩者可以各自合法地錯開，而
  「全域鍵 + 草稿」正是最容易留下的組合——先選了草稿，之後才把鍵改成全域。
- 草稿的交付走對話框自己的 `inputActions.insertText()`：只有開著對話的頁面才有
  那個控制項；沒有對話時退回剪貼簿，而且**沒有告訴任何人**，所以看起來就是
  「按鍵沒反應」。
- 舊版只在「使用者從未選過文字去向」時才自動跳到前景視窗，選過一次之後就再也
  不會被修正。

**規則**

1. **目的地要跟著「聽牌的範圍」走，不要容許說不通的組合。** 全域按鍵時文字一律
   貼到前景視窗，草稿不是選項；範圍改回視窗時草稿自動回來。存的是使用者自己的
   選擇，不是被覆寫後的值。
2. **交付失敗要退讓，不要靜靜吞掉。** 沒有對話框就貼、沒有小幫手才複製，並在
   面板寫一行。剪貼簿是最後手段，不是預設答案。
3. **「有焦點」不等於「收得到字」。** DSH 在前景但游標停在側欄／卡片／按鈕時，
   貼上是貼到空處；這時改插回對話框草稿。
4. **面板的承諾要與行為一致。** 提示只寫「錄音鍵在任何視窗都有效」，使用者會讀成
   整個功能有效；文字去哪裡要寫在同一段話裡。

## 2026-12-08（晚）：macOS 的全域貼上——做得到，但驗證極容易講大話

**結論**：macOS 從頭到尾都可以跟 Windows 一樣「講完嘢貼到你正在用的視窗」。
`native/textin.swift` 用 `NSPasteboard` 快照 → `CGEventPost` 送 Cmd+V → 還原，
權限是**輔助使用**（Accessibility）。

**權限認人，唔係認路徑**

- 由 DSH 的子程序問 `AXIsProcessTrusted()`、`CGPreflightPostEventAccess()`，
  喺這台機都回 `true`——macOS 認的是 responsible process，即 **DeepSeek Harness**，
  唔係快取槽裡那支執行檔。
- 所以 2026-12-06「TCC 對未簽名執行檔按路徑認人」那條，**唔適用於永遠由 DSH
  開出來的小幫手**：內容尋址快取每次編譯都換路徑，授權仍然在。獨立跑的執行檔
  才會逐次授權。
- 唔好自己叫 `AXIsProcessTrustedWithOptions` 彈框：權限對話框會掛住個進程，
  而且每次失敗都彈一次。寫清楚要開邊一格就夠（授予後唔使重啟 DSH）。

**三個令測試講大話的陷阱**

1. **無選單的視窗收不到 Cmd+V。** 第一次用一個只有 `NSTextView` 的接收視窗做
   端到端測試：helper 回 `ok:true`、剪貼簿還原成功、時間數字靚，但視窗一個字都
   冇。原因係 Cmd+V 由 **Edit 選單的 key equivalent** 處理，`NSTextView` 自己
   唔會收——看起來完全像「合成事件冇送到」，其實係目標程式唔認這個 chord。
   測試工具要好似真程式咁裝一個選單（`Paste`，`keyEquivalent: "v"`）。真程式
   九成都有 Edit 選單，所以呢個只係測試假象，但足以令人去查錯方向。
2. **安全輸入會靜默吞鍵。** 前景程式開咗 secure input（密碼欄、部分終端）時，
   `CGEventPost` 照樣「成功」，字就冇到。要在 helper 用
   `IsSecureEventInputEnabled()` 先判斷，並直接講明係安全輸入，唔好報「已貼上」。
3. **修飾鍵可能仲按住。** 遙控器粒語音鍵就係右 Ctrl，錄音鍵亦可能是修飾鍵；
   Ctrl 仲按住時送 Cmd+V，部分程式會讀成 Ctrl+Cmd+V。helper 會先等最多 400 ms
   （`CGEventSource.flagsState(.combinedSessionState)` 睇實際按住邊幾粒）才貼。

**順手記低**

- 剪貼簿還原要識退讓：貼上同還原之間如果 `changeCount` 變了，代表使用者自己
  複製了新東西——**唔好還原**，否則會覆蓋佢啱啱複製嘅內容；照樣回
  `clipboardRestored:false`，令面板講真話。
- 逐字模式（`--mode type`）用 `keyboardSetUnicodeString` 一次送一小段；每段
  唔好切開 surrogate pair，亦唔好一次過送整句（有編輯器會截斷）。
- `swiftc` 的 module cache 一定要釘在快取槽（`-module-cache-path`），否則沙盒
  寫唔到 `/var/folders/...`，編譯直接失敗——同 `native/global-key.swift` 一樣。
- `--clipboard-test` 唔會打字，只做備份／寫入／讀回／還原，適合在任何機器上
  先驗一次「剪貼簿這半」；`--permission` 只讀三個旗標。兩個都可以照跑。

**規則**

1. **「helper 回 ok」不等於「目標收到字」。** 驗證要喺目標程式讀返段文字，
   唔係睇 JSON。
2. **權限訊息寫到可以照做**：系統設定 › 隱私權與安全性 › 輔助使用，勾
   DeepSeek Harness；授予後再貼一次即得，唔使重啟。
3. **一個平台有的功能，另一個平台唔可以只寫「未實作」而唔講原因**——但反過來，
   做得到就唔應該再留低「只有 Windows」這種句子，文案同程式要一齊改。

## 2026-12-09：揀了「按住說話」，但按鍵只會切換

**症狀**

- 使用者原話：「我現在無法啓動按住說話，現在只能夠切換。」面板明明有「按住說話」
  可以揀，揀了之後按住錄音鍵，放開卻不會停——要再按一次才停，即係仍然係切換。
- 宿主日誌見到連續八次同一個鍵的 `down`，中間冇任何 `up`（F5，`poll:false`）。

**根因**

- Windows 的 `RegisterHotKey` 會吞掉按鍵的 **按下**，所以小幫手只收到 `WM_HOTKEY`
  （冇放開）。client 收到快捷鍵事件時 `hotkeyOnly` 為 true，所以連 `holdKey` 都
  唔會記——「按住說話」對快捷鍵註冊的鍵等於從一開始就冇可能。
- **但係第一輪判斷錯咗一半**：以為放開完全收唔到。實際上 Windows 只吞按下，
  **key-up 仍然送到前景視窗**——用「按鍵測試」頁一睇就看到同一刻有
  `全域 ↓ F5`（小幫手）同 `視窗 ↑ F5`（頁面）。所以唔需要放棄會吞鍵的快捷鍵。
- 面板的停用條件（`enabled && hotkeys && !polled`）只問「有冇任何一顆被 watch
  的鍵」，而使用者另一顆鍵（右 Ctrl）正是 watch，所以按鈕一直撳得落——但實際
  用嗰顆 F5 係快捷鍵。**控制項的可用性同實際行為脫節。**

**規則**

1. **一條路收唔到，唔代表另一條都收唔到。** 小幫手冇放開，頁面有；兩條捕獲
   路徑唔係互相排斥，落結論前要先睇齊所有來源（按鍵測試頁就是為此而存在）。
2. **快捷鍵只吞按下。** 「按住說話」用「小幫手收到按下 → 前景視窗收到放開」
   收尾，就唔需要為咗放開而放棄吞鍵；代價只是錄音時 DSH 要在前景，面板要寫明。
3. **停用條件要對準真正原因。** 「某一顆鍵被 watch」唔代表「你嗰顆鍵可以按住」；
   與其灰掉按鈕，不如令它真正可行，並寫清楚限制。

## 2026-12-09（下午）：鍵綁在「遙控器語音鍵」列，按了完全冇反應

**症狀**

- 使用者：「還有出去了就也有同樣嘅情況，我懷疑是因為之前你試透過遙控器的麥克風來
  判定，所以剛才咪高峰有少少問題就後備路徑失效了。」
- 鍵盤 F5 綁在「遙控器麥克風（ATVV）」卡的「遙控器語音鍵」列。ATVV 狀態係
  `ready` 時按 F5，主機完全冇反應（錄音冇開始、頁面亦冇提示）。同一時間 ATVV
  助手自己錄了一段 10.35 秒語音——`voice-started` 係遙控器裝置發出的，同 F5 無關。

**根因**

- `handleDown` 見到 `matched === 'remote'` 而 `remoteMicOwnsKey()`（ATVV
  `phase` 係 ready／recording）就 `return true`，即係「交畀遙控器」，唔會開系統
  麥克風。
- 但 ATVV 串流係**由遙控器自己嗰粒鍵喺裝置側開始**，插件叫唔到佢。所以綁鍵盤鍵
  （F5）喺嗰列，等於按完之後**兩邊都冇錄音**：ATVV 唔會開始，系統麥克風又已經交咗
  出去。
- 呢個係把「呢一列嘅鍵」當成「遙控器嗰粒鍵」的假設；只有**單獨修飾鍵**（右 Ctrl）
  才可能是遙控器嗰粒鍵。

**規則**

1. **交接之前要確認對方真係可以做嘢。** 「ATVV 狀態 ready」只代表連線健康，唔代表
   **呢個鍵**可以令它開始；只有遙控器自己會送的鍵（單獨修飾鍵）才配交接。
2. **鍵盤鍵綁在遙控器列要有合理下場**：唔係靜靜冇反應，而係退回去用系統麥克風錄音
   ——並且面板寫清楚。
3. **唔好假設「狀態 ready」等於「每次按都收到」**：BLE 會睡、會斷；任何依賴遠端
   裝置的交接都要有本地後備。

## 2026-12-10：面板寫「系統預設麥克風」，但實際一直由遙控器收音

**症狀**

- 使用者原話：「現在有一個情況就是他不會再有遙控語音輸入法的時候主動選擇遙控的
  語音，而是選擇系統預設的那個。」當時遙控器麥克風狀態係 `ready`。
- 追查 `~/.dsh/cache/dsh-stt-hant/telemetry.jsonl`：同一時段（10:23）那兩段語音
  （14.88 秒、3.96 秒）都係 ATVV 小幫手寫出的 `utt-*`，即係**遙控器麥克風一直有
  收音**，佢冇被換走。

**根因**

- 面板頂部摘要的「麥克風」一格、功能卡「收音：…」那一行、對話框小控制的 tooltip，
  全部都寫死 `activeDeviceLabel`——系統麥克風清單選的那支，未選就是
  「系統預設麥克風」。ATVV 連唔連上都好，這幾行字都一樣。
- 使用者唯一睇得到的「收音來源」就是這幾行，於是推斷成「它選了系統預設那一支」。
  **插件冇壞，係它講錯。**
- 第二個講錯的地方：ATVV 卡那一列的說明只問 `remoteMicOwnsKey()`（連線狀態），
  冇問「這一列綁嘅係咩鍵」。綁鍵盤鍵（F5）時說明仍然寫「按這顆鍵會由遙控器自己
  的麥克風收音」，但程式實際走系統麥克風（見上一節）。
- 更根本：**冇任何一條路徑記錄「這次是誰錄的」**。UI 只能由 ATVV 狀態推測，而
  「過去發生咩事」同「而家連線健唔健康」係兩件事。

**修正**

- 新增 `captureSource`：系統麥克風在 `micSession.start()` 真正入到 `recording`
  時寫入自己（連裝置名），遙控器在宿主完成句到達時寫入自己。面板多一行
  「上次收音：遙控器麥克風（裝置）／系統麥克風（裝置）」，對話框 tooltip 亦讀
  同一個事實。
- 摘要與 tooltip 的「收音」改為報告**下一次**會用哪一支（ATVV 已連線＝遙控器），
  「上次收音」報告**剛剛**用咗邊一支；一個講預測、一個講證據，唔會再混。
- ATVV 卡那一列的說明改為由 `remoteKeyCanStartRemote()`（係咪單獨修飾鍵）決定：
  鍵盤鍵會出現「這一列綁的是鍵盤鍵…」並用 warn 色，不再假稱遙控器收音。

**規則**

1. **狀態唔係證據。** `phase === 'ready'` 只代表連線健康，唔代表上一段錄音係邊支
   收音。要講「剛剛」，就要在收音那條路徑開始／完成時落記錄，UI 讀那份記錄。
2. **一句說明只回答一個問題。** 「ATVV 卡那一列」的說明答「這顆鍵會點」，所以條件
   必須包括「這顆鍵係咪單獨修飾鍵」；連線狀態只答「小幫手健唔健康」。
3. **預設值會說話。** 「系統預設麥克風」這個 fallback 字串放在最顯眼的位置，就等於
   插件聲稱自己用系統麥克風。顯示「上一次」嘅證據，好過顯示一個錯嘅預測。

## 2026-12-12：酒館（插件頁）收唔到遙控器嘅字——貼上貼咗去「OS 的焦點」，不是你的游標

**症狀**

- 使用者原話：「普通的語音輸入可以，遙控器的輸入沒有。」同一個 DSH 視窗、同一個
  面板開住：對話框嗰粒麥克風（系統麥克風）打得入，遙控器語音鍵講完一個字都冇。
- 位置係酒館（`dsh-tavern`）那條「跟 XX 說些什麼」欄。

**根因**

- 交付次序把「貼到前景視窗」交畀宿主：helper 只係對 **作業系統的焦點** 送 Cmd+V。
  插件頁自己的輸入框係頁面裡的一個 element；焦點一走（點卡片、點列表、按鈕、
  或者酒館正在生成而 `disabled: chat.busy`），貼上就落空，而 helper 照樣回
  `ok:true`——「成功」只代表條 chord 送出了。
- 另一條路 `insertQuickText()` 只認 DSH 的 composer。插件頁把 `main` 座位換成
  自己那頁之後，草稿即使寫入成功都冇人見到。
- 酒館那個欄係 **React 受控 textarea**（`value={chat.draft}` + `onChange`）。
  直接改 `el.value` 不會通知 React，畫面會彈返舊值——所以「寫入」要按瀏覽器自己
  那套：用 prototype 的 value setter 改，再 dispatch `input`，React 的 onChange
  才會收到。

**規則**

1. **DSH 自己在前景時，不要叫小幫手貼。** 先寫進頁面裡正在編輯的那一格：
   - `document.activeElement` 要鑽入 `shadowRoot`（插件頁可能把輸入框藏在裡面）；
   - 焦點掉了就用「最後 focus 過而仍然顯示得到」的那一格（`getClientRects()`
     冇 box 就係收埋咗，唔可以寫）；
   - `disabled`／`readOnly` 的框不是目的地。
2. **寫完要讀返值。** 讀返一樣才叫成功，否則照舊退讓去貼上／剪貼簿——`ok:true`
   不等於有字，這一條在 2026-12-08 已經寫過一次。
3. **原生貼上永遠是最後手段。** 它是最不透明的一步：送出之後無法驗證，而且
   依賴視窗、選單、權限、剪貼簿四樣同時就位。
4. **測試要釘住這件事**：focused 模式下有 textarea 就寫入該格（不再呼叫宿主
   `/stt-hant/inject`）；`disabled` 的框要退回 composer，不可以靜靜丟棄。

## 2026-12-13：開服務之前冇檢查「已經開着」——兩隻 helper 搶同一顆遙控器

**症狀**

- 遙控器麥克風時好時壞：`status.log` 裡 `ready` 同 `reconnecting` 交替，遙控器的
  HID 按鍵跟住失效；重啟 DSH 之後一段時間又正常。
- 只按過一次「啟用」，但程序列表有兩隻 `atvv-capture`（或兩隻都在連同一顆 RC003）。

**根因**

1. `start()` 是 async，`child === null` 的檢查在 `await` 之前：開機自動連線、
   面板自動啟動、`/remote-mic/start`、`/remote-mic/enabled`、`/remote/bind`
   任何兩個同時到，都會一起通過檢查，然後各自 spawn 一隻。
2. pid 檔見到「原宿主仍然活著」時只係**唔殺佢**，之後照樣 spawn 新的——另一個
   DSH 實例的 helper 同新的 helper 同時做 ATVV central，互踢。
3. `stop()` 在沒有 child 的時候無條件刪 pid 檔：會把另一個實例的 claim 刪走，
   下一次 start 就更加不知道有人開着。

**規則**

1. **同一個 manager 的 `start()` 只可以有一次嘗試**：並發呼叫共用同一個
   promise；如果那次嘗試被中途的 `stop()` 中止，後面那個 start 要再試一次，
   不可以靜靜當成「已經開好」。
2. **spawn 之前先問 pid 檔**：已經有一隻活著的 helper、而它的宿主仍然活著 →
   **拒絕啟動**（那是另一個 DSH 實例的）；只有宿主已經死了，或者宿主就是自己
   （重載插件、停止中的殘留），才收掉它再開。
3. **刪 pid 檔要認所有權**：exit 只可以刪 pid 對得上的那條；`stop()` 沒有
   child 時**不要**刪 pid 檔——那可能是另一個實例的 claim，也可能是自己上一輪
   還沒死透的殘留，留著下一個 start 才認得出來。
4. **helper 的事件要認 child**：舊 helper 遲來的 `exit`／`error` 不可以改到新
   helper 的狀態，也不可以刪它的 pid 檔。
5. **測試要釘住**：並發 start 只 spawn 一次；另一個活宿主時拒絕、不殺它、不改
   它的 pid 檔；自己宿主的殘留會先收掉；`stop()` 不會清走別人的 claim。

## 2026-12-13：寫入焦點欄位之後又貼一次——同一句出現兩次

**症狀**

- 講一句，文字入咗輸入框一次，跟住同一句再出現一次；`telemetry` 的
  `delivery` 見到 `destination: "focused"`（原生貼上），但框裡面其實已經有字。
- 或者反過來：DSH 在前景、focus 喺按鈕或者空白位、又冇對話框，貼上貼去
  冇嘢嘅地方，文字靜靜消失。

**根因**

1. `insertIntoPageField()` 把「寫入失敗」同「冇欄位」混成同一個 `false`。寫入
   其實已經入咗去，但控件把 value 改寫（React 受控欄位 reformat、或者在
   contenteditable 的內層節點插入），讀返唔相等就當失敗，於是
   `deliverTranscript()` 退去原生貼上——貼在同一個框，同一句就變兩次。
2. 同一個 element 會被寫兩次：`focusedField()` 同 `lastField` 通常係同一格，
   第一次驗證失敗之後，第二次又寫同一個 element。
3. DSH 在前景但冇可寫焦點時，原生貼上唔會落到任何地方。

**規則**

1. **寫入結果要分三種**：`written`（驗證成功）、`failed`（試過但未能確認）、
   `none`（冇欄位）。`failed` 唔可以再叫小幫手貼——文字可能已經喺框裡面。
2. **同一格只寫一次**：focused 同 `lastField` 係同一個 element 時，唔好再試。
3. **原生貼上只留給「頁面摸唔到嘅 editable」**（其他 app、或者 iframe 裡面的
   欄位）。`failed`、或者 DSH 在前景但 focus 唔係可寫控件，就複製到剪貼簿並
   喺面板寫一行，唔可以靜靜丟字。
4. **測試要釘住**：一個會 normalize value 的 textarea（寫入成功但讀返唔同）
   只可以被寫一次，而且唔可以再 POST `/stt-hant/inject`。

## 2026-12-17：遙控器「開到錄音冇文字」——Swift `%d` 截成 32-bit，檔名變負數

**症狀**

- 按住遙控器語音鍵，狀態由 `voice-start` → `recording` → `ready`，`utterances/`
  亦寫咗新 WAV，但完完全全冇文字；`telemetry.jsonl` 亦冇新紀錄。
- 新檔案名係 `utt--002072035026-066.wav`（`utt-` 之後有兩個連字符）。
- 之前一直正常，係某個時間之後所有遙控器錄音都中招，重啟 DSH 都一樣。

**根因**

1. `native/atvv-capture.swift` 用
   `String(format: "utt-%013d-%03d.wav", stamp, utteranceIndex % 1000)`，而
   `stamp` 係 `Int` 的 64-bit epoch 毫秒。`%d` 只讀 32-bit：低位 32 位的
   最高位一旦係 1，`%013d` 就印成負數。Windows 的 C# 用 `long` +
   `ToString("D13")`，所以冇事。
2. 宿主 `UTTERANCE_ID` 只接受 `/^utt-\d{13}-\d{3}\.wav$/`。`voice-stop` 的
   `if (UTTERANCE_ID.test(id))` 唔成立就成段跳過：唔入 `state.utterances`、
   唔叫 `onUtterance`、冇 error；只有 `lastLog` 一行唔起眼嘅 `voice-stop`。
   介面只靠 helper 的 `voice-start`/`voice-stop` 照樣變成 recording→ready，
   所以睇落「錄到音但冇字」。
3. 同一個 `%d` 問題可以每隔一段時間翻一次（低位 32-bit 的時間值會再過
   2^31）；所以之前「有時得、有時唔得」唔係 VAD，係檔名啱啱好未變負數。

**規則**

1. epoch 毫秒係 64-bit：用 `Int64` 加 `%013lld`。唔可以用 `%d` 讀 `Int`。
2. 宿主驗名要接受舊 helper 寫落的 `utt--<12位>-<3位>.wav`（檔案本身係完整
   錄音）；`isUtteranceId()` 同時接受新舊形狀，`/stt-hant/recognize` 亦用
   同一個判別。唔好因為名唔符合新格式就靜靜丟；唔合格的名字要留
   `voice-stop ignored` 診斷（已加）。
3. 回歸測試：`isUtteranceId()` 接受負時間戳名、Fake helper 出負名時
   `onUtterance` 真係會收到、`/recognize` 接受舊 id，以及 Swift 來源要用
   `%013lld` 而唔係 `%013d`。

## 2026-12-17：22 秒錄音少咗「同步的」——0.3 秒 VAD 分句切走字

**症狀**

- 一次按住遙控器講 22 秒，出嚟變成「效果器。 模式是。 補的他。 的延遲…」，
  中間講嘅「模式是同步的」少咗「同步的」；另一段 16 秒錄音冇咗「誤會」。
- 短句「測試一二三」有時變「他0月以上」或者隻字都冇；長句偶爾最後幾個字
  唔見咗。

**根因**

1. 上游 `sensevoice-local` 對每個 WAV 都跑 Silero VAD，用
   `minSilenceSeconds` 分句後逐段推論。之前 bundle patch 係 0.3 秒：正常
   說話停頓就切，段與段之間冇上文下理，交界位的字會被丟或者認錯。
2. 用同一段 WAV 重跑證明：原本 5.3 秒「畫面應該和」、22 秒「模式是同步的」
   分成 7 段時都少字；`minSilenceSeconds: 5` 之後全段一個 segment，文字
   完整、連貫。呢件事同「`recording` 狀態好快」係兩回事。
3. 按鈕由 `STREAM_START` 到 `STREAM_STOP` 已經界定咗一句；一次按壓一個
   WAV 就係完整錄音，唔應該再靠停頓分句。

**規則**

1. **按鈕等於一句**：一個 `voice-stop` → 一個 WAV → 一次 `transcribe`；
   唔好再因為 0.3 秒停頓分開。
2. `cordis.patch.yml` 的 `minSilenceSeconds: 5`（30 秒 `segmentSeconds`
   上限保留）。要改 VAD 設定，先拿同一批 WAV 對比完整音訊解碼，確認冇少字。
3. 回歸：`test/cordis-patch.test.js` 固定 `minSilenceSeconds >= 2` 同
   `idleTimeoutMs: 0`。錄音檔可以用 `~/.dsh/cache/dsh-stt-hant/utterances/`
   的 WAV 重跑（`ctx.speechToText.transcribe` 或本機 SenseVoice）驗證。

## 2026-12-17：「開始錄音」要等麥克風——重構丟了 warm stream

**症狀**

- 每次按「開始錄音」都要等一段時間先開始收音（權限和裝置獲取）。

**根因**

- `Recording.warmStream` 由第一版就有，但 12 月 1 日「沒有遙控器也能用」的
  重構把 `warmHotkeyStream()` 的啟用位刪掉，`warmStream` 之後一直係 null，
  每次 `preview()` 都重新 call `getUserMedia`。
- 同一個重構之後，`stop()` 每次都會 `track.stop()`，即使有 warm stream 都
  會被殺。

**規則**

1. 取得成功的 stream 要留住（按 deviceId）；`stop()`／`release()` 唔可以停
   加共用中的 track。
2. 面板開啟時（已獲權限）或已有錄音鍵時先 warm；換 device 要放掉舊串流。
3. 回歸：panel 開一次只 call 一次 `getUserMedia`；第一次、第二次按「開始錄音」
   都唔再 call；`stop` 之後 stream 仲活著。

> 2026-12-19：以上「長期留住 stream」規則已撤回。模型預熱唔需要 MediaStream；
> 長期開住麥克風會令系統指示長亮，亦擋住其他程式使用麥克風。見下一節。

## 2026-12-19：模型要長期開，唔等於要長期佔住麥克風

**症狀**

- 更新到 0.27.0 之後，macOS 的麥克風使用中指示長期亮着；即使冇錄音都好似
  一直佔住麥克風。
- 用家之前的要求只係「模型長期開，唔好每次錄音等佢熱」，唔係開住支咪。

**根因**

- 12-18 為咗省掉 `getUserMedia` 的來回時間，加返 `Recording.warmStream`：
  面板一開／有錄音鍵就開串流留住，`preview()` 重用佢。呢個同模型預熱完全
  無關——模型由 host 的 `keepModelWarm` 同 `sensevoice-local` 的
  `idleTimeoutMs: 0` 保持 ready，唔需要任何 MediaStream。
- 留住的 track 令 macOS 的麥克風使用中指示長期亮着，亦佔住支咪。

**規則**

1. 模型預熱（host：`idleTimeoutMs: 0`、`keepModelWarm`）同麥克風串流要分開；
   唔好為咗「熱」而長期持有 `MediaStream`。
2. 每次錄音才 `getUserMedia`；停止／取消／出錯的 `release()` 要即時
   `track.stop()`。閒置時唔可以有未停的 track。
3. 回歸：開 panel 唔 call `getUserMedia`；第一次錄音 call 一次；stop 後
   track 已 stop；第二次錄音要再取得新 stream。`idleTimeoutMs: 0` 仍然要
   有測試固定。

## 2026-12-18：「太短或太大聲」其實係 VAD 0 segment；成功之後仲有三角

**症狀**

- 使用者：「經常錄完音之後都有三角形，但文字係出的。」
- 24 小時 26 次 remote transcript，3 次 text 係空（11.5%）；長期
  101 / 2050（4.9%）。三段分別 0.48 秒、2.625 秒、0.705 秒。

**根因**

1. 「太短或太大聲」係 client 收到空 transcript 時寫死嘅文案，唔係量度過
   長度。任何空結果都係出呢句。
2. 用同一批 WAV 重跑 Silero VAD（vadThreshold 0.4 / minSpeechSeconds 0.15 /
   minSilenceSeconds 5 / onset 0.5）：三段都 0 segments；唔經 VAD 整段餵
   SenseVoice（yue）就解到「嗯。」「的。」「觸發。」。即係有聲，但 VAD 嘅
   minSpeechDuration 門檻將成段 drop 咗 → 冇 segment → text 係空。
3. 成功之後仲會見三角：上一次空結果嘅 `setRemoteMicNotice(error)` 會留
   3.5 秒；期內下一個 successful transcript 冇清走 `noticeTone`，`view` 仍然
   揀 error 分支。3.5 秒 timeout 一過先變返 idle。

**修法**

- 2026-12-18 把 `vadThreshold` 0.4 → 0.3、`minSpeechSeconds` 0.15 → 0.05。
  用當時 20 個本機 WAV 對比（現行設定 17/20 有字，同 telemetry 嘅 3 個空
  結果吻合）：新設定 19/20 有字，救返其中 2/3 個空結果；亦有幾段成功錄音
  開頭少咗嘅字返嚟。0.48 秒嗰段係一聲「嗯」，降到 0.1／0.05 都冇 segment。
- `clearRemoteMicErrorNotice()`：新 take 開始（`publishRemoteMicStatus` 見到
  `phase: recording`／`micSession.start()`）或者 `handleHostTranscript` 收到
  transcript 時清走舊 error notice。
- 空結果文案改為「VAD 未偵測到語音」。
- 回歸：`test/client.test.js` 模擬 empty → success，要求 `insertText` 一次、
  chip `data-state` 變返 idle；`cordis-patch.test.js` 固定
  `vadThreshold <= 0.3`／`minSpeechSeconds <= 0.05`。

## 2026-12-18（下午）：尾音被 VAD 截走——「做什麼」變「做什」、「了」變「鳥」

**症狀**

- 調低 VAD 門檻之後使用者仍然話「經常最尾幾個字沒有很能收得清楚」。
- 17:29 一次 21.95 秒錄音（兩個 VAD segment）最後係「你在做什。」；下一段
  0.60 秒短錄音寫住「了。」，但用 VAD 重跑竟然係「鳥。」。
- 同批 20 個 WAV 重跑，2 段嘅尾字同唔經 VAD 解碼唔同。

**根因**

- 遙控器一放手就 STREAM_STOP；WAV 結尾通常冇任何尾靜音（20 段中幾段
  tail energy = 0）。Silero VAD 以最後一格 speech 收尾，而
  `inference.ts` 只補 onset padding（`vadOnsetPaddingSeconds`），冇
  tail padding → decoder 聽唔到最後音節嘅尾音。
- 同 threshold 無關。喺同一段音訊尾加 0.05 秒零 sample 就修復：
  「做什麼」返嚟、「鳥」變返「了」；20 段中 16 段文字完全不變，其餘 4 段
  只係標點／讀音差異。

**修法**

- `lib/wav-tail.js` 的 `padWaveTail(audio, 0.05)`：只喺傳去 recognizer 嗰份
  副本尾加 50 ms 靜音，原 WAV／playback 不變。`index.js` 的 onUtterance 同
  recognize 兩條 remote-mic transcribe path 用咗。`lib/provider.js` 嘅
  provider 轉發仍然原封不動。
- 測試：`test/wav-tail.test.js` 檢查兩個 WAV length field 同 zero tail；
  非 canonical WAV（data 唔係最尾）就原樣返回。

## 2026-12-18（晚）：STREAM_STOP 快過最後幾個 audio notification

**使用者指出**

- 「按鈕可能比聲音快」：BLE 傳送有延遲，STREAM_STOP 同 audio notification
  唔一定同一刻到。

**查證**

- 兩個 helper 都係 `STREAM_STOP` 一到就 `endUtterance()` 並設
  `streaming = false`；之後再嚟嘅 audio 會被丟（Swift
  `else if characteristic.uuid == atvvAudio, streaming`；C#
  `OnAudioValue` 裡面 `if (!streaming) return;`）。呢個 race 確實存在。
- 但 17:29 兩段（21.95 秒「做什」、0.60 秒「了」變「鳥」）嘅原 WAV 唔經
  VAD 係解到「做什麼」「了」；所以嗰兩次係 VAD 尾切（見上一條），唔係
  packet 遲到。兩件事唔同，但都要修。

**修法**

- macOS／Windows helper 收到 `STREAM_STOP` 後唔即刻收尾：改為
  `scheduleUtteranceEnd()`／`ScheduleEndUtterance()`，等 250 ms drain；
  期間 `streaming` 保持 true，audio 照收。
- drain 期間再收到 `STREAM_START`：先 `endUtterance()` 收前一句再開始新
  一句；timer 用 generation 計數，防止舊 timer 收錯。
- Swift `swiftc -typecheck` 過；C# helper 要下次 Windows 啟動時才用
  csc 編譯，呢部 macOS 未驗證。

## 2026-12-21：離開對話畫面就冇語音輸入——runtime 生命週期掛在會 unmount 的 React 畫面

**症狀**

- 使用者原話：「現在需要有對話畫面下才能夠語音輸入……因為之前做了一些修復
  工作，所以讓他不在這個界面下就無法語音輸入了」。
- 只開設定頁、插件頁（例如酒館／語音輸入面板）或者未開任何對話時，遙控器語音
  鍵同全域快捷鍵都冇反應；一返去有對話的畫面又正常。
- `sse.log` 對得返：21:29:57 `sse-close`，21:31:07 才 `sse-connect`；中間
  21:30:46、21:30:48、21:30:50 宿主照樣收咗三段遙控器錄音並完成辨識，但
  client 一條 delivery 都冇。返到對話畫面一 connect，第一幀把最後一段舊
  transcript 當新事件交付，仲落咗去 clipboard。

**根因**

- `retainRemoteMicRuntime()`／`retainGlobalKeys()` 係 reference-counted：邊個
  component mount 就 +1，unmount 就 -1，refs 0 就 close SSE／清 timer／
  `keys/stop`。
- 之前為咗「喺對話入面都要用」，把 retain 放咗入 `RemoteVoiceControl`
  （`conversation.input.left`）同 `Panel`（`main` 的語音輸入面板）。但
  `conversation.input.left` 係 session-scoped slot：只有開住對話先存在；一換去
  設定／其他插件頁，或者冇 session，component 就 unmount → refs 變 0 →
  兩條 stream 關晒。Global key 冇 stream 就唔會 dispatch；remote mic 冇 SSE
  就只係宿主獨自辨識完，client 永遠唔知。
- 原本 `retainGlobalKeys` 的註解已經寫明「the keys must work while the user is
  in a conversation, not only while the console panel happens to be open」——
  個修法只係多咗一個會消失的畫面，唔係由插件生命周期持有。

**規則**

1. **事件流屬於插件，唔屬於要顯示它嗰個畫面。** 由 `apply` 的 `ctx.effect`
   一次過 retain（`dispose.push(retainRemoteMicRuntime())`、
   `dispose.push(retainGlobalKeys())`），直到整個 plugin dispose 才放；
   component 只訂閱，唔可以再 +/- refs。
2. **測試要「乜 component 都唔 render」**：apply 完就直接由
   `/stt-hant/keys/events` 收 key event、由 `/stt-hant/remote-mic/events` 收
   transcript，兩樣都要做到；再 mount/unmount `Panel` 同
   `RemoteVoiceControl`，stream 都唔可以關。仲要有一條：冇對話框、焦點喺普通
   textarea 時，remote transcript 要寫入嗰格（唔係 clipboard）。
3. **唔好靠「重連之後補送」補救。** SSE reconnect 只會俾最新 snapshot；`seen`
   同 `transcript` 嘅 seeding 係用來避免舊事件重播，漏咗在中間嘅 utterance
   唔會自動補。唯一正解係唔好斷線。

## 2026-12-22：紅色「語音輸入」提示一直唔散——被取消嘅 start 遲到寫返 error

**症狀**

- 對話框左下嘅語音輸入控制變成紅色三角，tooltip 寫「出錯：錄音已取消」。
  已經轉用遙控器、甚至成功入完字，個三角仍然一直留喺度，唔會自己清。

**根因**

- `micSession.start()` 喺 `await catalog()`／`getUserMedia()` 期間仍然係
  `requesting`。呢段時間遙控器開始收音，`publishRemoteMicStatus()` 會叫
  `micSession.cancel()`：`token += 1`、`setPhase('idle')`。
- 跟住待處理嘅 `Recording.start()` 見到 lifetime 已 abort，拋出
  `RecordingError('cancelled')`；`micSession.start()` 嘅 catch 冇檢查 token
  就寫 `setPhase('error', '錄音已取消')`，蓋過已取消嘅 idle。
- 加上 start 嘅錯誤路徑冇 timer（只有 stop 嘅 catch 有 4 秒 timer），個 error
  就一直留到下一次成功錄音。

**修法**

- `micSession.fail(message, token, holdMs)`：所有 mic error 都用佢，設 error
  之後一定 schedule 自動清走（4 秒；「遙控器正在收音」嘅衝突 2.5 秒）。
- `start()` 入口先 `++token`、清舊 timer；catch 先 `if (token !== this.token) return`，
  咁取消／新一次 start 之後，舊 promise 就唔可以再改 state。
- 回歸測試：pending getUserMedia 期間遙控器開始收音，再返 ready，chip 要係
  idle 而唔係 error；catalog 失敗嘅 chip 要按 timer 清返 idle。
