// dsh-stt-hant text injection helper (macOS).
//
// Runs as a short-lived child of the DSH host (never installed as an app). It
// types one finished transcript into whatever window currently has the focus, so
// a recording made in DSH lands in the editor, chat box, or terminal the user is
// actually looking at — the same contract as the Windows helper (textin.cs).
//
// Contract with the host: one JSON object on stdout, then exit.
//   {"ok":true,"method":"paste","clipboardRestored":true,"pasteMs":12.3,"restoreMs":7.8,"detail":"..."}
//   {"ok":false,"method":null,"clipboardRestored":true,"pasteMs":0,"restoreMs":0,"detail":"..."}
// Exit code 0 when ok is true, 1 otherwise, 2 for a usage error. stderr carries
// diagnostics only.
//
// Why the clipboard: synthetic key events can type Unicode directly, but one
// event per character is slow for a long sentence and some editors drop them.
// Pasting is one Cmd+V, so it wins when it works. The clipboard is snapshot and
// restored around it, because it belongs to the user: losing what they copied is
// not an acceptable side effect. If the snapshot write fails, "auto" falls back
// to typing the characters instead.
//
// Permissions: CGEventPost only reaches other applications when the process
// holds the Accessibility grant. macOS attributes that grant to the *responsible
// application* — DeepSeek Harness (the DSH host) — not to this binary, so the
// panel's instruction is "tick DeepSeek Harness in System Settings › Privacy &
// Security › Accessibility", exactly like the Input Monitoring grant the global
// key helper needs. Nothing is installed, launched at login, or signed.
//
// Two details that are easy to get wrong:
//   - The recording key may still be held (the remote's voice button is a bare
//     right Ctrl). Wait briefly for physical modifiers to come up before posting
//     Cmd+V, otherwise the target may read the chord as Ctrl+Cmd+V.
//   - The restore must wait until the target application has read the clipboard.
//     A paste is asynchronous: the text appears when Cmd+V lands, which is why
//     the default delay is 250 ms rather than "immediately after posting".
//
// Build: the host compiles this file with the in-box swiftc (Xcode Command Line
// Tools), pinning the module cache next to the binary. No Swift package, no
// signing, no AppKit bundle.
import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Foundation

// MARK: - output

private let stdoutHandle = FileHandle.standardOutput
private let stderrHandle = FileHandle.standardError

private func emit(_ line: String) {
    if let data = (line + "\n").data(using: .utf8) {
        stdoutHandle.write(data)
    }
}

private func logDiagnostic(_ text: String) {
    if let data = (text + "\n").data(using: .utf8) {
        stderrHandle.write(data)
    }
}

// MARK: - JSON

/// Escape one string for the one-line JSON answer.
private func jsonString(_ text: String) -> String {
    var out = ""
    out.reserveCapacity(text.count + 8)
    for scalar in text.unicodeScalars {
        switch scalar {
        case "\"": out += "\\\""
        case "\\": out += "\\\\"
        case "\n": out += "\\n"
        case "\r": out += "\\r"
        case "\t": out += "\\t"
        default:
            if scalar.value < 0x20 {
                out += String(format: "\\u%04x", scalar.value)
            } else {
                out.unicodeScalars.append(scalar)
            }
        }
    }
    return out
}

private struct Answer {
    var ok: Bool
    var method: String?
    var clipboardRestored: Bool
    var pasteMs: Double
    var restoreMs: Double
    var detail: String

    var json: String {
        let method = method.map { "\"\(jsonString($0))\"" } ?? "null"
        return "{\"ok\":\(ok ? "true" : "false")"
            + ",\"method\":\(method)"
            + ",\"clipboardRestored\":\(clipboardRestored ? "true" : "false")"
            + ",\"pasteMs\":\(String(format: "%.1f", pasteMs))"
            + ",\"restoreMs\":\(String(format: "%.1f", restoreMs))"
            + ",\"detail\":\"\(jsonString(detail))\"}"
    }
}

/// Milliseconds since an arbitrary fixed point, for the timing fields.
private func nowMs(_ since: DispatchTime) -> Double {
    Double(DispatchTime.now().uptimeNanoseconds - since.uptimeNanoseconds) / 1_000_000
}

private func sleepMs(_ ms: Int) {
    guard ms > 0 else { return }
    Thread.sleep(forTimeInterval: Double(ms) / 1000)
}

// MARK: - permissions

private struct Permissions {
    var trusted: Bool
    var canPost: Bool
    var secureInput: Bool

    var missingHelp: String {
        "要「輔助使用」權限才可以貼到其他程式：系統設定 › 隱私權與安全性 › 輔助使用，"
            + "勾選 DeepSeek Harness（小幫手是它的子程序，權限記在應用程式上）；授予後再試一次，不必重啟。"
    }
}

private func currentPermissions() -> Permissions {
    Permissions(
        trusted: AXIsProcessTrusted(),
        canPost: CGPreflightPostEventAccess(),
        // Carbon's secure-input flag: while it is on (a password field, some
        // terminals), the system drops synthetic keys before any app sees them.
        secureInput: IsSecureEventInputEnabled()
    )
}

// MARK: - clipboard

/// The clipboard as it was before we touched it: one entry per item, each with
/// its types and their data. Empty when the clipboard held nothing.
private struct ClipboardSnapshot {
    var items: [[(NSPasteboard.PasteboardType, Data)]]
    var hadContent: Bool { !items.isEmpty }
}

/// Snapshot bounded by size: an image clipboard is the user's problem, not ours,
/// so a very large one degrades to "we could not keep it" instead of a slow
/// process or a multi-hundred-megabyte buffer.
private let MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024
private let MAX_TYPE_BYTES = 4 * 1024 * 1024

private func snapshotPasteboard(_ pasteboard: NSPasteboard) -> ClipboardSnapshot {
    var items: [[(NSPasteboard.PasteboardType, Data)]] = []
    var total = 0
    for item in pasteboard.pasteboardItems ?? [] {
        var entry: [(NSPasteboard.PasteboardType, Data)] = []
        for type in item.types {
            guard let data = item.data(forType: type) else { continue }
            if data.count > MAX_TYPE_BYTES || total + data.count > MAX_SNAPSHOT_BYTES {
                logDiagnostic("clipboard: skipping type \(type.rawValue) (\(data.count) bytes)")
                continue
            }
            total += data.count
            entry.append((type, data))
        }
        if !entry.isEmpty { items.append(entry) }
    }
    return ClipboardSnapshot(items: items)
}

private func restorePasteboard(_ pasteboard: NSPasteboard, snapshot: ClipboardSnapshot) {
    pasteboard.clearContents()
    guard snapshot.hadContent else { return }
    var restored: [NSPasteboardItem] = []
    for entry in snapshot.items {
        let item = NSPasteboardItem()
        for (type, data) in entry {
            item.setData(data, forType: type)
        }
        restored.append(item)
    }
    pasteboard.writeObjects(restored)
}

/// Put the text on the clipboard; returns the change count when it took, so a
/// restore can tell whether somebody copied something new in the meantime.
private func writePasteboard(_ pasteboard: NSPasteboard, text: String) -> Int? {
    pasteboard.clearContents()
    let wrote = pasteboard.setString(text, forType: .string)
    guard wrote else { return nil }
    // Read back: a pasteboard that silently drops the string would paste the
    // user's previous clipboard content instead of the transcript.
    guard pasteboard.string(forType: .string) == text else { return nil }
    return pasteboard.changeCount
}

// MARK: - key events

/// Wait (briefly) for physically held modifiers to come up. The remote's voice
/// button is a bare right Ctrl, and a recording key can be a modifier too; a
/// chord posted while Ctrl is physically down may be read as Ctrl+Cmd+V.
private func waitForModifiersReleased(timeoutMs: Int = 400) {
    let source = CGEventSource(stateID: .combinedSessionState)
    let deadline = Date().addingTimeInterval(Double(timeoutMs) / 1000)
    while Date() < deadline {
        let flags = CGEventSource.flagsState(.combinedSessionState)
        let held: CGEventFlags = [.maskControl, .maskAlternate, .maskShift, .maskCommand]
        if flags.intersection(held).isEmpty { return }
        _ = source
        sleepMs(15)
    }
}

/// Post one Cmd+V. Returns false when the OS says synthetic events are not
/// allowed, which is the one failure we can detect before posting.
private func postCommandV() -> Bool {
    guard CGPreflightPostEventAccess() else { return false }
    let source = CGEventSource(stateID: .hidSystemState)
    let keyCodeV = CGKeyCode(kVK_ANSI_V) // 9
    guard let down = CGEvent(keyboardEventSource: source, virtualKey: keyCodeV, keyDown: true),
          let up = CGEvent(keyboardEventSource: source, virtualKey: keyCodeV, keyDown: false) else {
        return false
    }
    down.flags = .maskCommand
    up.flags = .maskCommand
    down.post(tap: .cghidEventTap)
    sleepMs(12)
    up.post(tap: .cghidEventTap)
    return true
}

/// Type the text as Unicode key events, no clipboard involved. Chunks stay under
/// 20 UTF-16 units and never split a surrogate pair: some editors truncate or
/// garble long unicode strings on a single event.
private func typeUnicode(_ text: String) -> Int {
    guard CGPreflightPostEventAccess() else { return 0 }
    let source = CGEventSource(stateID: .hidSystemState)
    var typed = 0
    var chunk: [UniChar] = []
    chunk.reserveCapacity(20)

    func flush() {
        guard !chunk.isEmpty else { return }
        var units = chunk
        if let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true) {
            down.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
            down.post(tap: .cghidEventTap)
        }
        if let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false) {
            up.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
            up.post(tap: .cghidEventTap)
        }
        typed += units.count
        chunk.removeAll(keepingCapacity: true)
        sleepMs(2)
    }

    for character in text {
        let units = Array(String(character).utf16)
        if chunk.count + units.count > 20 { flush() }
        chunk.append(contentsOf: units)
    }
    flush()
    return typed
}

// MARK: - injection

private func inject(text: String, mode: String, restoreDelayMs: Int) -> Answer {
    guard !text.isEmpty else {
        return Answer(ok: false, method: nil, clipboardRestored: true, pasteMs: 0, restoreMs: 0,
                      detail: "文字為空，未注入")
    }

    let permissions = currentPermissions()
    guard permissions.trusted && permissions.canPost else {
        return Answer(ok: false, method: nil, clipboardRestored: true, pasteMs: 0, restoreMs: 0,
                      detail: permissions.missingHelp)
    }
    if permissions.secureInput {
        return Answer(ok: false, method: nil, clipboardRestored: true, pasteMs: 0, restoreMs: 0,
                      detail: "前景程式開了「安全輸入」（密碼欄位或終端機），系統會丟棄合成按鍵；"
                          + "請先把游標放到普通文字欄位再試。")
    }

    if mode == "type" {
        waitForModifiersReleased()
        let started = DispatchTime.now()
        let typed = typeUnicode(text)
        let elapsed = nowMs(started)
        return Answer(ok: typed > 0, method: "type", clipboardRestored: true,
                      pasteMs: elapsed, restoreMs: 0,
                      detail: "逐字輸入 \(typed) 個字元")
    }

    let pasteboard = NSPasteboard.general
    let snapshot = snapshotPasteboard(pasteboard)
    guard let changeCount = writePasteboard(pasteboard, text: text) else {
        guard mode == "paste" else {
            waitForModifiersReleased()
            let started = DispatchTime.now()
            let typed = typeUnicode(text)
            return Answer(ok: typed > 0, method: "type", clipboardRestored: true,
                          pasteMs: nowMs(started), restoreMs: 0,
                          detail: "剪貼簿寫入失敗後逐字輸入 \(typed) 個字元")
        }
        return Answer(ok: false, method: "paste", clipboardRestored: true, pasteMs: 0, restoreMs: 0,
                      detail: "寫入剪貼簿失敗（可能被其他程式占用）")
    }

    // The target reads the pasteboard when it handles Cmd+V, so the write has to
    // settle before the keystroke and the restore has to wait after it.
    sleepMs(20)
    waitForModifiersReleased()
    let pasting = DispatchTime.now()
    let posted = postCommandV()
    let pasteMs = nowMs(pasting)
    sleepMs(restoreDelayMs)

    let restoring = DispatchTime.now()
    var restored = true
    if pasteboard.changeCount == changeCount {
        restorePasteboard(pasteboard, snapshot: snapshot)
        restored = pasteboard.changeCount > changeCount
    } else {
        // Somebody copied something new during our window; their content wins.
        restored = false
    }
    let restoreMs = nowMs(restoring)

    if !posted && mode == "auto" {
        waitForModifiersReleased()
        let typed = typeUnicode(text)
        return Answer(ok: typed > 0, method: "type", clipboardRestored: restored,
                      pasteMs: pasteMs, restoreMs: restoreMs,
                      detail: "貼上失敗後逐字輸入 \(typed) 個字元")
    }

    let detail: String
    if !posted {
        detail = "CGEventPost 送不出 Cmd+V（沒有『輔助使用』權限或目標不接收合成輸入）"
    } else if snapshot.hadContent {
        detail = restored ? "剪貼簿貼上（剪貼簿已還原）" : "剪貼簿貼上（剪貼簿未能還原：期間有新的複製）"
    } else {
        detail = "剪貼簿貼上（原本無內容）"
    }
    return Answer(ok: posted, method: "paste", clipboardRestored: restored,
                  pasteMs: pasteMs, restoreMs: restoreMs, detail: detail)
}

// MARK: - diagnostics

/// Backup → write → read → restore, reporting each step. Types nothing, so a
/// machine can be checked without touching whatever window has the focus.
private func clipboardTest() -> Int32 {
    let pasteboard = NSPasteboard.general
    let snapshot = snapshotPasteboard(pasteboard)
    let marker = "dsh-stt-hant 剪貼簿測試 ✓ 123"
    let changeCount = writePasteboard(pasteboard, text: marker)
    let written = changeCount != nil
    let matched = written && pasteboard.string(forType: .string) == marker
    var restoredOk = false
    if written {
        restorePasteboard(pasteboard, snapshot: snapshot)
        let after = pasteboard.string(forType: .string)
        let expected = snapshot.items.first?.first(where: { $0.0 == .string })?.1
        if let expected, let text = String(data: expected, encoding: .utf8) {
            restoredOk = after == text
        } else {
            restoredOk = after == nil || snapshot.hadContent
        }
    }
    let permissions = currentPermissions()
    let json = "{\"ok\":\(written && matched && restoredOk ? "true" : "false")"
        + ",\"written\":\(written ? "true" : "false")"
        + ",\"matched\":\(matched ? "true" : "false")"
        + ",\"hadOriginal\":\(snapshot.hadContent ? "true" : "false")"
        + ",\"restored\":\(restoredOk ? "true" : "false")"
        + ",\"trusted\":\(permissions.trusted ? "true" : "false")"
        + ",\"canPost\":\(permissions.canPost ? "true" : "false")"
        + ",\"secureInput\":\(permissions.secureInput ? "true" : "false")}"
    emit(json)
    return written && matched && restoredOk ? 0 : 1
}

/// Report what the Accessibility path looks like without touching anything.
private func permissionProbe() -> Int32 {
    let permissions = currentPermissions()
    let json = "{\"ok\":true,\"trusted\":\(permissions.trusted ? "true" : "false")"
        + ",\"canPost\":\(permissions.canPost ? "true" : "false")"
        + ",\"secureInput\":\(permissions.secureInput ? "true" : "false")"
        + ",\"detail\":\"\(jsonString(permissions.trusted && permissions.canPost ? "" : permissions.missingHelp))\"}"
    emit(json)
    return 0
}

// MARK: - entry point

private func parseInteger(_ value: String, fallback: Int) -> Int {
    Int(value.trimmingCharacters(in: .whitespaces)) ?? fallback
}

private func run(_ arguments: [String]) -> Int32 {
    var textFile: String?
    var mode = "auto"
    var restoreDelayMs = 250

    var index = 0
    while index < arguments.count {
        let argument = arguments[index]
        switch argument {
        case "--text-file" where index + 1 < arguments.count:
            index += 1
            textFile = arguments[index]
        case "--mode" where index + 1 < arguments.count:
            index += 1
            mode = arguments[index]
        case "--restore-delay" where index + 1 < arguments.count:
            index += 1
            restoreDelayMs = max(0, parseInteger(arguments[index], fallback: 250))
        case "--version":
            emit("{\"ok\":true,\"version\":\"textin-mac-1\"}")
            return 0
        case "--permission":
            return permissionProbe()
        case "--clipboard-test":
            return clipboardTest()
        case "--help":
            logDiagnostic("textin --text-file <path> [--mode auto|paste|type] [--restore-delay ms]"
                + "\n        [--permission] [--clipboard-test] [--version]")
            return 0
        default:
            logDiagnostic("textin: unknown argument \(argument)")
            emit(Answer(ok: false, method: nil, clipboardRestored: true, pasteMs: 0, restoreMs: 0,
                        detail: "未知的參數：\(argument)").json)
            return 2
        }
        index += 1
    }

    guard let textFile else {
        emit(Answer(ok: false, method: nil, clipboardRestored: true, pasteMs: 0, restoreMs: 0,
                    detail: "缺少 --text-file").json)
        return 2
    }
    guard mode == "auto" || mode == "paste" || mode == "type" else {
        emit(Answer(ok: false, method: nil, clipboardRestored: true, pasteMs: 0, restoreMs: 0,
                    detail: "未知的 mode：\(mode)").json)
        return 2
    }

    let text: String
    do {
        text = try String(contentsOfFile: textFile, encoding: .utf8)
    } catch {
        emit(Answer(ok: false, method: nil, clipboardRestored: true, pasteMs: 0, restoreMs: 0,
                    detail: "讀不到文字檔：\(error.localizedDescription)").json)
        return 2
    }

    let answer = inject(text: text, mode: mode, restoreDelayMs: restoreDelayMs)
    emit(answer.json)
    return answer.ok ? 0 : 1
}

exit(run(Array(CommandLine.arguments.dropFirst())))
