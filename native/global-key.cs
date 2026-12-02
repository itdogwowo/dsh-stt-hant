// dsh-stt-hant global keyboard helper (Windows).
//
// Why this exists: the recording keys are bound in the page, so they only fire
// while the DSH window has focus. This helper listens with Raw Input
// (RIDEV_INPUTSINK) on a message-only window, which sees every keyboard —
// including a Bluetooth remote, which the OS treats as an ordinary HID keyboard
// — no matter which window is in front. It never swallows a key: Raw Input is
// passive, so typing in another app still works exactly as before.
//
// It is deliberately dumb: it prints one JSON line per key event with the raw
// virtual-key/scancode numbers, and the host maps those to the browser's
// {key, code} names (lib/key-map.js). Keeping the table on the host side means
// one implementation for every platform helper, and it is unit-testable in Node.
//
// Protocol (stdout, one JSON object per line):
//   {"t":"ready","version":1,"platform":"win32","devices":[{"h":"0x1","name":"..."}]}
//   {"t":"key","down":true,"vk":70,"scan":59,"e0":false,"e1":false,
//    "repeat":false,"shift":false,"ctrl":false,"alt":false,"meta":false,"dev":"0x1"}
//   {"t":"error","detail":"..."}
// stdin: EOF means "shut down" (same convention as the ATVV helper).
//
// Built by the in-box csc.exe as C# 5 (.NET Framework 4.x): no WinRT metadata,
// no nullable/string-interpolation syntax.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static class GlobalKey
{
    private const string ClassName = "DshSttHantGlobalKey";
    private const int WM_INPUT = 0x00FF;
    private const int WM_DESTROY = 0x0002;
    private const int WM_QUIT = 0x0012;
    private const int WM_TIMER = 0x0113;
    private const int WM_HOTKEY = 0x0312;
    private const int WM_APP = 0x8000;
    // Watched modifiers are polled with this timer: fast enough for
    // push-to-talk, slow enough that one SetTimer costs nothing.
    private const int WATCH_TIMER_ID = 1;
    private const uint WATCH_INTERVAL_MS = 30;
    private const uint MOD_NOREPEAT = 0x4000;
    private const uint RID_INPUT = 0x10000003;
    private const uint RIDI_DEVICENAME = 0x20000007;
    private const uint RIM_TYPEKEYBOARD = 1;
    private const uint RIDEV_INPUTSINK = 0x00000100;
    private const ushort RI_KEY_BREAK = 0x01;
    private const ushort RI_KEY_E0 = 0x02;
    private const ushort RI_KEY_E1 = 0x04;
    private const int VK_SHIFT = 0x10;
    private const int VK_CONTROL = 0x11;
    private const int VK_MENU = 0x12;
    private const int VK_LSHIFT = 0xA0;
    private const int VK_RSHIFT = 0xA1;
    private const int VK_LCONTROL = 0xA2;
    private const int VK_RCONTROL = 0xA3;
    private const int VK_LMENU = 0xA4;
    private const int VK_RMENU = 0xA5;
    private const int VK_LWIN = 0x5B;
    private const int VK_RWIN = 0x5C;
    private static readonly IntPtr HwndMessage = new IntPtr(-3);

    [StructLayout(LayoutKind.Sequential)]
    private struct MSG
    {
        public IntPtr hwnd;
        public uint message;
        public IntPtr wParam;
        public IntPtr lParam;
        public uint time;
        public int x;
        public int y;
        public uint lPrivate;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RAWINPUTDEVICE
    {
        public ushort UsagePage;
        public ushort Usage;
        public uint Flags;
        public IntPtr Target;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RAWINPUTHEADER
    {
        public uint Type;
        public uint Size;
        public IntPtr Device;
        public IntPtr WParam;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RAWKEYBOARD
    {
        public ushort MakeCode;
        public ushort Flags;
        public ushort Reserved;
        public ushort VKey;
        public uint Message;
        public uint ExtraInformation;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct RAWINPUTDATA
    {
        [FieldOffset(0)]
        public RAWKEYBOARD Keyboard;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RAWINPUT
    {
        public RAWINPUTHEADER Header;
        public RAWINPUTDATA Data;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WNDCLASSEX
    {
        public uint cbSize;
        public uint style;
        public IntPtr lpfnWndProc;
        public int cbClsExtra;
        public int cbWndExtra;
        public IntPtr hInstance;
        public IntPtr hIcon;
        public IntPtr hCursor;
        public IntPtr hbrBackground;
        public string lpszMenuName;
        public string lpszClassName;
        public IntPtr hIconSm;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RAWINPUTDEVICELIST
    {
        public IntPtr Device;
        public uint Type;
    }

    private delegate IntPtr WndProcDelegate(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern ushort RegisterClassEx(ref WNDCLASSEX windowClass);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateWindowEx(
        uint exStyle, string className, string windowName, uint style,
        int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);

    [DllImport("user32.dll")]
    private static extern bool DestroyWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern IntPtr DefWindowProc(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern void PostQuitMessage(int code);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool PostThreadMessage(uint threadId, uint message, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool UnregisterHotKey(IntPtr hWnd, int id);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetTimer(IntPtr hWnd, IntPtr id, uint interval, IntPtr callback);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool KillTimer(IntPtr hWnd, IntPtr id);

    [DllImport("user32.dll")]
    private static extern short GetAsyncKeyState(int vk);

    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool RegisterRawInputDevices(RAWINPUTDEVICE[] devices, uint count, uint size);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint GetRawInputData(IntPtr rawInput, uint command, IntPtr data, ref uint size, uint headerSize);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint GetRawInputDeviceList(IntPtr devices, ref uint count, uint size);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern uint GetRawInputDeviceInfo(IntPtr device, uint command, StringBuilder data, ref uint size);

    [DllImport("user32.dll")]
    private static extern int GetMessage(out MSG msg, IntPtr hWnd, uint filterMin, uint filterMax);

    [DllImport("user32.dll")]
    private static extern bool TranslateMessage(ref MSG msg);

    [DllImport("user32.dll")]
    private static extern IntPtr DispatchMessage(ref MSG msg);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr GetModuleHandle(string moduleName);

    // Kept in a field: a collected delegate would crash the message loop.
    private static readonly WndProcDelegate WindowProc = HandleMessage;
    private static readonly object WriteLock = new object();
    private static readonly HashSet<int> Down = new HashSet<int>();
    private static readonly Dictionary<IntPtr, string> DeviceNames = new Dictionary<IntPtr, string>();
    private static bool shiftDown;
    private static bool ctrlDown;
    private static bool altDown;
    private static bool metaDown;
    private static IntPtr window;
    // The message loop owns the window; stdin is watched from another thread.
    private static uint mainThreadId;
    private static volatile bool queueReady;
    // "listen" watches every key (Raw Input); "hotkeys" only subscribes to the
    // keys the host asks for, so Windows never shows this process the rest of
    // the keyboard. The panel uses hotkeys: registering one shortcut is not the
    // fingerprint of a keylogger, and it survives endpoint protection.
    private static string mode = "listen";
    private static readonly Dictionary<string, int> HotkeyNumbers = new Dictionary<string, int>();
    private static readonly Dictionary<string, int> HotkeyVks = new Dictionary<string, int>();
    private static readonly Dictionary<int, string> HotkeySlots = new Dictionary<int, string>();
    private static readonly List<string> BindQueue = new List<string>();
    private static readonly List<string> BindFailed = new List<string>();
    private static readonly object BindLock = new object();
    private static int hotkeyNext = 100;
    // A lone modifier cannot be a hotkey (Windows wants MOD_* + an ordinary
    // key), so the remote's own button is polled instead: only the keys the host
    // asked for, never the rest of the keyboard. Press and release both arrive,
    // so holding keeps working.
    private static readonly Dictionary<string, int> WatchSlots = new Dictionary<string, int>();
    private static readonly Dictionary<int, bool> WatchState = new Dictionary<int, bool>();
    private static bool watchTimer;

    private static void Main(string[] args)
    {
        for (int index = 0; index < args.Length; index += 1)
        {
            string arg = args[index];
            if (arg == "--version")
            {
                Write("{\"ok\":true,\"version\":1,\"platform\":\"win32\"}");
                return;
            }
            if (arg == "--devices")
            {
                Write(DevicesJson());
                return;
            }
        }
        mode = Array.IndexOf(args, "--hotkeys") >= 0 ? "hotkeys" : "listen";

        // stdin is the shutdown channel: the host closes it to stop the helper,
        // so a host that dies without cleaning up still takes this process down.
        Thread watcher = new Thread(WatchStdin);
        watcher.IsBackground = true;
        watcher.Start();

        if (!RunMessageLoop())
        {
            Environment.ExitCode = 1;
        }
    }

    private static void WatchStdin()
    {
        try
        {
            string line;
            while ((line = Console.In.ReadLine()) != null)
            {
                // Plain-word commands, so no JSON library is needed here:
                // "clear", "bind <slot> <vk>", "watch <slot> <vk>", "commit".
                string text = line.Trim();
                if (text.Length == 0) continue;
                lock (BindLock) { BindQueue.Add(text); }
                // Hotkeys must be registered on the window's thread, so this
                // thread only queues the command and wakes that thread up.
                if (queueReady) PostThreadMessage(mainThreadId, WM_APP, IntPtr.Zero, IntPtr.Zero);
            }
        }
        catch
        {
            // A closed stdin is the normal shutdown path.
        }
        // DestroyWindow from this thread does not wake the main thread's
        // GetMessage, so the helper would ignore its own shutdown. Post WM_QUIT
        // to the queue the window was created on instead.
        for (int attempt = 0; attempt < 500 && !queueReady; attempt += 1) Thread.Sleep(10);
        if (!queueReady)
        {
            Environment.Exit(0);
            return;
        }
        PostThreadMessage(mainThreadId, WM_QUIT, IntPtr.Zero, IntPtr.Zero);
    }

    private static bool RunMessageLoop()
    {
        mainThreadId = GetCurrentThreadId();
        WNDCLASSEX windowClass = new WNDCLASSEX();
        windowClass.cbSize = (uint)Marshal.SizeOf(typeof(WNDCLASSEX));
        windowClass.style = 0;
        windowClass.lpfnWndProc = Marshal.GetFunctionPointerForDelegate(WindowProc);
        windowClass.hInstance = GetModuleHandle(null);
        windowClass.lpszClassName = ClassName;
        if (RegisterClassEx(ref windowClass) == 0)
        {
            EmitError("RegisterClassEx failed: " + Marshal.GetLastWin32Error().ToString(CultureInfo.InvariantCulture));
            return false;
        }

        window = CreateWindowEx(0, ClassName, "dsh-stt-hant global keys", 0, 0, 0, 0, 0,
            HwndMessage, IntPtr.Zero, GetModuleHandle(null), IntPtr.Zero);
        if (window == IntPtr.Zero)
        {
            EmitError("CreateWindowEx failed: " + Marshal.GetLastWin32Error().ToString(CultureInfo.InvariantCulture));
            return false;
        }

        if (mode == "listen")
        {
            RAWINPUTDEVICE[] devices = new RAWINPUTDEVICE[1];
            devices[0].UsagePage = 0x01;
            devices[0].Usage = 0x06;
            devices[0].Flags = RIDEV_INPUTSINK;
            devices[0].Target = window;
            if (!RegisterRawInputDevices(devices, 1, (uint)Marshal.SizeOf(typeof(RAWINPUTDEVICE))))
            {
                EmitError("RegisterRawInputDevices failed: " + Marshal.GetLastWin32Error().ToString(CultureInfo.InvariantCulture));
                return false;
            }
        }

        Write("{\"t\":\"ready\",\"version\":1,\"platform\":\"win32\",\"mode\":\"" + mode + "\",\"devices\":" + DevicesArray() + "}");
        // From here on a stdin EOF can be answered with a WM_QUIT, and a bind
        // that arrived during startup can be applied.
        queueReady = true;
        DrainBindQueue();

        MSG message;
        while (GetMessage(out message, IntPtr.Zero, 0, 0) > 0)
        {
            if (message.message == WM_APP)
            {
                DrainBindQueue();
                continue;
            }
            TranslateMessage(ref message);
            DispatchMessage(ref message);
        }
        DestroyWindow(window);
        return true;
    }

    private static IntPtr HandleMessage(IntPtr hWnd, uint message, IntPtr wParam, IntPtr lParam)
    {
        if (message == WM_INPUT)
        {
            HandleRawInput(lParam);
            return IntPtr.Zero;
        }
        if (message == WM_HOTKEY)
        {
            HandleHotkey(wParam.ToInt32());
            return IntPtr.Zero;
        }
        if (message == WM_TIMER && wParam.ToInt32() == WATCH_TIMER_ID)
        {
            PollWatched();
            return IntPtr.Zero;
        }
        if (message == WM_DESTROY)
        {
            PostQuitMessage(0);
            return IntPtr.Zero;
        }
        return DefWindowProc(hWnd, message, wParam, lParam);
    }

    private static void HandleRawInput(IntPtr rawInputHandle)
    {
        uint size = 0;
        uint headerSize = (uint)Marshal.SizeOf(typeof(RAWINPUTHEADER));
        GetRawInputData(rawInputHandle, RID_INPUT, IntPtr.Zero, ref size, headerSize);
        if (size == 0) return;
        IntPtr buffer = Marshal.AllocHGlobal((int)size);
        try
        {
            if (GetRawInputData(rawInputHandle, RID_INPUT, buffer, ref size, headerSize) != size) return;
            RAWINPUT raw = (RAWINPUT)Marshal.PtrToStructure(buffer, typeof(RAWINPUT));
            if (raw.Header.Type != RIM_TYPEKEYBOARD) return;
            RAWKEYBOARD keyboard = raw.Data.Keyboard;
            int vk = keyboard.VKey;
            if (vk == 0xFF) return; // a "fake key" the driver invented
            bool down = (keyboard.Flags & RI_KEY_BREAK) == 0;
            bool extended = (keyboard.Flags & RI_KEY_E0) != 0;
            bool e1 = (keyboard.Flags & RI_KEY_E1) != 0;
            UpdateModifiers(vk, down);
            bool repeat = down && Down.Contains(vk);
            if (down) Down.Add(vk);
            else Down.Remove(vk);
            Write(KeyJson(down, vk, keyboard.MakeCode, extended, e1, repeat, raw.Header.Device));
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    private static void UpdateModifiers(int vk, bool down)
    {
        switch (vk)
        {
            case VK_SHIFT:
            case VK_LSHIFT:
            case VK_RSHIFT:
                shiftDown = down;
                break;
            case VK_CONTROL:
            case VK_LCONTROL:
            case VK_RCONTROL:
                ctrlDown = down;
                break;
            case VK_MENU:
            case VK_LMENU:
            case VK_RMENU:
                altDown = down;
                break;
            case VK_LWIN:
            case VK_RWIN:
                metaDown = down;
                break;
        }
    }

    private static string KeyJson(bool down, int vk, int scan, bool e0, bool e1, bool repeat, IntPtr device)
    {
        StringBuilder json = new StringBuilder(192);
        json.Append("{\"t\":\"key\",\"down\":");
        json.Append(down ? "true" : "false");
        json.Append(",\"vk\":").Append(vk.ToString(CultureInfo.InvariantCulture));
        json.Append(",\"scan\":").Append(scan.ToString(CultureInfo.InvariantCulture));
        json.Append(",\"e0\":").Append(e0 ? "true" : "false");
        json.Append(",\"e1\":").Append(e1 ? "true" : "false");
        json.Append(",\"repeat\":").Append(repeat ? "true" : "false");
        json.Append(",\"shift\":").Append(shiftDown ? "true" : "false");
        json.Append(",\"ctrl\":").Append(ctrlDown ? "true" : "false");
        json.Append(",\"alt\":").Append(altDown ? "true" : "false");
        json.Append(",\"meta\":").Append(metaDown ? "true" : "false");
        json.Append(",\"dev\":\"").Append(DeviceKey(device)).Append("\"}");
        return json.ToString();
    }

    private static string DeviceKey(IntPtr device)
    {
        return "0x" + device.ToInt64().ToString("x", CultureInfo.InvariantCulture);
    }

    private static string DeviceName(IntPtr device)
    {
        string cached;
        if (DeviceNames.TryGetValue(device, out cached)) return cached;
        uint size = 0;
        GetRawInputDeviceInfo(device, RIDI_DEVICENAME, null, ref size);
        string name = "";
        if (size > 0)
        {
            StringBuilder builder = new StringBuilder((int)size + 1);
            if (GetRawInputDeviceInfo(device, RIDI_DEVICENAME, builder, ref size) > 0)
            {
                name = builder.ToString();
            }
        }
        DeviceNames[device] = name;
        return name;
    }

    private static string DevicesArray()
    {
        uint count = 0;
        GetRawInputDeviceList(IntPtr.Zero, ref count, (uint)Marshal.SizeOf(typeof(RAWINPUTDEVICELIST)));
        if (count == 0) return "[]";
        int stride = Marshal.SizeOf(typeof(RAWINPUTDEVICELIST));
        IntPtr buffer = Marshal.AllocHGlobal((int)count * stride);
        StringBuilder json = new StringBuilder(256);
        try
        {
            if (GetRawInputDeviceList(buffer, ref count, (uint)stride) == 0xFFFFFFFF) return "[]";
            json.Append("[");
            bool first = true;
            for (uint index = 0; index < count; index += 1)
            {
                IntPtr entry = new IntPtr(buffer.ToInt64() + index * stride);
                RAWINPUTDEVICELIST device = (RAWINPUTDEVICELIST)Marshal.PtrToStructure(entry, typeof(RAWINPUTDEVICELIST));
                if (device.Type != RIM_TYPEKEYBOARD) continue;
                if (!first) json.Append(",");
                first = false;
                json.Append("{\"h\":\"").Append(DeviceKey(device.Device));
                json.Append("\",\"name\":\"").Append(Escape(DeviceName(device.Device))).Append("\"}");
            }
            json.Append("]");
            return json.ToString();
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    private static string DevicesJson()
    {
        return "{\"ok\":true,\"version\":1,\"platform\":\"win32\",\"devices\":" + DevicesArray() + "}";
    }

    // ── hotkey mode ──
    // Windows only reports "pressed", never release, and swallows the key for
    // every other program. That is the price of not reading the keyboard.

    private static void DrainBindQueue()
    {
        string[] commands;
        lock (BindLock)
        {
            commands = BindQueue.ToArray();
            BindQueue.Clear();
        }
        for (int index = 0; index < commands.Length; index += 1)
        {
            ApplyCommand(commands[index]);
        }
    }

    private static void ApplyCommand(string command)
    {
        string[] parts = command.Split(new char[] { ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries);
        if (parts.Length == 0) return;
        if (parts[0] == "clear")
        {
            UnregisterAll();
            BindFailed.Clear();
            return;
        }
        if (parts[0] == "bind" && parts.Length >= 3)
        {
            int vk;
            if (!int.TryParse(parts[2], NumberStyles.Integer, CultureInfo.InvariantCulture, out vk)) return;
            BindOne(parts[1], vk);
            return;
        }
        if (parts[0] == "watch" && parts.Length >= 3)
        {
            int vk;
            if (!int.TryParse(parts[2], NumberStyles.Integer, CultureInfo.InvariantCulture, out vk)) return;
            WatchOne(parts[1], vk);
            return;
        }
        if (parts[0] == "commit") EmitBound();
    }

    private static void UnregisterAll()
    {
        foreach (int number in HotkeyNumbers.Values)
        {
            UnregisterHotKey(window, number);
        }
        HotkeyNumbers.Clear();
        HotkeyVks.Clear();
        HotkeySlots.Clear();
        WatchSlots.Clear();
        WatchState.Clear();
        if (watchTimer)
        {
            KillTimer(window, new IntPtr(WATCH_TIMER_ID));
            watchTimer = false;
        }
    }

    private static void EnsureWatchTimer()
    {
        if (watchTimer || WatchSlots.Count == 0 || window == IntPtr.Zero) return;
        if (SetTimer(window, new IntPtr(WATCH_TIMER_ID), WATCH_INTERVAL_MS, IntPtr.Zero) != IntPtr.Zero)
        {
            watchTimer = true;
        }
        else
        {
            EmitError("SetTimer failed: " + Marshal.GetLastWin32Error().ToString(CultureInfo.InvariantCulture));
        }
    }

    private static void WatchOne(string slot, int vk)
    {
        if (window == IntPtr.Zero || string.IsNullOrEmpty(slot) || vk <= 0) return;
        WatchSlots[slot] = vk;
        if (!WatchState.ContainsKey(vk)) WatchState[vk] = false;
        EnsureWatchTimer();
    }

    // One timer tick: report the edges of the watched keys, nothing else.
    private static void PollWatched()
    {
        foreach (KeyValuePair<string, int> pair in new List<KeyValuePair<string, int>>(WatchSlots))
        {
            bool down = (GetAsyncKeyState(pair.Value) & 0x8000) != 0;
            bool before;
            WatchState.TryGetValue(pair.Value, out before);
            if (down == before) continue;
            WatchState[pair.Value] = down;
            Write("{\"t\":\"hotkey\",\"id\":\"" + Escape(pair.Key) + "\",\"vk\":"
                + pair.Value.ToString(CultureInfo.InvariantCulture) + ",\"down\":"
                + (down ? "true" : "false") + ",\"poll\":true}");
        }
    }

    private static void BindOne(string slot, int vk)
    {
        int previous;
        if (HotkeyNumbers.TryGetValue(slot, out previous))
        {
            UnregisterHotKey(window, previous);
            HotkeyNumbers.Remove(slot);
            HotkeySlots.Remove(previous);
            HotkeyVks.Remove(slot);
        }
        int number = hotkeyNext;
        hotkeyNext += 1;
        if (!RegisterHotKey(window, number, MOD_NOREPEAT, (uint)vk))
        {
            BindFailed.Add("{\"id\":\"" + Escape(slot) + "\",\"vk\":"
                + vk.ToString(CultureInfo.InvariantCulture) + ",\"error\":"
                + Marshal.GetLastWin32Error().ToString(CultureInfo.InvariantCulture) + "}");
            return;
        }
        HotkeyNumbers[slot] = number;
        HotkeyVks[slot] = vk;
        HotkeySlots[number] = slot;
    }

    private static void EmitBound()
    {
        StringBuilder json = new StringBuilder(128);
        json.Append("{\"t\":\"bound\",\"mode\":\"hotkeys\",\"keys\":[");
        bool first = true;
        foreach (KeyValuePair<string, int> pair in HotkeyVks)
        {
            if (!first) json.Append(',');
            first = false;
            json.Append("{\"id\":\"").Append(Escape(pair.Key));
            json.Append("\",\"vk\":").Append(pair.Value.ToString(CultureInfo.InvariantCulture)).Append('}');
        }
        foreach (KeyValuePair<string, int> pair in WatchSlots)
        {
            if (!first) json.Append(',');
            first = false;
            json.Append("{\"id\":\"").Append(Escape(pair.Key));
            json.Append("\",\"vk\":").Append(pair.Value.ToString(CultureInfo.InvariantCulture));
            json.Append(",\"poll\":true}");
        }
        json.Append("],\"failed\":[");
        json.Append(string.Join(",", BindFailed.ToArray()));
        json.Append("]}");
        BindFailed.Clear();
        Write(json.ToString());
    }

    private static void HandleHotkey(int number)
    {
        string slot;
        if (!HotkeySlots.TryGetValue(number, out slot)) return;
        int vk;
        HotkeyVks.TryGetValue(slot, out vk);
        Write("{\"t\":\"hotkey\",\"id\":\"" + Escape(slot) + "\",\"vk\":"
            + vk.ToString(CultureInfo.InvariantCulture) + "}");
    }

    private static string Escape(string value)
    {
        if (string.IsNullOrEmpty(value)) return "";
        StringBuilder builder = new StringBuilder(value.Length + 8);
        foreach (char character in value)
        {
            if (character == '"' || character == '\\') builder.Append('\\').Append(character);
            else if (character < ' ') builder.Append(' ');
            else builder.Append(character);
        }
        return builder.ToString();
    }

    private static void EmitError(string detail)
    {
        Write("{\"t\":\"error\",\"detail\":\"" + Escape(detail) + "\"}");
    }

    private static void Write(string line)
    {
        lock (WriteLock)
        {
            try
            {
                Console.Out.WriteLine(line);
                Console.Out.Flush();
            }
            catch
            {
                // The host went away; nothing useful is left to do.
                Environment.Exit(0);
            }
        }
    }
}
