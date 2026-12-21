#!/usr/bin/env python3
"""Read and operate an explicitly identified Codex Desktop console on Windows."""

import argparse
import ctypes as ct
import getpass
import json
import os
from pathlib import Path
import subprocess
import sys
from ctypes import wintypes as w


if os.name != "nt":
    raise SystemExit("This helper requires Windows.")


class ConsoleError(RuntimeError):
    pass


class Coord(ct.Structure):
    _fields_ = [("X", ct.c_short), ("Y", ct.c_short)]


class SmallRect(ct.Structure):
    _fields_ = [
        ("Left", ct.c_short), ("Top", ct.c_short),
        ("Right", ct.c_short), ("Bottom", ct.c_short),
    ]


class ConsoleInfo(ct.Structure):
    _fields_ = [
        ("size", Coord), ("cursor", Coord), ("attributes", w.WORD),
        ("window", SmallRect), ("maxWindow", Coord),
    ]


class KeyEvent(ct.Structure):
    _fields_ = [
        ("down", w.BOOL), ("repeat", w.WORD), ("vkey", w.WORD),
        ("scan", w.WORD), ("char", w.WORD), ("control", w.DWORD),
    ]


class Event(ct.Union):
    _fields_ = [("key", KeyEvent), ("padding", ct.c_byte * 16)]


class InputRecord(ct.Structure):
    _fields_ = [("type", w.WORD), ("event", Event)]


class ProcessEntry(ct.Structure):
    _fields_ = [
        ("size", w.DWORD), ("usage", w.DWORD), ("pid", w.DWORD),
        ("heap", ct.c_size_t), ("module", w.DWORD), ("threads", w.DWORD),
        ("parent_pid", w.DWORD), ("priority", w.LONG),
        ("flags", w.DWORD), ("exe", w.WCHAR * 260),
    ]


class SidAndAttributes(ct.Structure):
    _fields_ = [("sid", ct.c_void_p), ("attributes", w.DWORD)]


kernel = ct.WinDLL("kernel32", use_last_error=True)
user = ct.WinDLL("user32", use_last_error=True)
security = ct.WinDLL("advapi32", use_last_error=True)


def bind(library, name, result, *args):
    function = getattr(library, name)
    function.restype, function.argtypes = result, args
    return function


close_handle = bind(kernel, "CloseHandle", w.BOOL, w.HANDLE)
free_console = bind(kernel, "FreeConsole", w.BOOL)
attach_console = bind(kernel, "AttachConsole", w.BOOL, w.DWORD)
get_console_processes = bind(kernel, "GetConsoleProcessList", w.DWORD, ct.POINTER(w.DWORD), w.DWORD)
create_file = bind(kernel, "CreateFileW", w.HANDLE, w.LPCWSTR, w.DWORD, w.DWORD, ct.c_void_p, w.DWORD, w.DWORD, w.HANDLE)
get_buffer_info = bind(kernel, "GetConsoleScreenBufferInfo", w.BOOL, w.HANDLE, ct.POINTER(ConsoleInfo))
read_chars = bind(kernel, "ReadConsoleOutputCharacterW", w.BOOL, w.HANDLE, w.LPWSTR, w.DWORD, Coord, ct.POINTER(w.DWORD))
write_input = bind(kernel, "WriteConsoleInputW", w.BOOL, w.HANDLE, ct.POINTER(InputRecord), w.DWORD, ct.POINTER(w.DWORD))
create_snapshot = bind(kernel, "CreateToolhelp32Snapshot", w.HANDLE, w.DWORD, w.DWORD)
process_first = bind(kernel, "Process32FirstW", w.BOOL, w.HANDLE, ct.POINTER(ProcessEntry))
process_next = bind(kernel, "Process32NextW", w.BOOL, w.HANDLE, ct.POINTER(ProcessEntry))
open_process = bind(kernel, "OpenProcess", w.HANDLE, w.DWORD, w.BOOL, w.DWORD)
current_process = bind(kernel, "GetCurrentProcess", w.HANDLE)
get_process_times = bind(kernel, "GetProcessTimes", w.BOOL, w.HANDLE, *([ct.POINTER(w.FILETIME)] * 4))
get_process_path = bind(kernel, "QueryFullProcessImageNameW", w.BOOL, w.HANDLE, w.DWORD, w.LPWSTR, ct.POINTER(w.DWORD))
get_session_id = bind(kernel, "ProcessIdToSessionId", w.BOOL, w.DWORD, ct.POINTER(w.DWORD))
open_process_token = bind(security, "OpenProcessToken", w.BOOL, w.HANDLE, w.DWORD, ct.POINTER(w.HANDLE))
get_token_info = bind(security, "GetTokenInformation", w.BOOL, w.HANDLE, w.DWORD, ct.c_void_p, w.DWORD, ct.POINTER(w.DWORD))
get_sid_length = bind(security, "GetLengthSid", w.DWORD, ct.c_void_p)
get_sid_count = bind(security, "GetSidSubAuthorityCount", ct.POINTER(ct.c_ubyte), ct.c_void_p)
get_sid_subauthority = bind(security, "GetSidSubAuthority", ct.POINTER(w.DWORD), ct.c_void_p, w.DWORD)
is_token_restricted = bind(security, "IsTokenRestricted", w.BOOL, w.HANDLE)
vk_key_scan = bind(user, "VkKeyScanW", ct.c_short, w.WCHAR)
map_virtual_key = bind(user, "MapVirtualKeyW", w.UINT, w.UINT, w.UINT)


INVALID_HANDLE = ct.c_void_p(-1).value
SHELL_NAMES = {"powershell.exe", "pwsh.exe", "cmd.exe"}
SPECIAL_KEYS = {
    "enter": (0x0D, 0x0D, 0),
    "tab": (0x09, 0x09, 0),
    "esc": (0x1B, 0x1B, 0),
    "escape": (0x1B, 0x1B, 0),
    "backspace": (0x08, 0x08, 0),
    "up": (0x26, 0, 0x100),
    "down": (0x28, 0, 0x100),
    "left": (0x25, 0, 0x100),
    "right": (0x27, 0, 0x100),
    "home": (0x24, 0, 0x100),
    "end": (0x23, 0, 0x100),
    "pageup": (0x21, 0, 0x100),
    "pagedown": (0x22, 0, 0x100),
    "delete": (0x2E, 0, 0x100),
}


def require(success):
    if not success:
        raise ct.WinError(ct.get_last_error())


def check_permission_profile():
    # A visible app console may run outside the sandbox of an ordinary exec tool.
    profile = os.environ.get("CODEX_PERMISSION_PROFILE", "").lstrip(":")
    if profile != "danger-full-access":
        raise ConsoleError("The active Codex permission profile does not establish unrestricted console access. Use the permitted native terminal or approval workflow.")


def process_table():
    snapshot = create_snapshot(2, 0)  # TH32CS_SNAPPROCESS
    require(snapshot != INVALID_HANDLE)
    try:
        entry = ProcessEntry()
        entry.size = ct.sizeof(entry)
        require(process_first(snapshot, ct.byref(entry)))
        processes = {}
        while True:
            processes[entry.pid] = (entry.parent_pid, entry.exe.lower())
            if not process_next(snapshot, ct.byref(entry)):
                if ct.get_last_error() != 18:  # ERROR_NO_MORE_FILES
                    raise ct.WinError(ct.get_last_error())
                return processes
    finally:
        close_handle(snapshot)


def process_details(handle, pid):
    path = ct.create_unicode_buffer(32768)
    size = w.DWORD(len(path))
    require(get_process_path(handle, 0, path, ct.byref(size)))
    created, exited, kernel_time, user_time = (w.FILETIME() for _ in range(4))
    require(get_process_times(handle, ct.byref(created), ct.byref(exited), ct.byref(kernel_time), ct.byref(user_time)))
    creation_time = (created.dwHighDateTime << 32) | created.dwLowDateTime
    session = w.DWORD()
    require(get_session_id(pid, ct.byref(session)))
    return {
        "pid": pid, "image": path.value, "created": creation_time,
        "session": session.value, "target": f"{pid}:{creation_time:016x}",
    }


def token_buffer(token, info_class):
    size = w.DWORD()
    get_token_info(token, info_class, None, 0, ct.byref(size))
    require(size.value > 0)
    buffer = ct.create_string_buffer(size.value)
    require(get_token_info(token, info_class, buffer, size.value, ct.byref(size)))
    return buffer


def token_details(process):
    token = w.HANDLE()
    require(open_process_token(process, 0x0008, ct.byref(token)))  # TOKEN_QUERY
    try:
        user_info = token_buffer(token, 1)  # TokenUser
        user_sid = ct.cast(user_info, ct.POINTER(SidAndAttributes)).contents.sid
        sid = ct.string_at(user_sid, get_sid_length(user_sid))
        integrity_info = token_buffer(token, 25)  # TokenIntegrityLevel
        integrity_sid = ct.cast(integrity_info, ct.POINTER(SidAndAttributes)).contents.sid
        count = get_sid_count(integrity_sid).contents.value
        integrity = get_sid_subauthority(integrity_sid, count - 1).contents.value
        elevated = bool(w.DWORD.from_buffer(token_buffer(token, 20)).value)  # TokenElevation
        app_container = bool(w.DWORD.from_buffer(token_buffer(token, 29)).value)  # TokenIsAppContainer
        return sid, integrity, elevated, bool(is_token_restricted(token)), app_container
    finally:
        close_handle(token)


def check_tokens(handle):
    caller = token_details(current_process())
    target = token_details(handle)
    if caller[3] or caller[4]:
        raise ConsoleError("The controller has a restricted or AppContainer token.")
    if caller[0] != target[0] or target[1] > caller[1]:
        raise ConsoleError("The requested console belongs to another user or has higher integrity.")
    return {"elevated": target[2], "integrity": target[1]}


def is_desktop_parent(image):
    path = Path(image)
    name = path.name.lower()
    if name == "chatgpt.exe":
        return "openai" in str(path).lower() or path.parent.name.lower() == "chatgpt"
    return name == "codex.exe" and path.parent.name.lower() == "app" and "openai" in str(path).lower()


def terminal_details(pid, processes, handle):
    parent_pid, name = processes.get(pid, (0, ""))
    if name not in SHELL_NAMES:
        raise ConsoleError("The target is not a supported local terminal shell.")
    parent_handle = open_process(0x1000, False, parent_pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    require(parent_handle)
    try:
        parent = process_details(parent_handle, parent_pid)
    finally:
        close_handle(parent_handle)
    target = process_details(handle, pid)
    session = w.DWORD()
    require(get_session_id(os.getpid(), ct.byref(session)))
    if not is_desktop_parent(parent["image"]) or parent["created"] > target["created"]:
        raise ConsoleError("The shell is not owned by the recognized Codex Desktop GUI process.")
    if target["session"] != session.value or parent["session"] != session.value:
        raise ConsoleError("The target belongs to another Windows session.")
    return {**target, "parent_pid": parent_pid, "shell": name, **check_tokens(handle)}


def discover_terminals():
    processes = process_table()
    terminals = []
    for pid, (parent_pid, name) in processes.items():
        if name not in SHELL_NAMES or processes.get(parent_pid, (0, ""))[1] not in {"chatgpt.exe", "codex.exe"}:
            continue
        handle = open_process(0x1000, False, pid)
        if not handle:
            continue
        try:
            terminals.append(terminal_details(pid, processes, handle))
        except (ConsoleError, OSError):
            # Background PTYs and unrelated shells are not candidate app terminals.
            continue
        finally:
            close_handle(handle)
    return sorted(terminals, key=lambda item: item["created"])


def verify_target(target_id):
    try:
        pid_text, creation_text = target_id.split(":", 1)
        pid, created = int(pid_text), int(creation_text, 16)
        if pid <= 0 or created <= 0:
            raise ValueError
    except (ValueError, AttributeError):
        raise ConsoleError("Use the complete target identifier returned by list or match.") from None
    handle = open_process(0x1000, False, pid)
    require(handle)
    try:
        if process_details(handle, pid)["created"] != created:
            raise ConsoleError("The terminal process identity has changed. Discover and match again.")
        details = terminal_details(pid, process_table(), handle)
    except Exception:
        close_handle(handle)
        raise
    return handle, details


def console_processes():
    processes = (w.DWORD * 64)()
    count = get_console_processes(processes, len(processes))
    require(count > 0)
    if count > len(processes):
        processes = (w.DWORD * count)()
        count = get_console_processes(processes, len(processes))
        require(0 < count <= len(processes))
    return processes[:count]


def open_console_device(name, access):
    handle = create_file(name, access, 3, None, 3, 0, None)
    require(handle != INVALID_HANDLE)
    return handle


def read_screen(handle):
    info = ConsoleInfo()
    require(get_buffer_info(handle, ct.byref(info)))
    rows = []
    for row in range(info.window.Top, info.window.Bottom + 1):
        width = info.window.Right - info.window.Left + 1
        buffer = ct.create_unicode_buffer(width + 1)
        count = w.DWORD()
        require(read_chars(handle, buffer, width, Coord(info.window.Left, row), ct.byref(count)))
        rows.append(ct.string_at(buffer, count.value * 2).decode("utf-16-le", "replace").rstrip())
    cursor_row = info.cursor.Y - info.window.Top
    return {
        "size": [info.size.X, info.size.Y],
        "window": [info.window.Left, info.window.Top, info.window.Right, info.window.Bottom],
        "cursor": [info.cursor.X, info.cursor.Y],
        "cursor_line": rows[cursor_row] if 0 <= cursor_row < len(rows) else None,
        "screen": rows,
    }


def make_key_events(vkey, char, control):
    scan = map_virtual_key(vkey, 0)
    return [InputRecord(1, Event(key=KeyEvent(down, 1, vkey, scan, char, control)))
            for down in (True, False)]


def text_events(text):
    records = []
    for character in text:
        if ord(character) < 32 or ord(character) == 127:
            raise ConsoleError("Send control characters with the key command.")
        mapped = vk_key_scan(character) if ord(character) <= 0xFFFF else -1
        if mapped == -1:
            encoded = character.encode("utf-16-le")
            for index in range(0, len(encoded), 2):
                records.extend(make_key_events(0xE7, int.from_bytes(encoded[index:index + 2], "little"), 0))
            continue
        modifier = mapped >> 8
        control = ((0x10 if modifier & 1 else 0) |
                   (0x8 if modifier & 2 else 0) |
                   (0x2 if modifier & 4 else 0))
        records.extend(make_key_events(mapped & 0xFF, ord(character), control))
    return records


def named_key_events(name):
    name = name.lower().replace("+", "-")
    if name in SPECIAL_KEYS:
        return make_key_events(*SPECIAL_KEYS[name])
    if name.startswith("ctrl-") and len(name) == 6 and "a" <= name[-1] <= "z":
        vkey = ord(name[-1].upper())
        return make_key_events(vkey, vkey - 64, 0x8)
    if name.startswith("f") and name[1:].isdigit() and 1 <= int(name[1:]) <= 12:
        return make_key_events(0x6F + int(name[1:]), 0, 0)
    raise ConsoleError(f"Unknown key: {name}")


def check_screen(screen, request):
    expected = request.get("expect_line")
    if expected is not None and screen["cursor_line"] != expected.rstrip():
        raise ConsoleError("The current cursor line changed. Read the terminal again before sending input.")
    contents = "\n".join(screen["screen"])
    if any(needle not in contents for needle in request.get("expect_contains", [])):
        raise ConsoleError("The expected screen content changed. Read the terminal again before sending input.")


def operate(request):
    check_permission_profile()
    action = request["action"]
    if action not in {"read", "text", "line", "key", "secret"}:
        raise ConsoleError("Unsupported action.")
    if action in {"line", "secret"} and request.get("expect_line") is None:
        raise ConsoleError("A freshly observed cursor line is required for line and secret input.")
    process_handle, details = verify_target(request["target"])
    handles = []
    attached = False
    try:
        free_console()
        require(attach_console(details["pid"]))
        attached = True
        if details["pid"] not in console_processes():
            raise ConsoleError("The requested shell is not attached to this console.")
        output = open_console_device("CONOUT$", 0x80000000)  # GENERIC_READ
        handles.append(output)
        screen = read_screen(output)
        if action == "read":
            return {**details, **screen}

        check_screen(screen, request)
        if action == "key":
            records = []
            for key in request["keys"]:
                records.extend(named_key_events(key))
        else:
            records = text_events(request["text"])
            if action in {"line", "secret"}:
                records.extend(named_key_events("enter"))

        if records:
            input_handle = open_console_device("CONIN$", 0x40000000)  # GENERIC_WRITE
            handles.append(input_handle)
            array = (InputRecord * len(records))(*records)
            written = w.DWORD()
            if not write_input(input_handle, array, len(array), ct.byref(written)) or written.value != len(array):
                raise ConsoleError("Console input may be incomplete. Read the screen before any retry.")
        result = {"target": details["target"], "action": action, "submitted": True}
        if action != "secret":
            result["input_events"] = len(records)
        return result
    finally:
        for handle in handles:
            close_handle(handle)
        if attached:
            free_console()
        close_handle(process_handle)


def run_worker(request):
    # The child has redirected pipes. Attaching it never detaches the calling shell,
    # including when the caller is collecting an interactive password.
    try:
        result = subprocess.run(
            [sys.executable, str(Path(__file__).resolve()), "--worker"],
            input=json.dumps(request, ensure_ascii=True), encoding="utf-8",
            capture_output=True, creationflags=subprocess.CREATE_NO_WINDOW, timeout=12,
        )
    except subprocess.TimeoutExpired:
        raise ConsoleError("The console helper timed out. Read the screen before retrying input.") from None
    try:
        response = json.loads(result.stdout)
    except json.JSONDecodeError:
        raise ConsoleError("The console helper returned no valid result. Read the target before retrying input.") from None
    if result.returncode or "error" in response:
        raise ConsoleError(response.get("error", "The console helper failed."))
    return response


def match_terminals(line, contains):
    matches = []
    for candidate in discover_terminals():
        try:
            screen = run_worker({"action": "read", "target": candidate["target"]})
            check_screen(screen, {"expect_line": line, "expect_contains": contains})
        except ConsoleError:
            continue
        matches.append(candidate)
    return matches


def add_target_argument(parser):
    parser.add_argument("--target", required=True, help="Complete PID:creation-time identifier from list or match")


def add_screen_arguments(parser, require_line=False):
    parser.add_argument("--expect-line", required=require_line, help="Exact cursor line from a fresh read")
    parser.add_argument("--expect-contains", action="append", default=[], help="Literal text expected in the current visible screen")


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("list", help="List recognized Codex Desktop shell processes")
    match = commands.add_parser("match", help="Find the app console matching current visible terminal text")
    match.add_argument("--line", help="Exact current cursor line")
    match.add_argument("--contains", action="append", default=[], help="Additional literal text on screen")
    read = commands.add_parser("read", help="Read the current screen and cursor")
    add_target_argument(read)
    for action, help_text in (("text", "Type text"), ("line", "Type a command and Enter")):
        command = commands.add_parser(action, help=help_text)
        add_target_argument(command)
        add_screen_arguments(command, require_line=action == "line")
        command.add_argument("--text", required=True)
    key = commands.add_parser("key", help="Send named keys in the specified order")
    add_target_argument(key)
    add_screen_arguments(key)
    key.add_argument("keys", nargs="+")
    secret = commands.add_parser("secret", help="Type a password from a hidden prompt or environment variable and Enter")
    add_target_argument(secret)
    add_screen_arguments(secret, require_line=True)
    secret.add_argument("--env", help="Name of an already populated secret environment variable")
    return parser.parse_args()


def emit(value):
    print(json.dumps(value, ensure_ascii=False))


def main():
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    if sys.argv[1:] == ["--worker"]:
        try:
            emit(operate(json.load(sys.stdin)))
        except (ConsoleError, OSError, ValueError, KeyError) as error:
            emit({"error": str(error)})
            return 1
        return 0

    args = parse_args()
    check_permission_profile()
    if args.action == "list":
        emit({"terminals": discover_terminals()})
        return 0
    if args.action == "match":
        if args.line is None and not args.contains:
            raise ConsoleError("Match using the current thread's actual visible prompt or screen text.")
        matches = match_terminals(args.line, args.contains)
        emit({"matches": matches, "unique": len(matches) == 1})
        return 0 if len(matches) == 1 else 2

    request = vars(args).copy()
    if args.action == "secret":
        if args.env:
            if args.env not in os.environ:
                raise ConsoleError("The named secret environment variable is missing.")
            request["text"] = os.environ[args.env]
        else:
            if not sys.stdin.isatty():
                raise ConsoleError("A non-echoing input terminal or a secret environment variable is required.")
            request["text"] = getpass.getpass("Target terminal password: ")
    emit(run_worker(request))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ConsoleError, OSError, ValueError, EOFError) as error:
        print(json.dumps({"error": str(error)}, ensure_ascii=False))
        sys.exit(1)
