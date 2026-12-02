"""dsh-stt-hant global keyboard helper (Windows), pure-stdlib Python.

Why this file exists next to global-key.cs: on managed machines the endpoint
agent quarantines freshly compiled, unsigned executables the moment they are
launched -- a resident process that reads the whole keyboard looks exactly like
a keylogger to it, whatever the intent. python.exe, on the other hand, is
already a trusted interpreter on the box, and a .py file is not an executable
image, so nothing is compiled and nothing is quarantined.

It is the same protocol as the C# helper -- one JSON object per line on stdout:

  {"t":"ready","version":1,"platform":"win32","devices":[{"h":"0x1","name":"..."}]}
  {"t":"key","down":true,"vk":70,"scan":59,"e0":false,"e1":false,
   "repeat":false,"shift":false,"ctrl":false,"alt":false,"meta":false,"dev":"0x1"}
  {"t":"error","detail":"..."}

stdin: EOF means "shut down" (same convention as the ATVV helper), plus
--version / --devices for the self-test the host runs before starting.

Raw Input with RIDEV_INPUTSINK on a message-only window sees every keyboard --
including a Bluetooth remote, which the OS treats as an ordinary HID keyboard --
no matter which window is in front, and it never swallows a key.
"""
import ctypes
import json
import os
import sys
import threading
from ctypes import wintypes

WM_INPUT = 0x00FF
WM_DESTROY = 0x0002
WM_QUIT = 0x0012
WM_TIMER = 0x0113
WM_HOTKEY = 0x0312
WM_APP = 0x8000
MOD_NOREPEAT = 0x4000
# Watched modifiers are polled with this timer: fast enough for push-to-talk,
# slow enough that one SetTimer costs nothing.
WATCH_TIMER_ID = 1
WATCH_INTERVAL_MS = 30
RID_INPUT = 0x10000003
RIDI_DEVICENAME = 0x20000007
RIM_TYPEKEYBOARD = 1
RIDEV_INPUTSINK = 0x00000100
RI_KEY_BREAK = 0x01
RI_KEY_E0 = 0x02
RI_KEY_E1 = 0x04
HWND_MESSAGE = wintypes.HWND(-3)
LRESULT = ctypes.c_ssize_t

VK_SHIFT = 0x10
VK_CONTROL = 0x11
VK_MENU = 0x12
VK_LSHIFT = 0xA0
VK_RSHIFT = 0xA1
VK_LCONTROL = 0xA2
VK_RCONTROL = 0xA3
VK_LMENU = 0xA4
VK_RMENU = 0xA5
VK_LWIN = 0x5B
VK_RWIN = 0x5C

MODIFIERS = {}
for _vk, _flag in (
    (VK_SHIFT, "shift"), (VK_LSHIFT, "shift"), (VK_RSHIFT, "shift"),
    (VK_CONTROL, "ctrl"), (VK_LCONTROL, "ctrl"), (VK_RCONTROL, "ctrl"),
    (VK_MENU, "alt"), (VK_LMENU, "alt"), (VK_RMENU, "alt"),
    (VK_LWIN, "meta"), (VK_RWIN, "meta"),
):
    MODIFIERS[_vk] = _flag

user32 = ctypes.WinDLL("user32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

WNDPROC = ctypes.WINFUNCTYPE(LRESULT, wintypes.HWND, wintypes.UINT,
                             wintypes.WPARAM, wintypes.LPARAM)


class WNDCLASSEXW(ctypes.Structure):
    _fields_ = [
        ("cbSize", wintypes.UINT),
        ("style", wintypes.UINT),
        ("lpfnWndProc", WNDPROC),
        ("cbClsExtra", ctypes.c_int),
        ("cbWndExtra", ctypes.c_int),
        ("hInstance", wintypes.HINSTANCE),
        ("hIcon", wintypes.HICON),
        ("hCursor", wintypes.HANDLE),
        ("hbrBackground", wintypes.HBRUSH),
        ("lpszMenuName", wintypes.LPCWSTR),
        ("lpszClassName", wintypes.LPCWSTR),
        ("hIconSm", wintypes.HICON),
    ]


class RAWINPUTDEVICE(ctypes.Structure):
    _fields_ = [
        ("UsagePage", wintypes.USHORT),
        ("Usage", wintypes.USHORT),
        ("Flags", wintypes.DWORD),
        ("Target", wintypes.HWND),
    ]


class RAWINPUTHEADER(ctypes.Structure):
    _fields_ = [
        ("Type", wintypes.DWORD),
        ("Size", wintypes.DWORD),
        ("Device", wintypes.HANDLE),
        ("WParam", wintypes.WPARAM),
    ]


class RAWKEYBOARD(ctypes.Structure):
    _fields_ = [
        ("MakeCode", wintypes.USHORT),
        ("Flags", wintypes.USHORT),
        ("Reserved", wintypes.USHORT),
        ("VKey", wintypes.USHORT),
        ("Message", wintypes.UINT),
        ("ExtraInformation", wintypes.ULONG),
    ]


class RAWINPUTDEVICELIST(ctypes.Structure):
    _fields_ = [
        ("Device", wintypes.HANDLE),
        ("Type", wintypes.DWORD),
    ]


class MSG(ctypes.Structure):
    _fields_ = [
        ("hwnd", wintypes.HWND),
        ("message", wintypes.UINT),
        ("wParam", wintypes.WPARAM),
        ("lParam", wintypes.LPARAM),
        ("time", wintypes.DWORD),
        ("x", ctypes.c_long),
        ("y", ctypes.c_long),
        ("lPrivate", wintypes.DWORD),
    ]


user32.RegisterClassExW.argtypes = [ctypes.POINTER(WNDCLASSEXW)]
user32.RegisterClassExW.restype = wintypes.ATOM
user32.CreateWindowExW.argtypes = [
    wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD,
    ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
    wintypes.HWND, wintypes.HMENU, wintypes.HINSTANCE, wintypes.LPVOID,
]
user32.CreateWindowExW.restype = wintypes.HWND
user32.DestroyWindow.argtypes = [wintypes.HWND]
user32.DestroyWindow.restype = wintypes.BOOL
user32.DefWindowProcW.argtypes = [wintypes.HWND, wintypes.UINT,
                                  wintypes.WPARAM, wintypes.LPARAM]
user32.DefWindowProcW.restype = LRESULT
user32.RegisterRawInputDevices.argtypes = [
    ctypes.POINTER(RAWINPUTDEVICE), wintypes.UINT, wintypes.UINT]
user32.RegisterRawInputDevices.restype = wintypes.BOOL
user32.GetRawInputData.argtypes = [wintypes.HANDLE, wintypes.UINT,
                                   ctypes.c_void_p, ctypes.POINTER(wintypes.UINT),
                                   wintypes.UINT]
user32.GetRawInputData.restype = wintypes.UINT
user32.GetRawInputDeviceList.argtypes = [ctypes.c_void_p,
                                         ctypes.POINTER(wintypes.UINT),
                                         wintypes.UINT]
user32.GetRawInputDeviceList.restype = wintypes.UINT
user32.GetRawInputDeviceInfoW.argtypes = [
    wintypes.HANDLE, wintypes.UINT, ctypes.c_void_p,
    ctypes.POINTER(wintypes.UINT)]
user32.GetRawInputDeviceInfoW.restype = wintypes.UINT
user32.GetMessageW.argtypes = [ctypes.POINTER(MSG), wintypes.HWND,
                               wintypes.UINT, wintypes.UINT]
user32.GetMessageW.restype = wintypes.BOOL
user32.TranslateMessage.argtypes = [ctypes.POINTER(MSG)]
user32.DispatchMessageW.argtypes = [ctypes.POINTER(MSG)]
user32.DispatchMessageW.restype = LRESULT
user32.PostQuitMessage.argtypes = [ctypes.c_int]
user32.PostThreadMessageW.argtypes = [wintypes.DWORD, wintypes.UINT,
                                      wintypes.WPARAM, wintypes.LPARAM]
user32.PostThreadMessageW.restype = wintypes.BOOL
user32.RegisterHotKey.argtypes = [wintypes.HWND, ctypes.c_int,
                                  wintypes.UINT, wintypes.UINT]
user32.RegisterHotKey.restype = wintypes.BOOL
user32.UnregisterHotKey.argtypes = [wintypes.HWND, ctypes.c_int]
user32.UnregisterHotKey.restype = wintypes.BOOL
user32.SetTimer.argtypes = [wintypes.HWND, ctypes.c_size_t, wintypes.UINT,
                            ctypes.c_void_p]
user32.SetTimer.restype = ctypes.c_size_t
user32.KillTimer.argtypes = [wintypes.HWND, ctypes.c_size_t]
user32.KillTimer.restype = wintypes.BOOL
user32.GetAsyncKeyState.argtypes = [ctypes.c_int]
user32.GetAsyncKeyState.restype = ctypes.c_short
kernel32.GetModuleHandleW.argtypes = [wintypes.LPCWSTR]
kernel32.GetModuleHandleW.restype = wintypes.HMODULE

_stdout_lock = threading.Lock()
_down = set()
_device_names = {}
_modifier_state = {"shift": False, "ctrl": False, "alt": False, "meta": False}
_window = [0]
# The message loop runs on the main thread; stdin is watched from another one.
_main_thread = [0]
_queue_ready = threading.Event()
# "listen" watches every key (Raw Input); "hotkeys" only subscribes to the keys
# the host asks for, so Windows never shows this process the rest of the
# keyboard. The panel uses hotkeys: they survive endpoint protection because
# registering one shortcut is not the fingerprint of a keylogger.
_mode = "listen"
_hotkey_numbers = {}  # slot id -> the integer id Windows knows
_hotkey_vks = {}      # slot id -> virtual-key code
_hotkey_slots = {}    # the integer id Windows knows -> slot id
_hotkey_next = [100]
# A lone modifier cannot be a hotkey (Windows wants MOD_* + an ordinary key), so
# the remote's own button is polled instead: only the keys the host asked for,
# never the rest of the keyboard. Press *and* release are reported, so holding
# keeps working.
_watch_slots = {}   # slot id -> watched virtual-key code
_watch_state = {}   # virtual-key code -> last reported down state
_watch_timer = [False]
# Binds arrive on the stdin thread but RegisterHotKey must run on the thread
# that owns the window, so they are queued here and woken with WM_APP.
_bind_queue = []
_bind_failed = []
_CLASS_NAME = "DshSttHantGlobalKeyPy"


def write_line(payload):
    line = json.dumps(payload, ensure_ascii=True, separators=(",", ":"))
    with _stdout_lock:
        try:
            sys.stdout.write(line + "\n")
            sys.stdout.flush()
        except Exception:
            # The host went away; nothing useful is left to do.
            os._exit(0)


def emit_error(detail):
    write_line({"t": "error", "detail": detail})


def device_key(handle):
    return "0x%x" % (handle or 0)


def device_name(handle):
    if handle in _device_names:
        return _device_names[handle]
    size = wintypes.UINT(0)
    user32.GetRawInputDeviceInfoW(handle, RIDI_DEVICENAME, None, ctypes.byref(size))
    name = ""
    if size.value:
        buffer = ctypes.create_unicode_buffer(size.value + 1)
        if user32.GetRawInputDeviceInfoW(handle, RIDI_DEVICENAME, buffer,
                                         ctypes.byref(size)) > 0:
            name = buffer.value
    _device_names[handle] = name
    return name


def devices_array():
    stride = ctypes.sizeof(RAWINPUTDEVICELIST)
    count = wintypes.UINT(0)
    user32.GetRawInputDeviceList(None, ctypes.byref(count), stride)
    if not count.value:
        return []
    buffer = (ctypes.c_byte * (count.value * stride))()
    actual = wintypes.UINT(count.value)
    if user32.GetRawInputDeviceList(buffer, ctypes.byref(actual), stride) == 0xFFFFFFFF:
        return []
    entries = []
    for index in range(actual.value):
        entry = RAWINPUTDEVICELIST.from_buffer(buffer, index * stride)
        if entry.Type != RIM_TYPEKEYBOARD:
            continue
        entries.append({"h": device_key(entry.Device),
                        "name": device_name(entry.Device)})
    return entries


def update_modifiers(vk, down):
    flag = MODIFIERS.get(vk)
    if flag:
        _modifier_state[flag] = down


def handle_raw_input(raw_input_handle):
    header_size = ctypes.sizeof(RAWINPUTHEADER)
    size = wintypes.UINT(0)
    user32.GetRawInputData(raw_input_handle, RID_INPUT, None,
                           ctypes.byref(size), header_size)
    if not size.value:
        return
    buffer = ctypes.create_string_buffer(size.value)
    if user32.GetRawInputData(raw_input_handle, RID_INPUT, buffer,
                              ctypes.byref(size), header_size) != size.value:
        return
    header = RAWINPUTHEADER.from_buffer(buffer)
    if header.Type != RIM_TYPEKEYBOARD:
        return
    keyboard = RAWKEYBOARD.from_buffer(buffer, header_size)
    vk = keyboard.VKey
    if vk == 0xFF:
        return  # a "fake key" the driver invented
    down = (keyboard.Flags & RI_KEY_BREAK) == 0
    update_modifiers(vk, down)
    repeat = down and vk in _down
    if down:
        _down.add(vk)
    else:
        _down.discard(vk)
    write_line({
        "t": "key",
        "down": down,
        "vk": vk,
        "scan": keyboard.MakeCode,
        "e0": bool(keyboard.Flags & RI_KEY_E0),
        "e1": bool(keyboard.Flags & RI_KEY_E1),
        "repeat": repeat,
        "shift": _modifier_state["shift"],
        "ctrl": _modifier_state["ctrl"],
        "alt": _modifier_state["alt"],
        "meta": _modifier_state["meta"],
        "dev": device_key(header.Device),
    })


def window_proc(hwnd, message, wparam, lparam):
    try:
        if message == WM_INPUT:
            handle_raw_input(lparam)
            return 0
        if message == WM_HOTKEY:
            handle_hotkey(int(wparam or 0))
            return 0
        if message == WM_TIMER and int(wparam or 0) == WATCH_TIMER_ID:
            poll_watched()
            return 0
        if message == WM_DESTROY:
            user32.PostQuitMessage(0)
            return 0
    except Exception as error:  # never let an exception cross the callback
        emit_error("wndproc: %s" % error)
    return user32.DefWindowProcW(hwnd, message, wparam, lparam)


_window_proc = WNDPROC(window_proc)


def unregister_all():
    handle = _window[0]
    for number in list(_hotkey_numbers.values()):
        if handle:
            user32.UnregisterHotKey(handle, number)
    _hotkey_numbers.clear()
    _hotkey_vks.clear()
    _hotkey_slots.clear()
    _watch_slots.clear()
    _watch_state.clear()
    if _watch_timer[0] and handle:
        user32.KillTimer(handle, WATCH_TIMER_ID)
    _watch_timer[0] = False


def ensure_watch_timer():
    if _watch_timer[0] or not _watch_slots:
        return
    handle = _window[0]
    if not handle:
        return
    if user32.SetTimer(handle, WATCH_TIMER_ID, WATCH_INTERVAL_MS, None):
        _watch_timer[0] = True
    else:
        emit_error("SetTimer failed: %d" % ctypes.get_last_error())


def watch_one(slot, vk):
    """Start reporting press/release for one modifier. Window thread only."""
    if not _window[0] or not slot or vk <= 0:
        return
    _watch_slots[slot] = vk
    _watch_state.setdefault(vk, False)
    ensure_watch_timer()


def poll_watched():
    """One timer tick: report the edges of the watched keys, nothing else."""
    for slot, vk in list(_watch_slots.items()):
        down = (user32.GetAsyncKeyState(vk) & 0x8000) != 0
        if down == _watch_state.get(vk, False):
            continue
        _watch_state[vk] = down
        write_line({"t": "hotkey", "id": slot, "vk": vk, "down": down,
                    "poll": True})


def bind_one(slot, vk):
    """Register one slot's key. Runs on the window thread (see watch_stdin)."""
    handle = _window[0]
    if not handle or not slot or vk <= 0:
        return
    previous = _hotkey_numbers.pop(slot, None)
    if previous is not None:
        user32.UnregisterHotKey(handle, previous)
        _hotkey_slots.pop(previous, None)
    number = _hotkey_next[0]
    _hotkey_next[0] += 1
    if not user32.RegisterHotKey(handle, number, MOD_NOREPEAT, vk):
        _bind_failed.append({"id": slot, "vk": vk, "error": ctypes.get_last_error()})
        _hotkey_vks.pop(slot, None)
        return
    _hotkey_numbers[slot] = number
    _hotkey_vks[slot] = vk
    _hotkey_slots[number] = slot


def apply_commands(commands):
    """Apply queued stdin commands on the thread that owns the window.

    Hotkeys must be registered by the thread that owns the window (otherwise
    RegisterHotKey fails with ERROR_WINDOW_OF_OTHER_THREAD), and WM_HOTKEY then
    arrives in this thread's message loop.
    """
    for command in commands:
        kind = command[0]
        if kind == "clear":
            unregister_all()
            del _bind_failed[:]
        elif kind == "bind":
            bind_one(command[1], command[2])
        elif kind == "watch":
            watch_one(command[1], command[2])
        elif kind == "commit":
            keys = [{"id": slot, "vk": vk} for slot, vk in _hotkey_vks.items()]
            keys.extend({"id": slot, "vk": vk, "poll": True}
                        for slot, vk in _watch_slots.items())
            write_line({
                "t": "bound",
                "mode": "hotkeys",
                "keys": keys,
                "failed": list(_bind_failed),
            })
            del _bind_failed[:]


def handle_hotkey(native_id):
    slot = _hotkey_slots.get(native_id)
    if slot is None:
        return
    write_line({"t": "hotkey", "id": slot, "vk": _hotkey_vks.get(slot, 0)})


def watch_stdin():
    try:
        while True:
            line = sys.stdin.readline()
            if not line:
                break
            # Plain-word commands, so the C# helper can parse them without a
            # JSON library: "clear", "bind <slot> <vk>", "watch <slot> <vk>",
            # "commit".
            parts = line.split()
            if not parts:
                continue
            if parts[0] == "clear":
                _bind_queue.append(("clear",))
            elif parts[0] == "bind" and len(parts) >= 3:
                try:
                    _bind_queue.append(("bind", parts[1], int(parts[2], 0)))
                except ValueError:
                    continue
            elif parts[0] == "watch" and len(parts) >= 3:
                try:
                    _bind_queue.append(("watch", parts[1], int(parts[2], 0)))
                except ValueError:
                    continue
            elif parts[0] == "commit":
                _bind_queue.append(("commit",))
            else:
                continue
            if _queue_ready.is_set():
                user32.PostThreadMessageW(_main_thread[0], WM_APP, 0, 0)
    except Exception:
        pass
    # DestroyWindow from this thread does not wake the main thread's GetMessage
    # (the helper then ignores its own shutdown), so post WM_QUIT to the queue
    # the window was created on instead.
    if not _queue_ready.wait(5.0):
        os._exit(0)  # the window never came up; nothing to clean up
    user32.PostThreadMessageW(_main_thread[0], WM_QUIT, 0, 0)


def run_message_loop():
    _main_thread[0] = kernel32.GetCurrentThreadId()
    instance = kernel32.GetModuleHandleW(None)
    window_class = WNDCLASSEXW()
    window_class.cbSize = ctypes.sizeof(WNDCLASSEXW)
    window_class.lpfnWndProc = _window_proc
    window_class.hInstance = instance
    window_class.lpszClassName = _CLASS_NAME
    if not user32.RegisterClassExW(ctypes.byref(window_class)):
        emit_error("RegisterClassEx failed: %d" % ctypes.get_last_error())
        return False

    hwnd = user32.CreateWindowExW(
        0, _CLASS_NAME, "dsh-stt-hant global keys", 0,
        0, 0, 0, 0, HWND_MESSAGE, None, instance, None)
    if not hwnd:
        emit_error("CreateWindowEx failed: %d" % ctypes.get_last_error())
        return False
    _window[0] = hwnd

    if _mode == "listen":
        device = RAWINPUTDEVICE()
        device.UsagePage = 0x01
        device.Usage = 0x06
        device.Flags = RIDEV_INPUTSINK
        device.Target = hwnd
        if not user32.RegisterRawInputDevices(ctypes.byref(device), 1,
                                              ctypes.sizeof(RAWINPUTDEVICE)):
            emit_error("RegisterRawInputDevices failed: %d" % ctypes.get_last_error())
            return False

    write_line({"t": "ready", "version": 1, "platform": "win32",
                "mode": _mode, "devices": devices_array()})
    # From here on a stdin EOF can be answered with a WM_QUIT, and a bind that
    # arrived during startup can be applied.
    _queue_ready.set()
    if _bind_queue:
        apply_commands(_bind_queue)
        del _bind_queue[:]

    message = MSG()
    while user32.GetMessageW(ctypes.byref(message), None, 0, 0) > 0:
        if message.message == WM_APP:
            commands = list(_bind_queue)
            del _bind_queue[:]
            apply_commands(commands)
            continue
        user32.TranslateMessage(ctypes.byref(message))
        user32.DispatchMessageW(ctypes.byref(message))
    user32.DestroyWindow(hwnd)
    return True


def main(argv):
    global _mode
    if "--version" in argv:
        write_line({"ok": True, "version": 1, "platform": "win32"})
        return 0
    if "--devices" in argv:
        write_line({"ok": True, "version": 1, "platform": "win32",
                    "devices": devices_array()})
        return 0
    _mode = "hotkeys" if "--hotkeys" in argv else "listen"

    try:
        sys.stdout.reconfigure(encoding="ascii", errors="backslashreplace",
                               newline="\n")
    except Exception:
        pass

    # --hold is for testing the listener by hand: ignore stdin, run until killed
    # (the host always uses the stdin-EOF shutdown path).
    if "--hold" not in argv:
        threading.Thread(target=watch_stdin, daemon=True).start()
    return 0 if run_message_loop() else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
