/**
 * dsh-stt-hant — Windows text injection helper.
 *
 * Runs as a short-lived child of the DSH host (never installed as an app). It
 * types one finished transcript into whatever window currently has the focus, so
 * a recording made in DSH lands in the editor, chat box, or terminal the user is
 * actually looking at — the same contract as a system dictation tool.
 *
 * Contract with the host: one JSON object on stdout, then exit.
 *   {"ok":true,"method":"paste","clipboardRestored":true,"pasteMs":12.3,"restoreMs":7.8,"detail":"..."}
 *   {"ok":false,"method":null,"clipboardRestored":true,"pasteMs":0,"restoreMs":0,"detail":"..."}
 * Exit code 0 when ok is true, 1 otherwise. stderr carries diagnostics only.
 *
 * Why the clipboard: SendInput can type Unicode directly, but one key event per
 * UTF-16 unit is slow for a long sentence and some applications drop events.
 * Pasting is one Ctrl+V, so it wins when it works. The clipboard is therefore
 * backed up before and restored after, because it belongs to the user: losing
 * what they copied is not an acceptable side effect. When the clipboard cannot
 * be written (another program holds it) the helper falls back to Unicode typing.
 *
 * Two details that are easy to get wrong:
 *   - The recording key may still be held (the remote's key is Right Ctrl), so
 *     every modifier is released before Ctrl+V; otherwise the target receives
 *     Ctrl(+Ctrl)+V.
 *   - The restore must wait until the target application has read the clipboard.
 *     That delay is invisible to the user: the text appears when Ctrl+V lands.
 *
 * Build: the host compiles this file with the in-box C# compiler (csc.exe, C# 5).
 * No Visual Studio, no WinRT metadata, no extra references are needed.
 */

using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static class TextIn
{
    // ───────────────────────────── Win32 interop ─────────────────────────────

    internal const uint CF_UNICODETEXT = 13;
    internal const uint GMEM_MOVEABLE = 0x0002;

    internal const uint INPUT_KEYBOARD = 1;
    internal const uint KEYEVENTF_KEYUP = 0x0002;
    internal const uint KEYEVENTF_UNICODE = 0x0004;

    internal const ushort VK_CONTROL = 0x11;
    internal const ushort VK_SHIFT = 0x10;
    internal const ushort VK_MENU = 0x12;
    internal const ushort VK_V = 0x56;
    internal const ushort VK_LCONTROL = 0xA2;
    internal const ushort VK_RCONTROL = 0xA3;
    internal const ushort VK_LSHIFT = 0xA0;
    internal const ushort VK_RSHIFT = 0xA1;
    internal const ushort VK_LMENU = 0xA4;
    internal const ushort VK_RMENU = 0xA5;
    internal const ushort VK_LWIN = 0x5B;
    internal const ushort VK_RWIN = 0x5C;

    [StructLayout(LayoutKind.Sequential)]
    internal struct MOUSEINPUT
    {
        internal int dx;
        internal int dy;
        internal uint mouseData;
        internal uint dwFlags;
        internal uint time;
        internal IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct KEYBDINPUT
    {
        internal ushort wVk;
        internal ushort wScan;
        internal uint dwFlags;
        internal uint time;
        internal IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct HARDWAREINPUT
    {
        internal uint uMsg;
        internal ushort wParamL;
        internal ushort wParamH;
    }

    [StructLayout(LayoutKind.Explicit)]
    internal struct InputUnion
    {
        [FieldOffset(0)] internal MOUSEINPUT mi;
        [FieldOffset(0)] internal KEYBDINPUT ki;
        [FieldOffset(0)] internal HARDWAREINPUT hi;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct INPUT
    {
        internal uint type;
        internal InputUnion u;
    }

    [DllImport("user32.dll", SetLastError = true)]
    internal static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [DllImport("user32.dll", SetLastError = true)]
    internal static extern bool OpenClipboard(IntPtr hWndNewOwner);

    [DllImport("user32.dll", SetLastError = true)]
    internal static extern bool CloseClipboard();

    [DllImport("user32.dll", SetLastError = true)]
    internal static extern bool EmptyClipboard();

    [DllImport("user32.dll", SetLastError = true)]
    internal static extern IntPtr GetClipboardData(uint uFormat);

    [DllImport("user32.dll", SetLastError = true)]
    internal static extern IntPtr SetClipboardData(uint uFormat, IntPtr hMem);

    [DllImport("user32.dll")]
    internal static extern bool IsClipboardFormatAvailable(uint format);

    [DllImport("kernel32.dll", SetLastError = true)]
    internal static extern IntPtr GlobalAlloc(uint uFlags, UIntPtr dwBytes);

    [DllImport("kernel32.dll", SetLastError = true)]
    internal static extern IntPtr GlobalLock(IntPtr hMem);

    [DllImport("kernel32.dll", SetLastError = true)]
    internal static extern bool GlobalUnlock(IntPtr hMem);

    [DllImport("kernel32.dll", SetLastError = true)]
    internal static extern IntPtr GlobalFree(IntPtr hMem);

    // ───────────────────────────── clipboard ─────────────────────────────

    /** The clipboard is a global resource another program may hold; retry briefly. */
    internal static bool OpenClipboardWithRetry()
    {
        for (int attempt = 0; attempt < 10; attempt++)
        {
            if (OpenClipboard(IntPtr.Zero)) return true;
            Thread.Sleep(30);
        }
        return false;
    }

    /** Current clipboard text, or null when it holds no text (image, empty). */
    internal static string GetClipboardText()
    {
        if (!IsClipboardFormatAvailable(CF_UNICODETEXT)) return null;
        if (!OpenClipboardWithRetry()) return null;
        try
        {
            IntPtr handle = GetClipboardData(CF_UNICODETEXT);
            if (handle == IntPtr.Zero) return null;
            IntPtr pointer = GlobalLock(handle);
            if (pointer == IntPtr.Zero) return null;
            try
            {
                return Marshal.PtrToStringUni(pointer);
            }
            finally
            {
                GlobalUnlock(handle);
            }
        }
        finally
        {
            CloseClipboard();
        }
    }

    internal static bool SetClipboardText(string text)
    {
        if (!OpenClipboardWithRetry()) return false;
        try
        {
            EmptyClipboard();
            byte[] bytes = Encoding.Unicode.GetBytes(text + "\0");
            IntPtr handle = GlobalAlloc(GMEM_MOVEABLE, new UIntPtr((uint)bytes.Length));
            if (handle == IntPtr.Zero) return false;
            IntPtr pointer = GlobalLock(handle);
            if (pointer == IntPtr.Zero)
            {
                GlobalFree(handle);
                return false;
            }
            try
            {
                Marshal.Copy(bytes, 0, pointer, bytes.Length);
            }
            finally
            {
                GlobalUnlock(handle);
            }
            if (SetClipboardData(CF_UNICODETEXT, handle) == IntPtr.Zero)
            {
                GlobalFree(handle);
                return false;
            }
            // On success the system owns the handle; never free it here.
            return true;
        }
        finally
        {
            CloseClipboard();
        }
    }

    /** Put the clipboard back exactly as it was before the injection. */
    internal static bool RestoreClipboard(string backup)
    {
        if (backup != null) return SetClipboardText(backup);
        if (!OpenClipboardWithRetry()) return false;
        try
        {
            return EmptyClipboard();
        }
        finally
        {
            CloseClipboard();
        }
    }

    // ───────────────────────────── keyboard ─────────────────────────────

    internal static INPUT KeyEvent(ushort vk, ushort scan, uint flags)
    {
        INPUT input = new INPUT();
        input.type = INPUT_KEYBOARD;
        input.u.ki.wVk = vk;
        input.u.ki.wScan = scan;
        input.u.ki.dwFlags = flags;
        input.u.ki.time = 0;
        input.u.ki.dwExtraInfo = IntPtr.Zero;
        return input;
    }

    internal static uint Send(INPUT[] events)
    {
        if (events.Length == 0) return 0;
        return SendInput((uint)events.Length, events, Marshal.SizeOf(typeof(INPUT)));
    }

    /**
     * Release every modifier. The recording key itself may be a modifier (the
     * remote sends Right Ctrl), and a held modifier would corrupt Ctrl+V.
     * Sending key-up for a key that is already up is harmless.
     */
    internal static void ReleaseModifiers()
    {
        ushort[] modifiers = new ushort[]
        {
            VK_LCONTROL, VK_RCONTROL, VK_LSHIFT, VK_RSHIFT, VK_LMENU, VK_RMENU, VK_LWIN, VK_RWIN,
        };
        INPUT[] events = new INPUT[modifiers.Length];
        for (int i = 0; i < modifiers.Length; i++)
        {
            events[i] = KeyEvent(modifiers[i], 0, KEYEVENTF_KEYUP);
        }
        Send(events);
    }

    internal static bool SendCtrlV()
    {
        INPUT[] events = new INPUT[]
        {
            KeyEvent(VK_CONTROL, 0, 0),
            KeyEvent(VK_V, 0, 0),
            KeyEvent(VK_V, 0, KEYEVENTF_KEYUP),
            KeyEvent(VK_CONTROL, 0, KEYEVENTF_KEYUP),
        };
        return Send(events) == (uint)events.Length;
    }

    /**
     * Type text as Unicode key events. Chinese characters have no virtual-key
     * code, so this is the only way to type them without the clipboard, and it
     * is independent of the user's keyboard layout. Characters outside the BMP
     * are already UTF-16 surrogate pairs, which is what SendInput expects.
     */
    internal static int TypeUnicode(string text)
    {
        byte[] units = Encoding.Unicode.GetBytes(text);
        int count = units.Length / 2;
        if (count == 0) return 0;
        INPUT[] events = new INPUT[count * 2];
        for (int i = 0; i < count; i++)
        {
            ushort scan = (ushort)(units[i * 2] | (units[i * 2 + 1] << 8));
            events[i * 2] = KeyEvent(0, scan, KEYEVENTF_UNICODE);
            events[i * 2 + 1] = KeyEvent(0, scan, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP);
        }
        Send(events);
        return count;
    }

    // ───────────────────────────── injection ─────────────────────────────

    internal static string Escape(string text)
    {
        if (text == null) return "null";
        StringBuilder builder = new StringBuilder(text.Length + 8);
        for (int i = 0; i < text.Length; i++)
        {
            char c = text[i];
            if (c == '"' || c == '\\') builder.Append('\\').Append(c);
            else if (c == '\n') builder.Append("\\n");
            else if (c == '\r') builder.Append("\\r");
            else if (c == '\t') builder.Append("\\t");
            else if (c < ' ') builder.Append("\\u").Append(((int)c).ToString("x4"));
            else builder.Append(c);
        }
        return builder.ToString();
    }

    internal static string Result(bool ok, string method, bool restored, double pasteMs,
        double restoreMs, string detail)
    {
        return "{\"ok\":" + (ok ? "true" : "false")
            + ",\"method\":" + (method == null ? "null" : "\"" + Escape(method) + "\"")
            + ",\"clipboardRestored\":" + (restored ? "true" : "false")
            + ",\"pasteMs\":" + pasteMs.ToString("0.0", System.Globalization.CultureInfo.InvariantCulture)
            + ",\"restoreMs\":" + restoreMs.ToString("0.0", System.Globalization.CultureInfo.InvariantCulture)
            + ",\"detail\":\"" + Escape(detail) + "\"}";
    }

    internal static int Inject(string text, string mode, int restoreDelayMs, out string json)
    {
        if (text.Length == 0)
        {
            json = Result(false, null, true, 0, 0, "文字為空，未注入");
            return 1;
        }

        if (mode == "type")
        {
            ReleaseModifiers();
            Thread.Sleep(20);
            Stopwatch typing = Stopwatch.StartNew();
            int typed = TypeUnicode(text);
            typing.Stop();
            json = Result(typed > 0, "type", true, typing.Elapsed.TotalMilliseconds, 0,
                "逐字輸入 " + typed + " 個字元");
            return typed > 0 ? 0 : 1;
        }

        string backup = GetClipboardText();
        bool hadBackup = backup != null;
        if (!SetClipboardText(text))
        {
            if (mode == "paste")
            {
                json = Result(false, "paste", true, 0, 0, "寫入剪貼簿失敗（可能被其他程式獨占）");
                return 1;
            }
            ReleaseModifiers();
            Thread.Sleep(20);
            Stopwatch typing = Stopwatch.StartNew();
            int typed = TypeUnicode(text);
            typing.Stop();
            json = Result(typed > 0, "type", true, typing.Elapsed.TotalMilliseconds, 0,
                "剪貼簿寫入失敗後逐字輸入 " + typed + " 個字元");
            return typed > 0 ? 0 : 1;
        }

        ReleaseModifiers();
        Thread.Sleep(20);
        Stopwatch pasting = Stopwatch.StartNew();
        bool pasted = SendCtrlV();
        pasting.Stop();
        // The target reads the clipboard when it processes Ctrl+V; restoring too
        // early would paste the user's old text instead.
        Thread.Sleep(restoreDelayMs < 0 ? 0 : restoreDelayMs);

        Stopwatch restoring = Stopwatch.StartNew();
        bool restored = RestoreClipboard(hadBackup ? backup : null);
        restoring.Stop();

        if (!pasted && mode == "auto")
        {
            ReleaseModifiers();
            Thread.Sleep(20);
            Stopwatch typing = Stopwatch.StartNew();
            int typed = TypeUnicode(text);
            typing.Stop();
            json = Result(typed > 0, "type", restored, pasting.Elapsed.TotalMilliseconds,
                restoring.Elapsed.TotalMilliseconds,
                "貼上失敗後逐字輸入 " + typed + " 個字元");
            return typed > 0 ? 0 : 1;
        }

        json = Result(pasted, "paste", restored, pasting.Elapsed.TotalMilliseconds,
            restoring.Elapsed.TotalMilliseconds,
            pasted ? "剪貼簿貼上" + (hadBackup ? "（剪貼簿已還原）" : "（原本無文字）")
                   : "SendInput 送不出 Ctrl+V（目標視窗可能不接收模擬輸入）");
        return pasted ? 0 : 1;
    }

    // ───────────────────────────── entry point ─────────────────────────────

    internal static int Main(string[] args)
    {
        try
        {
            Console.OutputEncoding = new UTF8Encoding(false);
        }
        catch
        {
            // A redirected stdout may refuse the encoding; JSON is ASCII-safe.
        }

        string textFile = null;
        string mode = "auto";
        int restoreDelayMs = 250;

        for (int i = 0; i < args.Length; i++)
        {
            string arg = args[i];
            if (arg == "--text-file" && i + 1 < args.Length) textFile = args[++i];
            else if (arg == "--mode" && i + 1 < args.Length) mode = args[++i];
            else if (arg == "--restore-delay" && i + 1 < args.Length) restoreDelayMs = ParseInt(args[++i], 250);
            else if (arg == "--version")
            {
                Console.Out.Write("{\"ok\":true,\"version\":\"textin-1\"}\n");
                return 0;
            }
            else if (arg == "--clipboard-test")
            {
                // Diagnostics: exercise backup → write → read → restore without
                // typing anything, so a machine can be checked safely.
                return ClipboardTest();
            }
            else if (arg == "--help")
            {
                Console.Error.Write("textin.exe --text-file <path> [--mode auto|paste|type] [--restore-delay ms]\n");
                return 0;
            }
        }

        if (textFile == null)
        {
            Console.Out.Write(Result(false, null, true, 0, 0, "缺少 --text-file") + "\n");
            return 2;
        }
        if (mode != "auto" && mode != "paste" && mode != "type")
        {
            Console.Out.Write(Result(false, null, true, 0, 0, "未知的 mode：" + mode) + "\n");
            return 2;
        }

        string text;
        try
        {
            text = File.ReadAllText(textFile, new UTF8Encoding(false));
        }
        catch (Exception error)
        {
            Console.Out.Write(Result(false, null, true, 0, 0, "讀不到文字檔：" + error.Message) + "\n");
            return 2;
        }

        string json;
        int code = Inject(text, mode, restoreDelayMs, out json);
        Console.Out.Write(json + "\n");
        Console.Out.Flush();
        return code;
    }

    internal static int ParseInt(string value, int fallback)
    {
        int parsed;
        if (int.TryParse(value, out parsed)) return parsed;
        return fallback;
    }

    /** Backup → write → read → restore, reporting each step. Types nothing. */
    internal static int ClipboardTest()
    {
        string original = GetClipboardText();
        string marker = "dsh-stt-hant 剪貼簿測試 ✓ 123";
        bool written = SetClipboardText(marker);
        string readBack = written ? GetClipboardText() : null;
        bool matched = readBack == marker;
        bool restored = RestoreClipboard(original);
        string readAfter = restored ? GetClipboardText() : null;
        bool restoredOk = original == null ? readAfter == null : readAfter == original;
        string json = "{\"ok\":" + (written && matched && restoredOk ? "true" : "false")
            + ",\"written\":" + (written ? "true" : "false")
            + ",\"matched\":" + (matched ? "true" : "false")
            + ",\"hadOriginal\":" + (original != null ? "true" : "false")
            + ",\"restored\":" + (restoredOk ? "true" : "false") + "}";
        Console.Out.Write(json + "\n");
        Console.Out.Flush();
        return written && matched && restoredOk ? 0 : 1;
    }
}
