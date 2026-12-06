// dsh-stt-hant global keyboard helper (macOS).
//
// Why this exists: the recording keys are bound in the page, so they only fire
// while the DSH window has focus. This helper installs a *listen-only* event tap
// for the user session, which sees a key press no matter which app is in front —
// including the Bluetooth remote, which macOS treats as an ordinary keyboard.
// A listen-only tap never modifies or swallows an event, so typing elsewhere is
// unaffected.
//
// Privacy: macOS only delivers keyboard events to a tap that holds the Input
// Monitoring permission, and a tap is an all-or-nothing subscription. This
// helper therefore filters *inside itself*: only the key codes the page asked
// for are ever written to stdout, so the DSH process never receives the rest of
// the keyboard. Nothing is written to disk or to the network.
//
// Protocol (stdout, one JSON object per line) — identical to the Windows helper:
//   {"t":"ready","version":1,"platform":"darwin","mode":"tap","devices":[]}
//   {"t":"bound","mode":"tap","keys":[{"id":"toggle","vk":100}],"failed":[]}
//   {"t":"key","down":true,"vk":100,"scan":0,"e0":false,"repeat":false,
//    "shift":false,"ctrl":false,"alt":false,"meta":false,"dev":"tap"}
//   {"t":"error","detail":"..."}
// stdin, one command per line: "clear", "bind <slot> <keycode>",
// "watch <slot> <keycode>", "commit". EOF means "shut down" (same convention as
// the ATVV helper).
//
// `vk` carries a Carbon virtual key code (HIToolbox Events.h), not a Windows
// virtual-key code: the host's key map is platform-aware (lib/key-map.js), so
// the wire field keeps its name and changes its meaning, exactly like the key
// map does.
//
// The tap reports both edges for every key, watched or not, so "hold to talk"
// works for the remote's lone modifier without a special case.
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Foundation

// MARK: - output

/// One JSON line to the host. stdout is the protocol channel: nothing else may
/// be written there, so diagnostics go to stderr.
private let stdoutHandle = FileHandle.standardOutput
private let stderrHandle = FileHandle.standardError
private let outLock = NSLock()

private func emit(_ line: String) {
    outLock.lock()
    defer { outLock.unlock() }
    if let data = (line + "\n").data(using: .utf8) {
        stdoutHandle.write(data)
    }
}

private func logError(_ text: String) {
    outLock.lock()
    defer { outLock.unlock() }
    if let data = (text + "\n").data(using: .utf8) {
        stderrHandle.write(data)
    }
}

/// The C# helper's escaping: quotes and backslashes are escaped, control
/// characters become spaces. The wire is line-delimited JSON without a library.
private func escape(_ value: String) -> String {
    var out = String()
    out.reserveCapacity(value.count + 8)
    for character in value.unicodeScalars {
        switch character {
        case "\"": out += "\\\""
        case "\\": out += "\\\\"
        default:
            if character.value < 0x20 { out += " " } else { out.unicodeScalars.append(character) }
        }
    }
    return out
}

// MARK: - shared state

/// Key codes the page asked for. Written by the stdin reader, read by the tap
/// callback on the run-loop thread, so every access takes the lock.
private let stateLock = NSLock()
private var wantedCodes = Set<Int64>()
private var slotByCode = [Int64: String]()
private var tapPort: CFMachPort?
private var permissionAsked = false
private var readyEmitted = false
private var lastModifierDown = [Int64: Bool]()
private var lastError = ""

/// Device-dependent modifier bits carried in `CGEventFlags`. These distinguish
/// left from right, which is what makes the remote's right Ctrl its own key.
private enum DeviceBit {
    static let leftControl: UInt64 = 0x0000_0001
    static let leftShift: UInt64 = 0x0000_0002
    static let rightShift: UInt64 = 0x0000_0004
    static let leftCommand: UInt64 = 0x0000_0008
    static let rightCommand: UInt64 = 0x0000_0010
    static let leftOption: UInt64 = 0x0000_0020
    static let rightOption: UInt64 = 0x0000_0040
    static let rightControl: UInt64 = 0x0000_2000
    static let capsLock: UInt64 = 0x0001_0000
}

/// The side-independent bit the same modifier sets. Real hardware sets both the
/// device bit and this one; a synthetic or remapped event may set only this, so
/// "is it down" accepts either.
private func genericMask(for code: Int64) -> CGEventFlags? {
    switch code {
    case Int64(kVK_Command), Int64(kVK_RightCommand): return .maskCommand
    case Int64(kVK_Shift), Int64(kVK_RightShift): return .maskShift
    case Int64(kVK_Option), Int64(kVK_RightOption): return .maskAlternate
    case Int64(kVK_Control), Int64(kVK_RightControl): return .maskControl
    case Int64(kVK_CapsLock): return .maskAlphaShift
    default: return nil
    }
}

/// The device bit one modifier key code toggles, or nil for an ordinary key.
private func deviceBit(for code: Int64) -> UInt64? {
    switch code {
    case Int64(kVK_Command): return DeviceBit.leftCommand
    case Int64(kVK_RightCommand): return DeviceBit.rightCommand
    case Int64(kVK_Shift): return DeviceBit.leftShift
    case Int64(kVK_RightShift): return DeviceBit.rightShift
    case Int64(kVK_Option): return DeviceBit.leftOption
    case Int64(kVK_RightOption): return DeviceBit.rightOption
    case Int64(kVK_Control): return DeviceBit.leftControl
    case Int64(kVK_RightControl): return DeviceBit.rightControl
    case Int64(kVK_CapsLock): return DeviceBit.capsLock
    default: return nil
    }
}

/// True when this key code is one the page wants to hear about.
private func isWanted(_ code: Int64) -> Bool {
    stateLock.lock()
    defer { stateLock.unlock() }
    return wantedCodes.contains(code)
}

// MARK: - event tap

private let tapCallback: CGEventTapCallBack = { _, type, event, _ in
    // macOS disables a tap that takes too long (or on demand). Re-arm it: the
    // user has already granted the permission, this is not a failure.
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
        stateLock.lock()
        let port = tapPort
        stateLock.unlock()
        if let port { CGEvent.tapEnable(tap: port, enable: true) }
        return Unmanaged.passUnretained(event)
    }

    let code = event.getIntegerValueField(.keyboardEventKeycode)
    guard isWanted(code) else { return Unmanaged.passUnretained(event) }

    let flags = event.flags
    var down: Bool
    var repeat_ = false

    switch type {
    case .keyDown:
        down = true
        repeat_ = event.getIntegerValueField(.keyboardEventAutorepeat) != 0
    case .keyUp:
        down = false
    case .flagsChanged:
        // A modifier reports only that "modifier state changed"; the specific
        // key's own bit says whether it is now down.
        guard let bit = deviceBit(for: code), let generic = genericMask(for: code) else {
            return Unmanaged.passUnretained(event)
        }
        down = (flags.rawValue & bit) != 0 || flags.contains(generic)
        stateLock.lock()
        let before = lastModifierDown[code]
        lastModifierDown[code] = down
        stateLock.unlock()
        if before == down { return Unmanaged.passUnretained(event) }
    default:
        return Unmanaged.passUnretained(event)
    }

    let shift = flags.contains(.maskShift)
    let ctrl = flags.contains(.maskControl)
    let alt = flags.contains(.maskAlternate)
    let meta = flags.contains(.maskCommand)
    let line = "{\"t\":\"key\",\"down\":\(down ? "true" : "false")"
        + ",\"vk\":\(code)"
        + ",\"scan\":0,\"e0\":false"
        + ",\"repeat\":\(repeat_ ? "true" : "false")"
        + ",\"shift\":\(shift ? "true" : "false")"
        + ",\"ctrl\":\(ctrl ? "true" : "false")"
        + ",\"alt\":\(alt ? "true" : "false")"
        + ",\"meta\":\(meta ? "true" : "false")"
        + ",\"dev\":\"tap\"}"
    emit(line)
    return Unmanaged.passUnretained(event)
}

/// Install the tap for the current user session. Returns false when macOS
/// refuses (the permission is missing or was revoked while running).
private func startTap() -> Bool {
    let mask = (1 << CGEventType.keyDown.rawValue)
        | (1 << CGEventType.keyUp.rawValue)
        | (1 << CGEventType.flagsChanged.rawValue)
    guard let port = CGEvent.tapCreate(
        tap: .cgSessionEventTap,
        place: .headInsertEventTap,
        options: .listenOnly,
        eventsOfInterest: CGEventMask(mask),
        callback: tapCallback,
        userInfo: nil
    ) else { return false }

    let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, port, 0)
    CFRunLoopAddSource(CFRunLoopGetCurrent(), source, .commonModes)
    CGEvent.tapEnable(tap: port, enable: true)
    stateLock.lock()
    tapPort = port
    stateLock.unlock()
    return true
}

private func emitReady() {
    stateLock.lock()
    let already = readyEmitted
    readyEmitted = true
    stateLock.unlock()
    if already { return }
    emit("{\"t\":\"ready\",\"version\":1,\"platform\":\"darwin\",\"mode\":\"tap\",\"devices\":[]}")
}

private func emitError(_ detail: String) {
    // The retry loop runs every two seconds while the permission is missing;
    // repeating the same sentence would only flood the host's log.
    stateLock.lock()
    let repeated = lastError == detail
    lastError = detail
    stateLock.unlock()
    if repeated { return }
    emit("{\"t\":\"error\",\"detail\":\"\(escape(detail))\"}")
}

/// Try to get the tap up. When the permission is missing the helper stays alive
/// and retries, so the moment the user grants Input Monitoring the feature
/// starts without a restart — and the panel keeps the instructions until then.
private func attemptStart() {
    if !CGPreflightListenEventAccess() {
        if !permissionAsked {
            permissionAsked = true
            emitError(
                "macOS 要「輸入監控」權限才能在其他視窗接收錄音鍵："
                + "系統設定 › 隱私權與安全性 › 輸入監控，勾選 DeepSeek Harness。"
                + "授權後回來再按一次「重試」（有時要重啟 DSH）。"
            )
            // Ask once. When the user already denied, macOS does not prompt
            // again; the settings path above is the remedy.
            _ = CGRequestListenEventAccess()
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { attemptStart() }
        return
    }
    if startTap() {
        stateLock.lock()
        lastError = ""
        stateLock.unlock()
        emitReady()
        return
    }
    emitError("無法建立鍵盤監聽（輸入監控權限被拒或已被撤銷），請在系統設定 › 隱私權與安全性 › 輸入監控重新勾選。")
    DispatchQueue.main.asyncAfter(deadline: .now() + 2) { attemptStart() }
}

// MARK: - stdin commands

private func handleCommand(_ rawLine: String) {
    let parts = rawLine.split(whereSeparator: { $0 == " " || $0 == "\t" }).map(String.init)
    guard let command = parts.first else { return }
    switch command {
    case "clear":
        stateLock.lock()
        wantedCodes.removeAll()
        slotByCode.removeAll()
        lastModifierDown.removeAll()
        stateLock.unlock()
    case "bind", "watch":
        guard parts.count >= 3, let code = Int64(parts[2]) else { return }
        let slot = parts[1]
        stateLock.lock()
        wantedCodes.insert(code)
        if slotByCode[code] == nil { slotByCode[code] = slot }
        stateLock.unlock()
    case "commit":
        emitBound()
    default:
        return
    }
}

private func emitBound() {
    stateLock.lock()
    let entries = slotByCode.sorted { $0.key < $1.key }
    stateLock.unlock()
    var json = "{\"t\":\"bound\",\"mode\":\"tap\",\"keys\":["
    var first = true
    for (code, slot) in entries {
        if !first { json += "," }
        first = false
        json += "{\"id\":\"\(escape(slot))\",\"vk\":\(code)}"
    }
    json += "],\"failed\":[]}"
    emit(json)
}

private func readCommands() {
    while let line = readLine(strippingNewline: true) {
        handleCommand(line)
    }
    // stdin EOF is the host's normal shutdown signal.
    exit(0)
}

// MARK: - main

signal(SIGTERM) { _ in exit(0) }
signal(SIGINT) { _ in exit(0) }

DispatchQueue.global(qos: .userInitiated).async {
    readCommands()
}

emit("{\"t\":\"starting\",\"version\":1,\"platform\":\"darwin\"}")
DispatchQueue.main.async {
    attemptStart()
}
CFRunLoopRun()
