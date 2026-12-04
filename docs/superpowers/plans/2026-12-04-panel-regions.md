# 面板區域重整（功能／設備／設定）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把側欄主面板由「十八個平行控制項」收成三個區域、八個用戶概念；同一件事只出現在一個地方，唔再靠用戶自己拼「呢兩個其實係同一樣嘢」。

**Architecture:** 純客戶端重構（`client.js` 的 `Panel` render、`CSS`、`zh`／`en` 字典）＋兩個狀態融合（輸出三選一、繁體單一開關）。宿主端（`index.js`、`lib/`）的路由與 provider 契約完全不改，只 bump 版本號。工作樹現時有一份未 commit 的「使用／設定／進階」草稿，**本計劃取代它**；實作時直接改寫，不需要向後兼容草稿的 class 名。

**Tech Stack:** 純 JS module factory（無建置）、React 18 以 `h()` 建元素、`--dsw-alias-*` theme tokens、`node --test`。

---

## 0. 診斷：邊啲係「差不多的東西」

上一版按代碼結構分卡，結果同一件事散在幾個地方：

| 現在分成 | 其實係同一件事 | 位置 |
|---|---|---|
| 「開始／停止」列、「停止（錄音中）」列、ATVV 卡自己的「錄音鍵」列 | 按鍵觸發錄音；差別只在收音來源同按住行為 | `recordingKeyRow()` 三處呼叫 |
| 輸出 select ＋「複製」checkbox ＋「全域開著但輸出係草稿」警告 | 一個「文字去邊」三選一 | `outputMode` + `recordingKeys.copyMode` |
| 試錄卡 ＋ 測試注入（放進階→診斷） | 試一次整條鏈 | `micSession` + `startInjectTest()` |
| 「遙控器綁定」卡 ＋「遙控器麥克風（ATVV）」卡 | 綁定只係為咗啟用 ATVV | `bindingSection`、`remoteMicSection` |
| 模型清單兩列（本機／繁體）＋「啟用繁體轉換」＋「切換到繁體」按鈕 | 模型只有一個；繁體係轉換步驟 | `providersSection`、`conversionSection`、`hant.callout` |
| 「模型：可使用」pill ×2 | 同一個 model | provider 列、ATVV 卡 |
| 麥克風 select、錄音鍵卡「收音設備」、composer tooltip、摘要 | 同一個裝置 | 四處 |
| 「最近收到的按鍵」卡 ＋ 綁鍵「請按鍵…」 | 這個視窗收到咩鍵 | `diagnosticsSection`、learning 提示 |
| 「全域按鍵」獨立 block、「按住說話」獨立 block | 錄音鍵的監聽範圍／行為模式 | `globalKeysRuntime`、`recordingKeys.hold` |

**結論：** 分區要按「用戶問嘅問題」定，唔係按 state object。

---

## 1. 融合後概念（8 個）

| 概念 | 吸收 | 用戶問題 |
|---|---|---|
| **錄音流程** | 錄音按鈕、波形、時長上限、取消、繁體／簡體結果、播放、時間 | 而家點錄？錄成點？ |
| **輸入裝置** | 系統麥克風（選擇／權限／重新整理／BlackHole）、遙控器（鍵盤身份）、遙控器麥克風 ATVV（綁定／啟用） | 用邊支麥克風？ |
| **錄音鍵**（每個麥克風一套） | 開始／停止、停止（收埋）、按住說話、全域範圍、最近收到的按鍵 | 用邊顆鍵講話？ |
| **輸出** | 草稿／前景視窗／剪貼簿、舊「複製」旗標、全域+草稿警告 | 文字去邊？ |
| **辨識** | provider 清單、語言、下載／取消／進度 | 用邊個模型？ |
| **繁體** | 轉換開關、地區、詞表、`sensevoice-hant`、「切換到繁體」 | 要唔要繁體？ |
| **診斷** | 測試注入、時間數字、最近按鍵 | 壞咗邊度？ |
| **關於** | client／host 版本 | 裝咗邊個版本？ |

`sensevoice-hant` 仍然註冊（DSH 內建麥克風要靠它），但**唔再係模型清單的一列**：它等於「本機 SenseVoice ＋ 繁體轉換」，由「繁體輸出」開關一併控制。

---

## 2. 三區資訊架構

### 功能（`use`）

```
摘要：麥克風〈Realtek〉 → 錄音鍵〈F9 / ⌃Ctrl〉 → 輸出〈草稿〉   地區〈香港〉   ← 跨區，可撳跳轉

試錄
  收音：Realtek（系統麥克風）                          [更換] → 設備
  ◉ 開始錄音   0.0s / 120s
  ～～～ 波形 ～～～   [▶ 播放]
  ┌ 繁體結果 ─────────┐  ┌ 簡體原文 ─────────┐
  │ …                  │  │ …                  │
  │           [複製]    │  │           [複製]    │
  └────────────────────┘  └────────────────────┘
  ▸ 診斷
      音訊 1.2s · 推論 0.4s · 收音→出字 812 ms
      [測試注入（3 秒倒數）]

輸出
  文字去邊： (插入 DSH 草稿) (貼到前景視窗) (複製到剪貼簿)
  一句說明（跟選擇而變）
```

未綁任何錄音鍵時，試錄卡頂部一行引導 ＋ [去設備]；綁好就自動收起。

### 設備（`devices`）

```
系統麥克風
  麥克風 [Realtek ▾] [重新整理] [允許麥克風]
  ⓘ 偵測到 BlackHole…（有才顯示）
  錄音方式： (切換) (按住說話)
  監聽範圍： (只在 DSH 視窗) (整個系統)        ← 取代獨立「全域按鍵」卡
  錄音鍵： [F9 ×] [⌃Control ×]  [再綁一顆] [清除]
    ▸ 關於這幾顆鍵（含「獨立停止鍵」舊設定）
    ▸ 最近收到的按鍵

遙控器麥克風（ATVV，選配）
  先在系統藍牙配對 → [掃描已配對的遙控器] → [綁定] / [解除綁定]
  ⏻ 已連線／收音中／重連中／錯誤    小米藍牙語音遙控器 · RC003
  [啟用] / [停止]
  錄音鍵（遙控器語音鍵）： [⌃Control ×] [綁定]
    ▸ 關於遙控器麥克風
    ▸ 接管遙控器按鍵（macOS，實驗）
```

### 設定（`settings`）

```
辨識
  模型： ○ SenseVoice 本機（本機 · 6 種語言 · 可使用）   ← 冇第二個「繁體」列
         [下載模型／取消／重試]（未準備時）
  語言： [自動辨識 ▾]

繁體輸出
  [開關] 繁體輸出        DSH 內建麥克風：繁體／一般      ← 一個開關同時管兩邊
  地區： (香港) (台灣) (台灣字形) (僅字形)              ← 每個選項下面有用詞例子
  ▸ 詞表（選用）

關於
  client v0.19.0 · host v0.19.0
```

---

## 3. 決策（2026-12-04 已確認）

| # | 決定 | 已確認 |
|---|---|---|
| D1 | 錄音鍵住邊 | **設備**：每個麥克風卡自己帶一套鍵（符合 README 已講嘅「每個麥克風有自己的錄音按鍵」） |
| D2 | 輸出放邊 | **功能**（說話流程的一部分）；設定區唔重複，摘要條照顯示 |
| D3 | 繁體 | **一個開關**：寫 `convert-settings.enabled`，並把 DSH 預設 provider 在 `sensevoice-local` ↔ `sensevoice-hant` 之間切換；用戶刻意揀咗其他 provider 就唔郁 |
| D4 | 「停止（錄音中）」獨立鍵 | 功能保留，收喺錄音鍵卡「關於這幾顆鍵」折疊區，唔再佔一列 |
| D5 | 獨立「診斷」卡 | 取消：測試注入＋時間跟結果（功能）、最近按鍵跟鍵（設備）、版本去設定 |
| D6 | `sensevoice-hant` 列 | 唔再顯示；provider 仍註冊，DSH 設定頁照舊可揀；狀態改用「DSH 內建麥克風：繁體／一般」一行顯示 |

---

## 4. 檔案影響

| 檔案 | 改動 |
|---|---|
| `client.js` | `zh`／`en` 字典、`outputMode`、`recordingKeys.copyMode`（刪）、`Panel` render 全改、`CSS` |
| `test/client.test.js` | 改 5 個舊斷言、加 4 個新測試 |
| `index.js` | 只改 `HOST_VERSION` |
| `README.md`、`docs/DETAIL.md` | 三區說明、融合後行為 |

---

## 5. 測試與提交慣例

- 跑測試：`node --test --test-isolation=none test/client.test.js`
  （沙盒唔准 `spawn`，預設隔離模式會 EPERM；本機完整跑 `node --test`。）
- 語法檢查：`node --check client.js`、`node --check index.js`。
- Commit 訊息一律寫入檔案再 `git commit -F`（`docs/PITFALLS.md`：含鍵盤 API 名稱的 inline 訊息會被端點防護掃描攔下）。
  每個 Task 的提交步驟都用：

```bash
"訊息" | Set-Content -Encoding utf8 .tmp-probe\commit.txt
git add <files>
git commit -F .tmp-probe\commit.txt
```

---

## 6. 實作任務

### Task 1: 輸出三選一（state）

**Files:**
- Modify: `client.js`（`outputMode` 約 `:488`、插入路徑約 `:423`、`recordingKeys.copyMode` 約 `:147/:195/:424`）
- Test: `test/client.test.js`（檔尾新增）

- [ ] **Step 1: 寫失敗測試**

```js
test('output is one three-way choice: draft, focused window or clipboard', () => {
  const storage = { 'dsh-stt-hant.output.mode': 'clipboard' }
  const speech = createSpeech()
  const elements = []
  const { plugin } = loadSandbox({ storage, speech, reactRecords: elements, reactEffects: true })
  const { ctx, state } = createContext(speech)
  ctx.inject = (deps, callback) => {
    if (deps.includes('remote.speech')) return callback({ remote: { speech }, effect: ctx.effect })
    if (deps.includes('layout')) return callback({ layout: { selectPanel() {} }, effect: ctx.effect })
    return callback({ effect: ctx.effect })
  }
  plugin.apply(ctx)
  state.slots.find((row) => row.entry?.name === 'main').component({ t: (key) => key })
  const zh = state.dictionaries['stt-hant'].zh

  const select = elements.find((element) => element.type === 'select'
    && element.props['aria-label'] === zh['output.mode'])
  assert.ok(select, 'the output destination is a select')
  assert.equal(select.props.value, 'clipboard', 'the stored choice wins')
  for (const key of ['output.draft', 'output.focused', 'output.clipboard']) {
    assert.ok(
      elements.some((element) => element.type === 'option' && element.children.includes(zh[key])),
      `the destination ${zh[key]} is offered`,
    )
  }
  // There is no second "copy instead of inserting" control any more.
  assert.ok(
    !elements.some((element) => element.type === 'input'
      && element.props.type === 'checkbox'
      && element.props['aria-label'] === zh['recordingKeys.copy']),
    'copy is a destination, not a checkbox',
  )
})

test('the old copy-instead-of-inserting flag becomes the clipboard destination', () => {
  const storage = { 'dsh-stt-hant.record.copy': '1' }
  const speech = createSpeech()
  const elements = []
  const { plugin } = loadSandbox({ storage, speech, reactRecords: elements, reactEffects: true })
  const { ctx, state } = createContext(speech)
  ctx.inject = (deps, callback) => {
    if (deps.includes('remote.speech')) return callback({ remote: { speech }, effect: ctx.effect })
    if (deps.includes('layout')) return callback({ layout: { selectPanel() {} }, effect: ctx.effect })
    return callback({ effect: ctx.effect })
  }
  plugin.apply(ctx)
  state.slots.find((row) => row.entry?.name === 'main').component({ t: (key) => key })
  const zh = state.dictionaries['stt-hant'].zh
  const select = elements.find((element) => element.type === 'select'
    && element.props['aria-label'] === zh['output.mode'])
  assert.equal(select.props.value, 'clipboard')
})
```

- [ ] **Step 2: 跑測試確認失敗**

Run: `node --test --test-isolation=none test/client.test.js`
Expected: FAIL（`the output destination is a select` —— 現時 `aria-label` 係 `recordingKeys.output`，`output.mode` 未存在）

- [ ] **Step 3: 改 `outputMode`**

```js
    /**
     * Where a finished transcript goes. `draft` inserts into the DSH composer,
     * `focused` asks the host to type it into whatever window has the focus,
     * `clipboard` copies it. This used to be a two-way choice plus a separate
     * "copy instead of inserting" flag, which asked one question twice.
     */
    const OUTPUT_MODES = ['draft', 'focused', 'clipboard']

    /** The stored choice; the old copy flag folds into `clipboard` once. */
    function readOutputMode() {
      const saved = store.read(STORAGE.outputMode, '')
      if (OUTPUT_MODES.includes(saved)) return saved
      const legacyCopy = store.read(STORAGE.recordCopy, store.read(LEGACY_HOTKEY_COPY, '') === '1' ? '1' : '') === '1'
      return legacyCopy ? 'clipboard' : 'draft'
    }

    const outputMode = {
      mode: readOutputMode(),
      listeners: new Set(),
      snapshot() { return { mode: this.mode } },
      notify() { for (const listener of [...this.listeners]) { try { listener() } catch { /* ignore */ } } },
      subscribe(listener) { this.listeners.add(listener); return () => { this.listeners.delete(listener) } },
      set(mode) {
        this.mode = OUTPUT_MODES.includes(mode) ? mode : 'draft'
        // Store the explicit choice: '' means "never chosen", which is what lets
        // the focused-window default follow the global-key setting.
        store.write(STORAGE.outputMode, this.mode)
        this.notify()
      },
    }
```

- [ ] **Step 4: 改插入路徑**

```js
          if (outputMode.mode === 'focused') await injectIntoFocusedApp(converted)
          else if (outputMode.mode === 'clipboard') await navigator.clipboard.writeText(converted)
          else insertQuickText(converted)
```

- [ ] **Step 5: 刪 `recordingKeys.copyMode`**

刪三處：初始化 `copyMode: store.read(STORAGE.recordCopy, …)`、`snapshot()` 內的 `copyMode: this.copyMode,`、`setCopyMode(value) { … }` 方法。`STORAGE.recordCopy` 常數保留（`readOutputMode()` 用）。

- [ ] **Step 6: 確認語法**

Run: `node --check client.js`
Expected: exit 0

- [ ] **Step 7: Commit**

```bash
"feat: 輸出改成草稿／前景視窗／剪貼簿三選一，舊複製旗標自動搬入" | Set-Content -Encoding utf8 .tmp-probe\commit.txt
git add client.js test/client.test.js
git commit -F .tmp-probe\commit.txt
```

（測試此刻仍紅，因為 `output.mode` 的 UI 喺 Task 5；呢個 commit 只做 state。唔想中途紅就先跳去 Task 5 一次過提交，見 §7。）

---

### Task 2: 繁體單一開關

**Files:**
- Modify: `client.js`（`Panel` 內加 `setTraditional`；`hant.callout` 的呼叫點失效後由 Task 5 移除）
- Test: `test/client.test.js`

- [ ] **Step 1: 寫失敗測試**

```js
test('one switch drives Traditional output and the built-in microphone together', async () => {
  const speech = createSpeech()
  const configureCalls = []
  speech.configure = async (patch) => { configureCalls.push(patch); return { ok: true } }
  const requests = []
  const fetchImpl = async (path, init = {}) => {
    requests.push({
      url: String(path),
      body: init.body === undefined ? null : JSON.parse(String(init.body)),
    })
    return { ok: true, status: 200, json: async () => ({ settings: { enabled: true, variant: 's2hk', glossary: {} } }) }
  }
  const elements = []
  const { plugin } = loadSandbox({ storage: {}, speech, reactRecords: elements, reactEffects: true, fetchImpl })
  const { ctx, state } = createContext(speech)
  ctx.inject = (deps, callback) => {
    if (deps.includes('remote.speech')) return callback({ remote: { speech }, effect: ctx.effect })
    if (deps.includes('layout')) return callback({ layout: { selectPanel() {} }, effect: ctx.effect })
    return callback({ effect: ctx.effect })
  }
  plugin.apply(ctx)
  state.slots.find((row) => row.entry?.name === 'main').component({ t: (key) => key })
  await new Promise((resolve) => setImmediate(resolve))
  const zh = state.dictionaries['stt-hant'].zh

  const toggle = elements.find((element) => element.type === 'input'
    && element.props.type === 'checkbox'
    && element.props['aria-label'] === zh['traditional.toggle'])
  assert.ok(toggle, 'one switch controls Traditional output')
  toggle.props.onChange({ target: { checked: true } })
  await new Promise((resolve) => setImmediate(resolve))

  assert.ok(
    requests.some((row) => row.url.includes('/stt-hant/convert-settings') && row.body?.enabled === true),
    'the switch turns the conversion on',
  )
  assert.deepEqual(configureCalls, [{ providerId: 'sensevoice-hant' }],
    'and moves the built-in microphone to the Traditional provider')
})

test('the Traditional switch leaves a deliberately chosen provider alone', async () => {
  const speech = createSpeech()
  const configureCalls = []
  speech.configure = async (patch) => { configureCalls.push(patch); return { ok: true } }
  const originalCatalog = speech.catalog
  speech.catalog = async () => {
    const payload = await originalCatalog()
    payload.value.selection = { providerId: 'some-cloud-provider', language: 'auto' }
    return payload
  }
  const elements = []
  const { plugin } = loadSandbox({
    storage: {}, speech, reactRecords: elements, reactEffects: true,
    fetchImpl: async (path) => ({
      ok: true, status: 200,
      json: async () => (String(path).includes('/convert-settings')
        ? { settings: { enabled: false, variant: 's2hk', glossary: {} } }
        : {}),
    }),
  })
  const { ctx, state } = createContext(speech)
  ctx.inject = (deps, callback) => {
    if (deps.includes('remote.speech')) return callback({ remote: { speech }, effect: ctx.effect })
    if (deps.includes('layout')) return callback({ layout: { selectPanel() {} }, effect: ctx.effect })
    return callback({ effect: ctx.effect })
  }
  plugin.apply(ctx)
  state.slots.find((row) => row.entry?.name === 'main').component({ t: (key) => key })
  const zh = state.dictionaries['stt-hant'].zh
  const toggle = elements.find((element) => element.type === 'input'
    && element.props.type === 'checkbox'
    && element.props['aria-label'] === zh['traditional.toggle'])
  toggle.props.onChange({ target: { checked: true } })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(configureCalls, [], 'a cloud provider is not replaced')
})
```

- [ ] **Step 2: 跑測試確認失敗**

Run: `node --test --test-isolation=none test/client.test.js`
Expected: FAIL（搵唔到 `traditional.toggle`）

- [ ] **Step 3: 加 `setTraditional`**

放喺 `saveGlossary`（約 `:3075`）之後——**一定要喺 `applyConvert` 之後**，因為 dep array 喺 render 時就會讀 `applyConvert`，放前面會撞 TDZ：

```js
      /** The shipped local recognizers: the only ones this switch may repoint. */
      const LOCAL_RECOGNIZERS = ['sensevoice-local', 'sensevoice-hant']

      /**
       * The one switch for "I want Traditional Chinese". It turns the conversion
       * on and repoints DSH's built-in microphone to the matching recognizer, but
       * only while that microphone sits on a local recognizer: a provider the
       * user picked on purpose (a cloud one, say) is left exactly as it was.
       */
      const setTraditional = useCallback(async (enabled) => {
        await applyConvert({ enabled })
        if (!speech) return
        let currentId = ''
        try { currentId = (await unwrap(speech.catalog()))?.selection?.providerId ?? '' } catch { return }
        if (!LOCAL_RECOGNIZERS.includes(currentId)) return
        const providerId = enabled ? 'sensevoice-hant' : 'sensevoice-local'
        if (providerId === currentId) return
        try {
          await unwrap(speech.configure({ providerId }))
          await refresh()
        } catch (error) {
          notice(errorText(error), 'error')
        }
      }, [applyConvert, notice, refresh, speech])
```

- [ ] **Step 4: 暫時跑語法**

Run: `node --check client.js`
Expected: exit 0

- [ ] **Step 5: Commit**

```bash
"feat: 繁體改成單一開關，同時管轉換同 DSH 內建麥克風" | Set-Content -Encoding utf8 .tmp-probe\commit.txt
git add client.js test/client.test.js
git commit -F .tmp-probe\commit.txt
```

---

### Task 3: 模型清單隱藏 `sensevoice-hant`

**Files:**
- Modify: `client.js`（`const providerRows = providers.map(…)` 約 `:3345`）
- Test: `test/client.test.js`

- [ ] **Step 1: 寫失敗測試**

```js
test('the Traditional provider is not offered as a second model', () => {
  const speech = createSpeech()
  const originalCatalog = speech.catalog
  speech.catalog = async () => {
    const payload = await originalCatalog()
    payload.value.providers.push({
      id: 'sensevoice-hant', name: 'SenseVoice（繁體）', location: 'host-local',
      languages: ['auto', 'zh'], preparation: { phase: 'ready' },
    })
    return payload
  }
  const elements = []
  const { plugin } = loadSandbox({ storage: {}, speech, reactRecords: elements, reactEffects: true })
  const { ctx, state } = createContext(speech)
  ctx.inject = (deps, callback) => {
    if (deps.includes('remote.speech')) return callback({ remote: { speech }, effect: ctx.effect })
    if (deps.includes('layout')) return callback({ layout: { selectPanel() {} }, effect: ctx.effect })
    return callback({ effect: ctx.effect })
  }
  plugin.apply(ctx)
  state.slots.find((row) => row.entry?.name === 'main').component({ t: (key) => key })
  const zh = state.dictionaries['stt-hant'].zh

  const offered = elements.filter((element) => element.type === 'input'
    && element.props.type === 'radio'
    && String(element.props['aria-label']).includes('SenseVoice（繁體）'))
  assert.equal(offered.length, 0, 'no second row for the same model')
  assert.equal(
    elements.filter((element) => String(element.children.join('')).includes(zh['hant.callout'])).length, 0,
    'the "switch to Traditional" callout is gone; the switch replaced it',
  )
})
```

- [ ] **Step 2: 跑測試確認失敗**

Run: `node --test --test-isolation=none test/client.test.js`
Expected: FAIL（hing 列仍然渲染）

- [ ] **Step 3: 過濾 provider 列**

```js
      // `sensevoice-hant` is this plugin's own provider: recognition is the same
      // local model, only the Traditional step differs, and that is the
      // "Traditional output" switch's job. Listing it beside the models would
      // offer the same choice twice.
      const recognizerRows = providers.filter((provider) => provider.id !== 'sensevoice-hant')
      const providerRows = recognizerRows.map((provider) => { … })
```

（`providers` 陣列本身保留：`selected`、`selectedReady`、`hantProvider` 等仍然要靠它。）

- [ ] **Step 4: 跑測試（清單那組）**

Run: `node --test --test-isolation=none test/client.test.js`
Expected: 新測試 PASS；其他引用 `hant.callout` 的 render 位置仍在，Task 5 移除。

- [ ] **Step 5: Commit**

```bash
"refactor: 模型清單唔再列 SenseVoice（繁體），佢改由繁體開關控制" | Set-Content -Encoding utf8 .tmp-probe\commit.txt
git add client.js test/client.test.js
git commit -F .tmp-probe\commit.txt
```

---

### Task 4: locale 字典（三區＋融合字串）

**Files:**
- Modify: `client.js`（`zh` 約 `:1148`、`en` 約 `:1417`）

- [ ] **Step 1: 刪除以下 key（`zh` 與 `en` 各一份）**

```
section.providers  section.providersHint  convert.hint  convert.enable  convert.disabled
hant.callout  hant.switch  advanced.about
output.hint  output.copyLabel
recordingKeys.hint  recordingKeys.device  recordingKeys.deviceHint  recordingKeys.holdEnable
recordingKeys.copy
recordingKeys.output  recordingKeys.outputDraft  recordingKeys.outputFocused
recordingKeys.outputDraftHint  recordingKeys.outputFocusedHint
recordingKeys.injectTest  recordingKeys.injectCountdown  recordingKeys.injected
recordingKeys.injectFailed  recordingKeys.injectEmpty  recordingKeys.injectHint
globalKeys.toggle  globalKeys.off  globalKeys.on  globalKeys.starting  tab.advanced
```

（`output.globalDraftHint`、`recordingKeys.oneSet` 保留：兩段文字講嘅行為仍然成立。）

- [ ] **Step 2: 新增以下 key（zh 值）**

```js
      'panel.subtitle': '功能、設備、設定——三區各管一件事。',
      'tab.use': '功能',
      'tab.devices': '設備',
      'tab.settings': '設定',
      'device.system': '系統麥克風',
      'device.system.hint': '鍵盤同遙控器的按鍵都用這支麥克風收音。',
      'keys.mode': '錄音方式',
      'keys.mode.toggle': '切換（按一下開始、再按一下停止）',
      'keys.scope': '監聽範圍',
      'keys.scope.page': '只在 DSH 視窗',
      'keys.scope.global': '整個系統',
      'keys.scope.unavailable': '這個平台暫未支援全域按鍵',
      'recognizer.title': '辨識模型',
      'recognizer.hint': '選一個作為預設；選取會寫入 DSH 的語音設定。',
      'traditional.title': '繁體輸出',
      'traditional.hint': '辨識先出簡體，再在這裡轉成繁體；改了即時生效，面板、遙控器麥克風同 DSH 內建麥克風都會跟。',
      'traditional.toggle': '繁體輸出',
      'traditional.on': '繁體',
      'traditional.off': '一般',
      'traditional.builtin': 'DSH 內建麥克風：{state}',
      'traditional.builtin.hant': '繁體（SenseVoice（繁體））',
      'traditional.builtin.local': '一般（SenseVoice 本機）',
      'output.mode': '文字去邊',
      'output.draft': '插入 DSH 草稿',
      'output.focused': '貼到前景視窗',
      'output.clipboard': '複製到剪貼簿',
      'output.hint.draft': '預設：辨識結果插入對話框的草稿。',
      'output.hint.focused': '貼到你當時正在用的視窗（記事本、瀏覽器、終端機都行）；視窗要有焦點。',
      'output.hint.clipboard': '只複製，不插入也不貼上。',
      'use.source': '收音：{device}（{source}）',
      'use.source.system': '系統麥克風',
      'use.source.remote': '遙控器麥克風',
      'use.changeMic': '更換',
      'use.firstRun': '① 揀麥克風 ② 綁錄音鍵，就可以開始講話。',
      'use.goDevices': '去設備',
      'use.injectTest': '測試注入（3 秒倒數）',
      'use.injectCountdown': '{seconds} 秒後貼到前景視窗，現在切過去…',
      'use.injected': '已貼到前景視窗',
      'use.injectFailed': '注入失敗：',
      'use.injectEmpty': '先錄一段，才有文字可以注入。',
      'use.injectHint': '測試注入不會經過錄音鍵：它把上面的繁體結果貼到前景視窗，用來確認原生小幫手在你的電腦上能運作。',
      'about.title': '關於',
```

- [ ] **Step 3: 新增以下 key（en 值，逐條對應）**

```js
      'panel.subtitle': 'Features, devices and settings — one area each.',
      'tab.use': 'Features',
      'tab.devices': 'Devices',
      'tab.settings': 'Settings',
      'device.system': 'System microphone',
      'device.system.hint': 'Both the keyboard and the remote’s buttons record with this microphone.',
      'keys.mode': 'Recording mode',
      'keys.mode.toggle': 'Toggle (press to start, again to stop)',
      'keys.scope': 'Listening scope',
      'keys.scope.page': 'Only while DSH is focused',
      'keys.scope.global': 'System-wide',
      'keys.scope.unavailable': 'Global keys are not supported on this platform yet',
      'recognizer.title': 'Recognizer',
      'recognizer.hint': 'Pick one as the default; the choice is written to the DSH speech settings.',
      'traditional.title': 'Traditional output',
      'traditional.hint': 'Recognition produces Simplified text first; this step turns it into Traditional. Changes apply immediately to the console, the remote microphone and the DSH built-in microphone.',
      'traditional.toggle': 'Traditional output',
      'traditional.on': 'Traditional',
      'traditional.off': 'Plain',
      'traditional.builtin': 'DSH built-in microphone: {state}',
      'traditional.builtin.hant': 'Traditional (SenseVoice（繁體）)',
      'traditional.builtin.local': 'Plain (local SenseVoice)',
      'output.mode': 'Where the text goes',
      'output.draft': 'Insert into the DSH draft',
      'output.focused': 'Type into the focused window',
      'output.clipboard': 'Copy to the clipboard',
      'output.hint.draft': 'Default: the transcript is inserted into the composer draft.',
      'output.hint.focused': 'Types into whichever window you are using (editor, browser, terminal); that window needs the focus.',
      'output.hint.clipboard': 'Only copies; it neither inserts nor pastes.',
      'use.source': 'Microphone: {device} ({source})',
      'use.source.system': 'system',
      'use.source.remote': 'remote',
      'use.changeMic': 'Change',
      'use.firstRun': '① pick a microphone ② bind a recording key — then you can start talking.',
      'use.goDevices': 'Go to devices',
      'use.injectTest': 'Test injection (3 s countdown)',
      'use.injectCountdown': 'Typing into the focused window in {seconds}s — switch now…',
      'use.injected': 'Typed into the focused window',
      'use.injectFailed': 'Injection failed: ',
      'use.injectEmpty': 'Record something first; there is no text to inject yet.',
      'use.injectHint': 'Test injection bypasses the recording keys: it types the Traditional result above into the focused window, which proves the native helper works on this machine.',
      'about.title': 'About',
```

- [ ] **Step 4: 改寫三個既有值**

```js
      // zh
      'section.convert': '繁體輸出',
      'convert.more': '詞表（選用）',
      'recordingKeys.more': '關於這幾顆鍵',
      // en
      'section.convert': 'Traditional output',
      'convert.more': 'Glossary (optional)',
      'recordingKeys.more': 'About these keys',
```

- [ ] **Step 5: 跑字典測試**

Run: `node --test --test-isolation=none test/client.test.js`
Expected: `every static dictionary lookup in the bundle has a zh entry` 會因 render 仍引用已刪 key 而 FAIL；Task 5 修好後全綠。`zh`／`en` key 對齊測試應 PASS。

- [ ] **Step 6: Commit**

```bash
"feat: 面板字典改成功能／設備／設定三區用語，清掉重複字串" | Set-Content -Encoding utf8 .tmp-probe\commit.txt
git add client.js
git commit -F .tmp-probe\commit.txt
```

---

### Task 5: render 重寫（外殼 + 三區）

**Files:**
- Modify: `client.js`（`Panel` 由 `statusView` 到 `return`，約 `:3229-4250`）
- Test: 暫時唔加；Task 7 一次過加齊斷言

> 這一步係一個整體：三個 panel 都喺同一個 `return` 裡渲染，分開 commit 會令中間狀態語法唔完整。做完先 commit。

- [ ] **Step 0: 分清「保留」同「重寫」的 derived 值**

**保留**（`Panel` 內已有，重寫時唔好再宣告）：
`phase`、`elapsed`、`audioUrl`、`hantText`、`rawText`、`copied`、`timing`、`injectCountdown`、`injectNotice`、`message`、`messageTone`、`serviceError`、`devices`、`deviceId`、`micNote`、`sources`、`providers`、`selectedId`、`selected`、`maxDuration`、`selectedReady`、`languageOptions`、`remoteMicOn`、`remoteMicError`、`remoteDevices`、`bindingBusy`、`bindingError`。

**重寫**（原本喺被取代範圍內，會一併消失，要重新宣告）：
`recording`、`canRecord`、`hasKey`、`activeDevice`、`activeDeviceLabel`、`bridgeDevice`、`recordButton`、`bound`、`remoteMicSupported`、`remoteMicPhase`、`remoteMicText`、`remoteMicTone`、`recognizerRows`／`providerRows`、`currentVariant`、`regionName`、`summaryKeys`、`recordingKeyLog`（原本喺診斷卡附近，要搬去設備卡之前）。

- [ ] **Step 1: tab 清單與舊值遷移**

```js
      const TAB_ORDER = ['use', 'devices', 'settings']
      const switchTab = (next) => {
        setTab(next)
        store.write(STORAGE.tab, next)
      }

      const [tab, setTab] = useState(() => {
        const saved = store.read(STORAGE.tab, '')
        // The earlier drafts had use/settings/advanced; "advanced" is now settings.
        return TAB_ORDER.includes(saved) ? saved : 'use'
      })
```

（`TAB_ORDER` 要喺 `useState` 之前宣告。）

- [ ] **Step 2: 摘要條改成「一項一區」**

```js
      const summaryKeys = [...keysState.toggle, ...keysState.remote]
      const regionName = regionLabel(say, convertSettings?.variant ?? 's2hk')
      const summaryHop = (node) => h('span', { className: 'stt-summary-hop' },
        h('span', { className: 'stt-summary-arrow', 'aria-hidden': 'true' }, '→'), node)
      const summaryNode = (id, target, anchor, value, tone) => h('button', {
        type: 'button',
        className: 'stt-summary-node',
        title: say('summary.jump', { area: say(`summary.${id}`) }),
        onClick: () => { jumpTo(target, anchor) },
      },
        h('span', { className: 'stt-summary-label' }, say(`summary.${id}`)),
        tone
          ? h('span', { className: 'stt-summary-value', 'data-tone': tone }, value)
          : h('code', { className: 'stt-code' }, value),
      )
      const summary = h('div', {
        className: 'stt-summary', role: 'group', 'aria-label': say('summary.title'),
      },
        h('div', { className: 'stt-summary-path' },
          summaryNode('mic', 'use', 'stt-hant-recorder', activeDeviceLabel),
          summaryHop(summaryNode('keys', 'devices', 'stt-hant-device-system', summaryKeys.length > 0
            ? summaryKeys.map((binding) => binding.label).join(' / ')
            : say('keys.none'), summaryKeys.length > 0 ? '' : 'warn')),
          summaryHop(summaryNode('output', 'use', 'stt-hant-output', say(`output.${outputState.mode}`))),
        ),
        summaryNode('region', 'settings', 'stt-hant-convert', regionName),
      )
```

`jumpTo`（切分頁＋捲到卡）：

```js
      const jumpTo = (next, anchor) => {
        switchTab(next)
        try {
          window.setTimeout(() => {
            const node = document.getElementById(anchor)
            if (node) node.scrollIntoView({ block: 'start', behavior: 'smooth' })
          }, 0)
        } catch { /* no document (tests) */ }
      }
```

- [ ] **Step 3: 共用鍵列元件**

```js
      /**
       * One microphone's recording key. Both device cards render the same row,
       * so "which key records from this microphone" is answered next to the
       * microphone itself instead of in a separate card.
       */
      const keyRow = ({ which, label, listening, bindings, onLearn, onClear, disabled = false }) =>
        h('div', { className: 'stt-setting' },
          h('span', { className: 'stt-setting-label' }, say(label)),
          h('div', { className: 'stt-setting-body' },
            h('div', { className: 'stt-binding-chips' },
              bindings.length === 0
                ? h('code', { className: 'stt-code' }, say('keys.none'))
                : bindings.map((binding, index) => h('span', {
                  key: `${binding.code}-${index}`, className: 'stt-chip', 'data-slot': which,
                },
                  h('code', { className: 'stt-code' }, binding.label),
                  h('button', {
                    type: 'button', className: 'stt-chip-x',
                    'aria-label': say('recordingKeys.removeKey', { key: binding.label }),
                    title: say('recordingKeys.removeKey', { key: binding.label }),
                    onClick: () => { recordingKeys.remove(which, index) },
                  }, '×'),
                )),
            ),
            h('div', { className: 'stt-binding-actions' },
              h('button', {
                type: 'button', className: 'stt-btn', 'data-active': listening ? 'true' : 'false',
                disabled,
                onClick: () => { if (listening) recordingKeys.cancelLearning(); else onLearn() },
              }, listening
                ? say('recordingKeys.listening')
                : bindings.length === 0 ? say('remote.bind') : say('recordingKeys.addKey')),
              bindings.length > 0
                ? h('button', { type: 'button', className: 'stt-btn', onClick: () => { onClear() } },
                  say('remote.clear'))
                : null,
            ),
          ),
        )
```

- [ ] **Step 4: 三張卡（功能區）**

```js
      const recording = phase === 'recording' || phase === 'requesting'
      const canRecord = Boolean(speech && selectedReady)
      const hasKey = keysState.toggle.length > 0 || keysState.stop.length > 0
      const activeDevice = devices.find((device) => device.deviceId === deviceId)
        ?? devices.find((device) => device.deviceId === 'default')
        ?? devices[0]
      const activeDeviceLabel = activeDevice?.label || say('mic.default')
      const bridgeDevice = devices.find((device) => /blackhole/i.test(device.label || ''))
      const recordButton = h('button', {
        type: 'button', className: 'stt-btn', 'data-primary': 'true', 'data-big': 'true',
        disabled: !canRecord || phase === 'requesting' || phase === 'transcribing',
        onClick: () => {
          if (phase === 'recording') void finish()
          else if (!recording && phase !== 'transcribing') void start()
        },
      },
        phase === 'recording' ? h(StopIcon, { size: 15 }) : h(MicIcon, { size: 16 }),
        phase === 'recording' ? say('record.stop')
          : phase === 'requesting' ? say('record.requesting')
            : phase === 'transcribing' ? say('record.transcribing')
              : say('record.start'))

      const recorderCard = h('section', {
        className: 'stt-card', id: 'stt-hant-recorder', 'aria-labelledby': 'stt-hant-recorder-title',
      },
        h('div', { className: 'stt-card-head' },
          h('h2', { className: 'stt-card-title', id: 'stt-hant-recorder-title' }, say('section.recorder')),
          h('span', { className: 'stt-card-hint' }, say('use.hint')),
        ),
        !hasKey
          ? h('div', { className: 'stt-callout' },
            h('span', { className: 'stt-grow' }, say('use.firstRun')),
            h('button', { type: 'button', className: 'stt-btn', onClick: () => { jumpTo('devices', 'stt-hant-device-system') } },
              say('use.goDevices')),
          )
          : null,
        h('div', { className: 'stt-row' },
          h('span', { className: 'stt-note' }, say('use.source', {
            device: activeDeviceLabel,
            source: say(remoteMicOwnsKey() ? 'use.source.remote' : 'use.source.system'),
          })),
          h('button', { type: 'button', className: 'stt-btn', 'data-small': 'true',
            onClick: () => { jumpTo('devices', 'stt-hant-device-system') } }, say('use.changeMic')),
        ),
        h('div', { className: 'stt-row' },
          recordButton,
          recording || phase === 'transcribing'
            ? h('button', { type: 'button', className: 'stt-btn', onClick: cancel }, say('record.cancel'))
            : null,
          h('span', { className: 'stt-note', style: { fontFamily: MONO } },
            recording || phase === 'transcribing'
              ? say('record.timer', { elapsed: elapsed.toFixed(1), max: maxDuration })
              : say('record.limit', { max: maxDuration })),
        ),
        phase === 'recording'
          ? h(Waveform, { recording: active.current?.capture, label: say('record.recording') })
          : phase === 'transcribing'
            ? h('span', { className: 'stt-note' }, say('record.transcribing'))
            : null,
        audioUrl
          ? h('audio', { className: 'stt-audio', controls: true, src: audioUrl, 'aria-label': say('record.play') })
          : null,
        h('div', { className: 'stt-results' },
          h(ResultPane, {
            say, label: say(selectedId === 'sensevoice-hant' ? 'result.hant' : 'result.transcript'),
            text: hantText, accent: true, live: true,
            placeholder: say('result.placeholder'), copied: copied === 'hant',
            onCopy: (value) => { void copy('hant', value) },
          }),
          selectedId === 'sensevoice-hant'
            ? h(ResultPane, {
              say, label: say('result.raw'), text: rawText, accent: false,
              placeholder: say('result.placeholder'), copied: copied === 'raw',
              onCopy: (value) => { void copy('raw', value) },
            })
            : null,
        ),
        h('details', { className: 'stt-details' },
          h('summary', {}, say('panel.diagnostics')),
          h('div', { className: 'stt-details-body' },
            timing
              ? h('span', { className: 'stt-note', style: { fontFamily: MONO } },
                say('result.timing', {
                  audio: formatSeconds(timing.audio),
                  inference: formatSeconds(timing.inference),
                  round: formatSeconds(timing.round),
                }))
              : null,
            timing?.timings
              ? h('span', { className: 'stt-note', style: { fontFamily: MONO } },
                say('result.latency', {
                  total: Math.round(timing.timings.total ?? 0),
                  wait: Math.round(timing.timings.wait ?? 0),
                  infer: Math.round(timing.timings.infer ?? 0),
                }))
              : null,
            h('div', { className: 'stt-row' },
              h('button', {
                type: 'button', className: 'stt-btn',
                disabled: injectCountdown > 0 || !(hantText || rawText),
                onClick: () => { startInjectTest() },
              }, say('use.injectTest')),
              injectCountdown > 0
                ? h('span', { className: 'stt-note', 'data-tone': 'warn' }, say('use.injectCountdown', { seconds: injectCountdown }))
                : null,
              injectNotice ? h('span', { className: 'stt-note' }, injectNotice) : null,
            ),
            h('p', { className: 'stt-note' }, say('use.injectHint')),
          ),
        ),
      )

      const outputCard = h('section', {
        className: 'stt-card', id: 'stt-hant-output', 'aria-labelledby': 'stt-hant-output-title',
      },
        h('div', { className: 'stt-card-head' },
          h('h2', { className: 'stt-card-title', id: 'stt-hant-output-title' }, say('output.title')),
        ),
        h('div', { className: 'stt-row' },
          h('span', { className: 'stt-setting-label' }, say('output.mode')),
          h('select', {
            className: 'stt-select stt-grow',
            value: outputState.mode,
            onChange: (event) => { outputMode.set(event.target.value) },
            'aria-label': say('output.mode'),
          },
            ...OUTPUT_MODES.map((mode) => h('option', { key: mode, value: mode }, say(`output.${mode}`))),
          ),
        ),
        h('p', { className: 'stt-note' }, say(`output.hint.${outputState.mode}`)),
        // Global keys + draft output silently does the wrong thing: you dictate
        // from another window and the text lands in a draft you cannot see.
        globalState.enabled && outputState.mode === 'draft'
          ? h('p', { className: 'stt-note', 'data-tone': 'warn' }, say('output.globalDraftHint'))
          : null,
      )
```

`output.globalDraftHint` 冇刪（Task 4 刪除清單冇佢）；保留原文即可。

- [ ] **Step 5: 設備區兩張卡**

```js
      const systemDeviceCard = h('section', {
        className: 'stt-card', id: 'stt-hant-device-system', 'aria-labelledby': 'stt-hant-device-system-title',
      },
        h('div', { className: 'stt-card-head' },
          h('h2', { className: 'stt-card-title', id: 'stt-hant-device-system-title' }, say('device.system')),
          h('span', { className: 'stt-card-hint' }, say('device.system.hint')),
        ),
        h('div', { className: 'stt-row' },
          h('span', { className: 'stt-setting-label' }, say('mic.label')),
          h('select', {
            className: 'stt-select stt-grow',
            value: deviceId,
            disabled: recording,
            onChange: (event) => { selectMicrophone(event.target.value) },
            'aria-label': say('mic.label'),
          },
            h('option', { value: '' }, devices.length === 0 ? say('mic.loading') : say('mic.default')),
            ...devices.filter((device) => device.deviceId).map((device, index) => h('option', {
              key: device.deviceId, value: device.deviceId,
            }, device.label || say('mic.named', { number: index + 1 }))),
          ),
          h('button', { type: 'button', className: 'stt-btn', disabled: recording, onClick: () => { void refreshDevices() } },
            say('mic.refresh')),
          h('button', { type: 'button', className: 'stt-btn', disabled: recording, onClick: () => { void requestPermission() } },
            say('mic.allow')),
        ),
        bridgeDevice && deviceId !== bridgeDevice.deviceId
          ? h('div', { className: 'stt-callout' },
            h('span', { className: 'stt-grow' }, say('mic.bridge')),
            h('button', { type: 'button', className: 'stt-btn',
              onClick: () => { selectMicrophone(bridgeDevice.deviceId) } }, say('mic.useBridge')),
          )
          : null,
        bridgeDevice && deviceId === bridgeDevice.deviceId
          ? h('p', { className: 'stt-note' }, say('mic.bridgeSelected'))
          : null,
        micNote ? h('p', { className: 'stt-note', 'data-tone': 'warn' }, micNote) : null,

        h('div', { className: 'stt-setting' },
          h('span', { className: 'stt-setting-label' }, say('keys.mode')),
          h('div', { className: 'stt-setting-body' },
            h('div', { className: 'stt-segment', role: 'radiogroup', 'aria-label': say('keys.mode') },
              ...['toggle', 'hold'].map((mode) => h('button', {
                key: mode, type: 'button', role: 'radio', className: 'stt-segment-option',
                'data-group': 'mode',
                'aria-checked': (mode === 'hold') === keysState.hold ? 'true' : 'false',
                'data-active': (mode === 'hold') === keysState.hold ? 'true' : 'false',
                // System hotkeys report press only, so holding cannot work there.
                disabled: mode === 'hold' && globalState.enabled && globalState.mode === 'hotkeys' && !globalState.polled,
                onClick: () => { recordingKeys.setHold(mode === 'hold') },
              }, h('span', { className: 'stt-segment-title' },
                say(mode === 'hold' ? 'recordingKeys.hold' : 'keys.mode.toggle')))),
            ),
            h('span', { className: 'stt-note' }, say('recordingKeys.holdHint')),
          ),
        ),

        h('div', { className: 'stt-setting' },
          h('span', { className: 'stt-setting-label' }, say('keys.scope')),
          h('div', { className: 'stt-setting-body' },
            h('div', { className: 'stt-segment', role: 'radiogroup', 'aria-label': say('keys.scope') },
              ...['page', 'global'].map((scope) => h('button', {
                key: scope, type: 'button', role: 'radio', className: 'stt-segment-option',
                'data-group': 'scope',
                'aria-checked': (scope === 'global') === globalState.enabled ? 'true' : 'false',
                'data-active': (scope === 'global') === globalState.enabled ? 'true' : 'false',
                onClick: () => { void setGlobalKeysEnabled(scope === 'global') },
              }, h('span', { className: 'stt-segment-title' }, say(`keys.scope.${scope}`)))),
            ),
            h('p', { className: 'stt-note' }, say('globalKeys.hint')),
            h('details', { className: 'stt-details' },
              h('summary', {}, say('globalKeys.more')),
              h('div', { className: 'stt-details-body' },
                h('p', { className: 'stt-note' }, say('globalKeys.limit')),
                globalState.mode === 'hotkeys' ? h('p', { className: 'stt-note' }, say('globalKeys.hotkeyHold')) : null,
                globalState.bindError ? h('p', { className: 'stt-note', 'data-tone': 'error' }, globalState.bindError) : null,
                globalState.skipped.length > 0
                  ? h('p', { className: 'stt-note', 'data-tone': 'warn' }, say('globalKeys.skipped', {
                    keys: globalState.skipped.map((entry) => entry.key || entry.code || '?').join('、'),
                  }))
                  : null,
                globalState.error ? h('p', { className: 'stt-note', 'data-tone': 'error' }, globalState.error) : null,
              ),
            ),
          ),
        ),

        keyRow({
          which: 'toggle',
          label: 'recordingKeys.toggle',
          listening: keysState.learning === 'toggle',
          bindings: keysState.toggle,
          onLearn: () => { recordingKeys.learn('toggle') },
          onClear: () => { recordingKeys.clear('toggle') },
        }),
        keysState.learning === 'toggle' || keysState.learning === 'stop'
          ? h('div', { className: 'stt-listening' }, say('recordingKeys.pressNow'))
          : null,
        bindingsConflict(keysState.toggle, keysState.stop) && hasKey
          ? h('p', { className: 'stt-note', 'data-tone': 'warn' }, say('recordingKeys.conflict'))
          : null,
        h('details', { className: 'stt-details' },
          h('summary', {}, say('recordingKeys.more')),
          h('div', { className: 'stt-details-body' },
            h('p', { className: 'stt-note' }, say('recordingKeys.oneSet')),
            h('p', { className: 'stt-note' }, say('recordingKeys.modifier')),
            h('p', { className: 'stt-note' }, say('recordingKeys.remote')),
            // The dedicated stop key still works; it just no longer needs a row.
            keysState.stop.length > 0
              ? h('div', { className: 'stt-setting' },
                h('span', { className: 'stt-setting-label' }, say('recordingKeys.stop')),
                h('div', { className: 'stt-setting-body' },
                  h('div', { className: 'stt-binding-chips' },
                    ...keysState.stop.map((binding, index) => h('span', {
                      key: `${binding.code}-${index}`, className: 'stt-chip', 'data-slot': 'stop',
                    },
                      h('code', { className: 'stt-code' }, binding.label),
                      h('button', {
                        type: 'button', className: 'stt-chip-x',
                        'aria-label': say('recordingKeys.removeKey', { key: binding.label }),
                        onClick: () => { recordingKeys.remove('stop', index) },
                      }, '×'),
                    )),
                  ),
                  h('p', { className: 'stt-note' }, say('recordingKeys.stopHint')),
                ),
              )
              : h('p', { className: 'stt-note' }, say('recordingKeys.stopHint')),
          ),
        ),
        h('details', { className: 'stt-details' },
          h('summary', {}, say('panel.diagnostics')),
          h('div', { className: 'stt-details-body' }, recordingKeyLog),
        ),
      )

      const remoteMicSupported = remoteMic?.support === 'supported'
      const remoteMicPhase = remoteMic?.phase ?? 'idle'
      let remoteMicText
      let remoteMicTone = 'muted'
      if (remoteMicUnavailable) { remoteMicText = say('remoteMic.unavailable'); remoteMicTone = 'error' }
      else if (!remoteMic) { remoteMicText = say('panel.status.connecting'); remoteMicTone = 'warn' }
      else if (remoteMic.support === 'unsupported') remoteMicText = say('remoteMic.unsupported')
      else switch (remoteMicPhase) {
        case 'provisioning': remoteMicText = say('remoteMic.provisioning'); remoteMicTone = 'warn'; break
        case 'starting': remoteMicText = say('remoteMic.starting'); remoteMicTone = 'warn'; break
        case 'ready': remoteMicText = say('remoteMic.ready', { device: remoteMic.device ?? '' }); remoteMicTone = 'success'; break
        case 'recording': remoteMicText = say('remoteMic.recording'); remoteMicTone = 'accent'; break
        case 'reconnecting': remoteMicText = say('remoteMic.reconnecting'); remoteMicTone = 'warn'; break
        case 'error': remoteMicText = say('remoteMic.error', { message: remoteMic.error ?? '' }); remoteMicTone = 'error'; break
        default: remoteMicText = say('remoteMic.idle'); break
      }

      const remoteMicCard = h('section', {
        className: 'stt-card', id: 'stt-hant-device-remote', 'aria-labelledby': 'stt-hant-device-remote-title',
      },
        h('div', { className: 'stt-card-head' },
          h('h2', { className: 'stt-card-title', id: 'stt-hant-device-remote-title' }, say('remoteMic.title')),
          h('span', { className: 'stt-card-hint' }, say('remoteMic.hint')),
        ),
        h('div', { className: 'stt-row' },
          h(StatusPill, { tone: remoteMicTone }, remoteMicText),
          h('div', { style: { marginLeft: 'auto', display: 'flex', gap: 8, flexWrap: 'wrap' } },
            !bound
              ? h('button', { type: 'button', className: 'stt-btn', disabled: bindingBusy, onClick: () => { void scanDevices() } },
                bindingBusy ? say('binding.scanning') : say('binding.scan'))
              : null,
            bound
              ? h('button', { type: 'button', className: 'stt-btn', disabled: bindingBusy, onClick: () => { void unbindDevice() } },
                say('binding.unbind'))
              : null,
            remoteMicSupported && bound
              ? h('button', {
                type: 'button', className: 'stt-btn', 'data-primary': remoteMicOn ? 'false' : 'true',
                onClick: () => { void setRemoteMicEnabled(!remoteMicOn) },
              }, remoteMicOn ? say('remoteMic.disable') : say('remoteMic.enable'))
              : null,
            remoteMicSupported && remoteMicPhase === 'error'
              ? h('button', { type: 'button', className: 'stt-btn', onClick: () => { void setRemoteMicEnabled(true) } },
                say('panel.retry'))
              : null,
          ),
        ),
        bound
          ? h('p', { className: 'stt-note' }, say('binding.bound', {
            name: remoteMic.binding.name ?? '', serial: remoteMic.binding.serial || '—',
          }))
          : h('p', { className: 'stt-note' }, say('binding.hint')),
        !bound
          ? h('div', { className: 'stt-row' },
            ...(remoteDevices ?? []).map((device) => h('button', {
              key: `${device.serial ?? ''}-${device.name ?? ''}`,
              type: 'button', className: 'stt-btn', 'data-primary': 'true',
              disabled: bindingBusy,
              onClick: () => { void bindDevice(device) },
            }, `${say('binding.bind')}：${device.name || device.serial || 'RC003'}`)),
          )
          : null,
        !bound && remoteDevices !== null && remoteDevices.length === 0
          ? h('p', { className: 'stt-note' }, say('binding.empty'))
          : null,
        bindingError ? h('p', { className: 'stt-note', 'data-tone': 'error' }, bindingError) : null,
        keyRow({
          which: 'remote',
          label: 'remoteMic.key',
          listening: keysState.learning === 'remote',
          bindings: keysState.remote,
          onLearn: () => { recordingKeys.learn('remote') },
          onClear: () => { recordingKeys.clear('remote') },
          disabled: !remoteMicSupported,
        }),
        h('p', { className: 'stt-note' }, say(remoteMicOwnsKey() ? 'remoteMic.keyOwns' : 'remoteMic.keyFallback')),
        keysState.learning === 'remote' ? h('div', { className: 'stt-listening' }, say('recordingKeys.pressNow')) : null,
        // The helper's connection state only; the recognition model's state lives
        // with the recognizer card, so it is not shown twice.
        h('span', { className: 'stt-note' },
          say(`remoteMic.transport.${remoteMicRuntime.transport === 'sse' ? 'sse'
            : remoteMicRuntime.transport === 'connecting' ? 'connecting' : 'poll'}`)),
        remoteMicError && (remoteMicPhase === 'error' || remoteMicPhase === 'starting' || remoteMicPhase === 'reconnecting')
          ? h('p', { className: 'stt-note', 'data-tone': remoteMicPhase === 'error' ? 'error' : 'warn' }, remoteMicError)
          : null,
        h('details', { className: 'stt-details' },
          h('summary', {}, say('remoteMic.more')),
          h('div', { className: 'stt-details-body' },
            h('p', { className: 'stt-note' }, say('remoteMic.how')),
            h('p', { className: 'stt-note' }, say('binding.pro2Only')),
            !bound && remoteMicSupported ? h('p', { className: 'stt-note', 'data-tone': 'warn' }, say('remoteMic.notBound')) : null,
          ),
        ),
        // HID capture exists on macOS only; Windows leaves the remote's keys to the OS.
        remoteMic?.platform === 'darwin'
          ? h('details', { className: 'stt-details' },
            h('summary', {}, say('section.keys')),
            h('div', { className: 'stt-details-body' }, keysCard),
          )
          : null,
      )
```

`remoteMic.more` 係新 key，補兩邊字典：`'remoteMic.more': '關於遙控器麥克風'` / `'About the remote microphone'`。

- [ ] **Step 6: 設定區（辨識、繁體、關於）**

```js
      const recognizerCard = h('section', {
        className: 'stt-card', id: 'stt-hant-recognizer', 'aria-labelledby': 'stt-hant-recognizer-title',
      },
        h('div', { className: 'stt-card-head' },
          h('h2', { className: 'stt-card-title', id: 'stt-hant-recognizer-title' }, say('recognizer.title')),
          h('span', { className: 'stt-card-hint' }, say('recognizer.hint')),
        ),
        ...providerRows,
        // The model download/「可使用」state belongs here, once: the ATVV card
        // only reports the helper's connection.
        h('div', { className: 'stt-row' },
          remoteMic?.model?.phase
            ? h('span', { className: 'stt-note' },
              say('remoteMic.model', { phase: phaseLabel(say, remoteMic.model.phase) }))
            : null,
          remoteMic?.model?.phase === 'standby'
            ? h('button', { type: 'button', className: 'stt-btn', 'data-small': 'true', onClick: () => { void warmModel() } },
              say('remoteMic.warm'))
            : null,
        ),
        languageOptions.length > 0
          ? h('div', { className: 'stt-row' },
            h('span', { className: 'stt-note', style: { minWidth: 88 } }, say('language.label')),
            h('select', {
              className: 'stt-select',
              value: catalog?.selection?.language ?? 'auto',
              disabled: !speech || !selected,
              onChange: (event) => { void selectLanguage(event.target.value) },
              'aria-label': say('language.label'),
            }, ...languageOptions.map((code) => h('option', { key: code, value: code }, languageLabel(say, code)))),
          )
          : null,
        serviceError ? h('p', { className: 'stt-note', 'data-tone': 'error' }, serviceError) : null,
      )

      const currentVariant = convertSettings?.variant ?? 's2hk'
      const conversionCard = h('section', {
        className: 'stt-card', id: 'stt-hant-convert', 'aria-labelledby': 'stt-hant-convert-title',
      },
        h('div', { className: 'stt-card-head' },
          h('h2', { className: 'stt-card-title', id: 'stt-hant-convert-title' }, say('traditional.title')),
          h('span', { className: 'stt-card-hint' }, say('traditional.hint')),
        ),
        h('div', { className: 'stt-row' },
          h('label', { className: 'stt-toggle' },
            h('input', {
              type: 'checkbox',
              checked: Boolean(convertSettings?.enabled),
              disabled: convertSettings === null || convertSaving,
              onChange: (event) => { void setTraditional(event.target.checked) },
              'aria-label': say('traditional.toggle'),
            }),
            say('traditional.toggle'),
          ),
          h(StatusPill, { tone: convertSettings?.enabled ? 'success' : 'muted' },
            say(convertSettings?.enabled ? 'traditional.on' : 'traditional.off')),
          convertSaved ? h('span', { className: 'stt-note', 'data-tone': 'success' }, say('convert.saved')) : null,
        ),
        h('p', { className: 'stt-note' }, say('traditional.builtin', {
          state: say(selectedId === 'sensevoice-hant' ? 'traditional.builtin.hant' : 'traditional.builtin.local'),
        })),
        h('div', { className: 'stt-setting' },
          h('span', { className: 'stt-setting-label' }, say('region.label')),
          h('div', { className: 'stt-setting-body' },
            h('div', { className: 'stt-segment', role: 'radiogroup', 'aria-label': say('region.label') },
              ...CONVERT_VARIANTS.map((variant) => h('button', {
                key: variant, type: 'button', role: 'radio', className: 'stt-segment-option',
                'data-group': 'region',
                'aria-checked': currentVariant === variant ? 'true' : 'false',
                'data-active': currentVariant === variant ? 'true' : 'false',
                disabled: convertSettings === null || convertSaving,
                onClick: () => { void applyConvert({ variant }) },
              },
                h('span', { className: 'stt-segment-title' }, regionLabel(say, variant)),
                h('span', { className: 'stt-segment-note' }, say(`region.note.${variant}`)),
              )),
            ),
          ),
        ),
        h('details', { className: 'stt-details' },
          h('summary', {}, say('convert.more')),
          h('div', { className: 'stt-details-body' },
            h('p', { className: 'stt-note' }, say('convert.glossary')),
            h('textarea', {
              className: 'stt-input', rows: 4, spellCheck: false,
              value: glossaryDraft,
              disabled: convertSettings === null || convertSaving,
              onChange: (event) => { setGlossaryDraft(event.target.value) },
              'aria-label': say('convert.glossary'),
            }),
            h('div', { className: 'stt-row' },
              h('button', {
                type: 'button', className: 'stt-btn',
                disabled: convertSettings === null || convertSaving,
                onClick: () => { void saveGlossary() },
              }, say('convert.save')),
              convertError ? h('span', { className: 'stt-note', 'data-tone': 'error' }, convertError) : null,
            ),
          ),
        ),
      )

      const aboutCard = h('section', { className: 'stt-card', 'aria-labelledby': 'stt-hant-about-title' },
        h('div', { className: 'stt-card-head' },
          h('h2', { className: 'stt-card-title', id: 'stt-hant-about-title' }, say('about.title')),
        ),
        h('p', { className: 'stt-note' }, say('panel.footnote')),
        h('p', { className: 'stt-note', style: { fontFamily: MONO } },
          say('panel.version.host', {
            client: PLUGIN_VERSION,
            host: remoteMic?.hostVersion ?? '—',
          })),
        remoteMic && remoteMic.hostVersion && remoteMic.hostVersion !== PLUGIN_VERSION
          ? h('p', { className: 'stt-note', 'data-tone': 'warn' }, say('panel.version.mismatch'))
          : null,
      )
```

- [ ] **Step 7: 外殼與三個 panel**

```js
      const tabs = h('div', { className: 'stt-tabs', role: 'tablist', 'aria-label': say('tab.aria') },
        ...TAB_ORDER.map((id) => h('button', {
          key: id, type: 'button', role: 'tab', className: 'stt-tab',
          id: `stt-hant-tab-${id}`,
          'data-active': tab === id ? 'true' : 'false',
          'aria-selected': tab === id ? 'true' : 'false',
          'aria-controls': `stt-hant-panel-${id}`,
          onClick: () => { switchTab(id) },
        }, say(`tab.${id}`))))

      const usagePanel = h('div', {
        className: 'stt-panel', role: 'tabpanel', id: 'stt-hant-panel-use',
        'aria-labelledby': 'stt-hant-tab-use', hidden: tab !== 'use',
      }, recorderCard, outputCard)

      const devicesPanel = h('div', {
        className: 'stt-panel', role: 'tabpanel', id: 'stt-hant-panel-devices',
        'aria-labelledby': 'stt-hant-tab-devices', hidden: tab !== 'devices',
      }, systemDeviceCard, remoteMicCard)

      const settingsPanel = h('div', {
        className: 'stt-panel', role: 'tabpanel', id: 'stt-hant-panel-settings',
        'aria-labelledby': 'stt-hant-tab-settings', hidden: tab !== 'settings',
      }, recognizerCard, conversionCard, aboutCard)

      return h('div', { className: 'stt-root' },
        h(Styles),
        h('div', { className: 'stt-scroll' },
          h('div', { className: 'stt-column' },
            header,
            tabs,
            summary,
            message
              ? h('div', {
                className: 'stt-notice',
                'data-tone': messageTone === 'info' ? undefined : messageTone,
                role: 'status', 'aria-live': 'polite',
              }, message)
              : null,
            missingService,
            usagePanel,
            devicesPanel,
            settingsPanel,
          ),
        ),
      )
```

`tab.*` 三條 key 改成 `功能／設備／設定`（`tab.advanced` 刪）：`'tab.use': '功能'`、`'tab.devices': '設備'`、`'tab.settings': '設定'`；en `'Features'`、`'Devices'`、`'Settings'`。

- [ ] **Step 8: 刪走舊片段**

- `hantProvider`、`showHantCallout`、`hantCallout` 相關 block（現在改用 `traditional.builtin` 一行）。
- 獨立 `bindingCard`、`usageCard`、`diagnosticsCard`、舊 `providersCard`／`conversionCard` 命名。
- `startInjectTest` 內文字 key 改 `use.inject*`。
- `panel.diagnostics` 的舊 key 只留一個用途（試錄的診斷摺疊＋按鍵摺疊標題）。

- [ ] **Step 9: 語法檢查**

Run: `node --check client.js`
Expected: exit 0

- [ ] **Step 10: Commit**

```bash
"feat: 面板重組成功能／設備／設定三區，同一件事只出現一次" | Set-Content -Encoding utf8 .tmp-probe\commit.txt
git add client.js
git commit -F .tmp-probe\commit.txt
```

---

### Task 6: CSS

**Files:**
- Modify: `client.js`（`CSS` 模板字串）

- [ ] **Step 1: 移除**

`.stt-step`、`.stt-step-num`、`.stt-step-name`、`.stt-step-line`、`.stt-flow*`、`.stt-subrow`。

- [ ] **Step 2: 保留／確認**

`.stt-tabs`、`.stt-tab`、`.stt-tab[data-active]`、`.stt-summary*`、`.stt-panel`、`.stt-panel[hidden]`、`.stt-setting*`、`.stt-segment*`、`.stt-details*`、`.stt-callout`、`.stt-chip*`、`.stt-binding*`、`.stt-log*`、`.stt-results`、`.stt-result*`、`.stt-btn`、`.stt-select`、`.stt-input`、`.stt-pill`、`.stt-toggle`。

- [ ] **Step 3: 加**

```css
      /* A device card carries its own keys, so the divider reads as "this
         microphone, all of it". */
      .stt-card#stt-hant-device-system .stt-setting + .stt-details,
      .stt-card#stt-hant-device-remote .stt-setting + .stt-details { margin-top: 2px; }

      /* The recording key chips: one chip per key, the remove button inside it. */
      .stt-chip { display: inline-flex; align-items: center; gap: 4px; padding: 2px 4px 2px 8px;
        border-radius: 8px; border: .5px solid var(--dsw-alias-border-l4, var(--dsw-alias-border-l2));
        background: var(--dsw-alias-bg-layer-2); }
      .stt-chip-x { width: 18px; height: 18px; display: inline-flex; align-items: center;
        justify-content: center; padding: 0; border: 0; border-radius: 6px;
        background: transparent; color: var(--dsw-alias-text-3); font: inherit;
        font-size: 13px; line-height: 1; cursor: pointer; }
      .stt-chip-x:focus-visible { outline: 2px solid var(--dsw-focus-ring-color,
        var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
      @media (hover: hover) {
        .stt-chip-x:hover { color: var(--dsw-alias-state-error-primary);
          background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-1)); }
      }
```

- [ ] **Step 4: 檢查 class 對齊**

Run: `node --test --test-isolation=none test/client.test.js`
Expected: `every stt- class the components use is defined in the stylesheet` PASS

- [ ] **Step 5: Commit**

```bash
"style: 三區版面同錄音鍵 chip 樣式" | Set-Content -Encoding utf8 .tmp-probe\commit.txt
git add client.js
git commit -F .tmp-probe\commit.txt
```

---

### Task 7: 測試更新（三區 + 單一控制項）

**Files:**
- Modify: `test/client.test.js`

- [ ] **Step 1: 改舊斷言**

| 舊測試 | 改成 |
|---|---|
| `the console and composer render with the shared recording-key runtime` | 斷言 `section.recorder`、`output.title`、`output.draft`；唔再斷言 `outputDraft`（舊 key） |
| `the conversion region is chosen by plain-language names` | radio 改為篩 `data-group === 'region'`，仍然 4 個、預設 `aria-checked` 在 `s2hk` |
| `with global keys on, an untouched output setting points at the focused window` | select 的 `aria-label` 用 `zh['output.mode']`；值仍係 `'focused'` |
| `an explicit output choice is not overridden by the global-key default` | storage 用 `'dsh-stt-hant.output.mode': 'draft'`；值 `'draft'` |
| `the remote microphone carries its own recording key…`、`…key falls back…`、`…does not also record…` | 唔使改（仍然搵 `remoteMic.key` 同 `remote.bind`） |

- [ ] **Step 2: 加三區測試**

```js
test('the console is three areas: features, devices and settings', () => {
  const speech = createSpeech()
  const elements = []
  const { plugin } = loadSandbox({ storage: {}, speech, reactRecords: elements, reactEffects: true })
  const { ctx, state } = createContext(speech)
  ctx.inject = (deps, callback) => {
    if (deps.includes('remote.speech')) return callback({ remote: { speech }, effect: ctx.effect })
    if (deps.includes('layout')) return callback({ layout: { selectPanel() {} }, effect: ctx.effect })
    return callback({ effect: ctx.effect })
  }
  plugin.apply(ctx)
  state.slots.find((row) => row.entry?.name === 'main').component({ t: (key) => key })
  const zh = state.dictionaries['stt-hant'].zh

  const tabs = elements.filter((element) => element.props?.role === 'tab')
  assert.deepEqual(tabs.map((element) => element.children[0]),
    [zh['tab.use'], zh['tab.devices'], zh['tab.settings']])
  assert.equal(tabs[0].props['aria-selected'], 'true')
  assert.equal(elements.filter((element) => element.props?.role === 'tabpanel').length, 3)
})

test('each setting has exactly one home across the three areas', () => {
  const speech = createSpeech()
  const originalCatalog = speech.catalog
  speech.catalog = async () => {
    const payload = await originalCatalog()
    payload.value.providers.push({
      id: 'sensevoice-hant', name: 'SenseVoice（繁體）', location: 'host-local',
      languages: ['auto', 'zh'], preparation: { phase: 'ready' },
    })
    return payload
  }
  const elements = []
  const { plugin } = loadSandbox({ storage: {}, speech, reactRecords: elements, reactEffects: true })
  const { ctx, state } = createContext(speech)
  ctx.inject = (deps, callback) => {
    if (deps.includes('remote.speech')) return callback({ remote: { speech }, effect: ctx.effect })
    if (deps.includes('layout')) return callback({ layout: { selectPanel() {} }, effect: ctx.effect })
    return callback({ effect: ctx.effect })
  }
  plugin.apply(ctx)
  state.slots.find((row) => row.entry?.name === 'main').component({ t: (key) => key })
  const zh = state.dictionaries['stt-hant'].zh

  const count = (predicate) => elements.filter(predicate).length
  assert.equal(count((element) => element.type === 'select' && element.props['aria-label'] === zh['mic.label']), 1,
    'one microphone picker')
  assert.equal(count((element) => element.type === 'select' && element.props['aria-label'] === zh['output.mode']), 1,
    'one output choice')
  assert.equal(count((element) => element.type === 'input' && element.props['aria-label'] === zh['traditional.toggle']), 1,
    'one Traditional switch')
  assert.equal(count((element) => element.children.includes(zh['device.system'])), 1,
    'one system microphone card')
  assert.equal(count((element) => element.children.includes(zh['remoteMic.title'])), 1,
    'one remote microphone card')
  assert.equal(count((element) => element.children.includes(zh['recognizer.title'])), 1,
    'one recognizer card')
})
```

- [ ] **Step 3: 跑全套（除 spawn 類）**

Run: `node --test --test-isolation=none test/client.test.js test/convert-settings.test.js test/convert-routes.test.js test/hant.test.js test/provider.test.js test/key-map.test.js test/http-fence.test.js test/global-key-routes.test.js test/remote-mic-routes.test.js test/textin-routes.test.js`
Expected: 全部 PASS（`native-bridge`／`sse-live` 要真 spawn，留本機跑）

- [ ] **Step 4: Commit**

```bash
"test: 三區面板同「每個設定只有一個家」斷言" | Set-Content -Encoding utf8 .tmp-probe\commit.txt
git add test/client.test.js
git commit -F .tmp-probe\commit.txt
```

---

### Task 8: 文件 + 版本

**Files:**
- Modify: `client.js`（`PLUGIN_VERSION`）、`index.js`（`HOST_VERSION`）、`README.md`、`docs/DETAIL.md`

- [ ] **Step 1: 版本**

`PLUGIN_VERSION = '0.19.0'`、`HOST_VERSION = '0.19.0'`。

- [ ] **Step 2: README**

把面板段落改成：

```markdown
- Client: `sidebar.panellist` entry + `main` panel, using the existing
  `ctx.remote.speech` calls. Plain-JS module factory, no build step. The console
  has three areas: **Features** (one test recording — which microphone it
  records from, the record button, both transcripts, and a single "where the
  text goes" choice), **Devices** (the system microphone and the optional remote
  microphone, each with its own recording key, mode and listening scope) and
  **Settings** (recognizer + language, one Traditional-output switch with the
  region picker and glossary, and the versions). Text goes through the Client
  locale service (`stt-hant`, Traditional Chinese + English); colours use
  `--dsw-alias-*` tokens only.
```

- [ ] **Step 3: DETAIL**

「測試台怎麼用」改成三區描述，補一節:

```markdown
## 為什麼是三區

面板答三個問題：**功能**（而家點錄、錄成點）、**設備**（用邊支麥克風、邊顆鍵）、
**設定**（用邊個模型、要唔要繁體）。同一件東西只有一個家：

- 錄音鍵住在它所屬的麥克風卡裡（系統麥克風、遙控器麥克風各一組）。
- 「按住說話」和「全域按鍵」是同一個鍵的屬性，不再是獨立開關。
- 「文字去邊」是一個三選一（草稿／前景視窗／剪貼簿）；舊的「複製」勾選框已摺入。
- `SenseVoice（繁體）` 不再是第二個模型：模型清單只有本機 SenseVoice，繁體由
  「繁體輸出」開關一併控制（同時切換 DSH 的預設 provider）。
- 「停止（錄音中）」獨立鍵仍在（收在「關於這幾顆鍵」），但不再是主畫面的一列。
```

- [ ] **Step 4: 檢查**

Run: `node --check client.js`
Run: `node --check index.js`
Run: `node --test --test-isolation=none test/client.test.js`
Expected: 全 PASS

- [ ] **Step 5: Commit**

```bash
"docs: 面板三區說明同版本 0.19.0" | Set-Content -Encoding utf8 .tmp-probe\commit.txt
git add README.md docs/DETAIL.md client.js index.js
git commit -F .tmp-probe\commit.txt
```

---

## 7. 驗收

1. `node --test --test-isolation=none test/client.test.js` 全綠；本機 `node --test` 全綠。
2. 開面板：
   - 三個分頁「功能／設備／設定」，上次選嘅分頁記住。
   - 功能區只有一個「文字去邊」控制；冇獨立「複製」勾選框。
   - 設備區兩張卡，各自帶一套錄音鍵；「按住說話」「全域」在系統麥克風卡內。
   - 設定區冇 `SenseVoice（繁體）` 列；「繁體輸出」開關同時改轉換同 DSH 預設 provider
     （除非用戶揀咗其他 provider）。
   - 頂部摘要四項都可撳跳轉：「輸出」去功能、「錄音鍵」去設備、「地區」去設定。
3. 舊 storage 兼容：`record.copy=1` → 剪貼簿；`tab=advanced` → 設定。
4. 遙控器流程（掃描→綁定→啟用→按住語音鍵→出字）喺設備區一張卡完成。

## 8. 風險

- **中間 commit 會紅**：Task 1–4 只改 state／字典，`output.mode`、`traditional.toggle` 的 UI 到 Task 5 才存在。如果想每個 commit 都全綠，就將 Task 1–5 合併成一個 commit（建議仍分開寫測試步驟）。
- **`sensevoice-hant` 隱藏後**，若用戶原本已經喺 DSH 設定揀咗它，模型清單唔會顯示「預設」徽章——由「DSH 內建麥克風：繁體」一行交代，避免完全冇提示。
- **`setTraditional` 會改 DSH `defaultProvider`**：只在本機 recognizer 上生效；雲端 provider 唔會被覆蓋。呢個係刻意的。
- **`recordingKeys.copyMode` 刪除**：舊值只喺 `readOutputMode()` 讀一次，之後寫入 `output.mode`；冇其他呼叫點。
