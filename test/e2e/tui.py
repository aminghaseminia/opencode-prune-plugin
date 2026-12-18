#!/usr/bin/env python3
"""Real end-to-end test of the TUI part of opencode-prune-plugin.

Runs an isolated OpenCode v2.2 server, seeds root and child chats through the
HTTP API, backdates them in the isolated database, then drives the actual
`opencode --server` terminal UI through a pseudo-terminal. Uses only the Python
standard library.

What it proves:
  1. /prune opens the threshold picker.
  2. Choosing "Older than 30 days" shows the matching chats (oldest first,
     child chats excluded) and Escape cancels without deleting anything.
  3. Confirming with Right + Enter deletes the confirmed chats, cascades child
     chats, keeps fresh chats, and shows the success toast.
  4. "Custom cutoff…" accepts 5d and deletes the 10-day chat.
  5. Running it again reports "No old chats".
"""

from __future__ import annotations

import base64
import fcntl
import json
import os
import pty
import re
import select
import shutil
import signal
import socket
import sqlite3
import struct
import subprocess
import sys
import tempfile
import termios
import time
import urllib.error
import urllib.request

PASSWORD = "testpass"
AUTH = "Basic " + base64.b64encode(f"opencode:{PASSWORD}".encode()).decode()
DAY = 86_400_000
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
PLUGIN_PATH = os.path.abspath(os.environ.get("E2E_PLUGIN_PATH", REPO_ROOT))
KEEP = os.environ.get("E2E_KEEP") == "1"


def resolve_opencode() -> str:
    if os.environ.get("OPENCODE_BIN"):
        return os.environ["OPENCODE_BIN"]
    return shutil.which("opencode") or "/opt/homebrew/bin/opencode"


OPENCODE_BIN = resolve_opencode()
ANSI_RE = re.compile(
    rb"\x1b\][^\x07]*(?:\x07|\x1b\\)"  # OSC
    rb"|\x1b\[[0-?]*[ -/]*[@-~]"  # CSI
    rb"|\x1b[()][A-Za-z0-9]"  # charset
    rb"|\x1b[@-_]"  # other ESC
)


def strip_ansi(data: bytes) -> str:
    text = ANSI_RE.sub(b"", data).decode("utf-8", "replace")
    return "".join(ch for ch in text if ch in "\n\t" or ord(ch) >= 32)


def free_port() -> int:
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


def tail(text: str, lines: int = 60) -> str:
    return "\n".join(text.splitlines()[-lines:])


class Harness:
    def __init__(self) -> None:
        self.base = tempfile.mkdtemp(prefix="opencode-prune-tui-e2e-")
        self.work = os.path.join(self.base, "work")
        self.other = os.path.join(self.base, "other-project")
        self.home = os.path.join(self.base, "home")
        self.config = os.path.join(self.base, "config")
        self.data = os.path.join(self.base, "data")
        self.cache = os.path.join(self.base, "cache")
        self.state = os.path.join(self.base, "state")
        self.tmp = os.path.join(self.base, "tmp")
        self.logs = os.path.join(self.base, "logs")
        self.port = free_port()
        self.url = f"http://127.0.0.1:{self.port}"
        self.server: subprocess.Popen[bytes] | None = None
        self.server_log_path = os.path.join(self.logs, "serve.log")
        self.ids: dict[str, str] = {}

    @property
    def env(self) -> dict[str, str]:
        env = dict(os.environ)
        env.update(
            {
                "HOME": self.home,
                "PATH": f"{os.path.dirname(OPENCODE_BIN)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
                "TMPDIR": self.tmp,
                "XDG_CONFIG_HOME": self.config,
                "XDG_DATA_HOME": self.data,
                "XDG_CACHE_HOME": self.cache,
                "XDG_STATE_HOME": self.state,
                "OPENCODE_PASSWORD": PASSWORD,
                "NO_COLOR": "1",
                "CI": "1",
            }
        )
        return env

    @property
    def db_path(self) -> str:
        return os.path.join(self.data, "opencode", "opencode.db")

    def setup(self) -> None:
        for path in (
            self.work,
            self.other,
            self.home,
            os.path.join(self.config, "opencode"),
            self.data,
            self.cache,
            self.state,
            self.tmp,
            self.logs,
        ):
            os.makedirs(path, exist_ok=True)
        config = {"$schema": "https://opencode.ai/config.json", "plugins": [PLUGIN_PATH]}
        with open(os.path.join(self.config, "opencode", "opencode.json"), "w", encoding="utf-8") as handle:
            json.dump(config, handle, indent=2)
            handle.write("\n")

    def api(self, method: str, path: str, body: dict | None = None) -> tuple[int, object]:
        data = None if body is None else json.dumps(body).encode()
        request = urllib.request.Request(self.url + path, data=data, method=method)
        request.add_header("Authorization", AUTH)
        if data is not None:
            request.add_header("Content-Type", "application/json")
        try:
            with urllib.request.urlopen(request, timeout=20) as response:
                raw = response.read()
                status = response.status
        except urllib.error.HTTPError as error:
            raw = error.read()
            status = error.code
        if not raw:
            return status, None
        try:
            return status, json.loads(raw)
        except json.JSONDecodeError:
            return status, raw.decode("utf-8", "replace")

    def start_server(self) -> None:
        log = open(self.server_log_path, "ab")
        self.server = subprocess.Popen(
            [OPENCODE_BIN, "serve", "--hostname", "127.0.0.1", "--port", str(self.port)],
            cwd=self.work,
            env=self.env,
            stdout=log,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        deadline = time.time() + 45
        while time.time() < deadline:
            if self.server.poll() is not None:
                raise RuntimeError("opencode serve exited early:\n" + self.read_server_log())
            try:
                status, _ = self.api("GET", "/api/info")
                if status == 200:
                    break
            except OSError:
                pass
            time.sleep(0.15)
        else:
            raise RuntimeError("server did not become ready")

    def wait_for_plugin(self) -> dict:
        deadline = time.time() + 30
        last: object = None
        while time.time() < deadline:
            status, body = self.api("GET", "/api/plugin")
            if status == 200 and isinstance(body, dict):
                last = body
                info = next((item for item in body.get("data", []) if item.get("id") == "prune"), None)
                if info and info.get("state", {}).get("status") == "active":
                    return info
                if info and info.get("state", {}).get("status") == "failed":
                    raise RuntimeError(f"plugin failed to load: {info}")
            time.sleep(0.2)
        raise RuntimeError(f"plugin did not become active: {str(last)[:600]}")

    def stop_server(self) -> None:
        if not self.server:
            return
        if self.server.poll() is None:
            try:
                os.killpg(self.server.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                self.server.wait(timeout=5)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(self.server.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                self.server.wait(timeout=3)
        self.server = None

    def read_server_log(self) -> str:
        try:
            with open(self.server_log_path, "r", encoding="utf-8", errors="replace") as handle:
                return tail(handle.read(), 40)
        except OSError:
            return "<no serve log>"

    def seed(self) -> None:
        def create(title: str, directory: str, parent_id: str | None = None) -> str:
            payload: dict = {"title": title, "location": {"directory": directory}}
            if parent_id:
                payload["parentID"] = parent_id
            status, body = self.api("POST", "/api/session", payload)
            if status != 200 or not isinstance(body, dict):
                raise RuntimeError(f"create {title} failed: HTTP {status} {body}")
            session_id = body["data"]["id"]
            self.ids[title] = session_id
            return session_id

        create("TUI Old 10d", self.work)
        parent = create("TUI Old 40d", self.work)
        create("TUI Old 40d Child", self.work, parent)
        create("TUI Old 400d", self.other)
        create("TUI Fresh", self.work)

    def backdate(self) -> None:
        self.stop_server()
        now = int(time.time() * 1000)
        updates = [
            ("TUI Old 10d", now - 10 * DAY),
            ("TUI Old 40d", now - 40 * DAY),
            ("TUI Old 40d Child", now - 40 * DAY + 1),
            ("TUI Old 400d", now - 400 * DAY),
        ]
        connection = sqlite3.connect(self.db_path)
        try:
            for title, updated in updates:
                connection.execute(
                    "UPDATE session_v2 SET time_updated = ?, time_created = ? WHERE id = ?",
                    (updated, updated, self.ids[title]),
                )
            connection.commit()
            rows = connection.execute(
                "SELECT title, time_updated FROM session_v2 ORDER BY time_updated"
            ).fetchall()
        finally:
            connection.close()
        assert [row[0] for row in rows] == [
            "TUI Old 400d",
            "TUI Old 40d",
            "TUI Old 40d Child",
            "TUI Old 10d",
            "TUI Fresh",
        ], f"unexpected backdated rows: {rows}"
        self.start_server()
        self.wait_for_plugin()

    def wait_roots(self, expected: list[str], timeout: float = 10) -> None:
        deadline = time.time() + timeout
        roots: list[str] = []
        while time.time() < deadline:
            roots = self.roots()
            if roots == expected:
                return
            time.sleep(0.2)
        raise AssertionError(f"timed out waiting for roots {expected}, got {roots}")

    def roots(self) -> list[str]:
        status, body = self.api("GET", "/api/session?parentID=null&limit=500")
        assert status == 200 and isinstance(body, dict), f"list failed: {status} {body}"
        return sorted(item.get("title", "") for item in body["data"])

    def cleanup(self) -> None:
        self.stop_server()
        if not KEEP:
            shutil.rmtree(self.base, ignore_errors=True)
        else:
            print(f"[tui-e2e] artifacts kept at {self.base}")


class Terminal:
    def __init__(self, argv: list[str], cwd: str, env: dict[str, str], rows: int = 40, cols: int = 120) -> None:
        self.rows = rows
        self.cols = cols
        self.master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
        tui_env = dict(env)
        tui_env.pop("NO_COLOR", None)
        tui_env.pop("CI", None)
        tui_env.update({"TERM": "xterm-256color", "COLORTERM": "truecolor", "LANG": "en_US.UTF-8"})
        self.proc = subprocess.Popen(
            argv,
            cwd=cwd,
            env=tui_env,
            stdin=slave,
            stdout=slave,
            stderr=slave,
            start_new_session=True,
            close_fds=True,
        )
        os.close(slave)
        self.buffer = ""
        self.mark = 0
        self.pending = b""
        self.raw_tail = bytearray()

    def _read_once(self, timeout: float) -> bool:
        ready, _, _ = select.select([self.master], [], [], timeout)
        if not ready:
            return False
        try:
            data = os.read(self.master, 65536)
        except OSError:
            return False
        if not data:
            return False
        self.raw_tail.extend(data)
        if len(self.raw_tail) > 200_000:
            del self.raw_tail[: len(self.raw_tail) - 100_000]
        # Keep an escape sequence that was split across reads for the next pass.
        data = self.pending + data
        cut = len(data)
        esc = data.rfind(b"\x1b")
        if esc != -1:
            seq = data[esc:]
            incomplete = False
            if seq.startswith(b"\x1b["):
                incomplete = re.search(rb"[\x40-\x7e]", seq[2:]) is None
            elif seq.startswith(b"\x1b]"):
                incomplete = b"\x07" not in seq and b"\x1b\\" not in seq
            else:
                incomplete = len(seq) < 3
            if incomplete:
                cut = esc
        self.pending = data[cut:]
        self.buffer += strip_ansi(data[:cut])
        return True

    def wait_for(self, needle: str, timeout: float = 15) -> str:
        deadline = time.time() + timeout
        while time.time() < deadline:
            found = self.buffer.find(needle, self.mark)
            if found >= 0:
                end = found + len(needle)
                segment = self.buffer[self.mark : end]
                self.mark = end
                return segment
            self._read_once(0.1)
        segment = self.buffer[self.mark :]
        raise AssertionError(
            f"timed out waiting for {needle!r}\n--- recent terminal text ---\n{tail(segment, 40)}\n--- full tail ---\n{tail(self.buffer, 60)}"
        )

    def expect_absent(self, needle: str, seconds: float = 0.5) -> None:
        deadline = time.time() + seconds
        while time.time() < deadline:
            self._read_once(0.1)
        segment = self.buffer[self.mark :]
        if needle in segment:
            raise AssertionError(f"did not expect {needle!r} in terminal output:\n{tail(segment, 40)}")
        self.mark = len(self.buffer)

    def drain(self, seconds: float = 0.4) -> str:
        deadline = time.time() + seconds
        while time.time() < deadline:
            self._read_once(0.05)
        segment = self.buffer[self.mark :]
        self.mark = len(self.buffer)
        return segment

    def send(self, data: bytes) -> None:
        os.write(self.master, data)

    def send_text(self, text: str) -> None:
        self.send(text.encode())

    def key(self, name: str, times: int = 1) -> None:
        keys = {
            "enter": b"\r",
            "escape": b"\x1b",
            "right": b"\x1b[C",
            "left": b"\x1b[D",
            "up": b"\x1b[A",
            "down": b"\x1b[B",
            "ctrl+c": b"\x03",
        }
        for _ in range(times):
            self.send(keys[name])
            time.sleep(0.12)

    def close(self) -> None:
        if self.proc.poll() is None:
            try:
                os.write(self.master, b"\x03")
                self.drain(0.4)
                if self.proc.poll() is None:
                    os.write(self.master, b"\x03")
                    self.proc.wait(timeout=2)
            except (OSError, subprocess.TimeoutExpired):
                pass
        for sig in (signal.SIGTERM, signal.SIGKILL):
            if self.proc.poll() is not None:
                break
            try:
                os.killpg(self.proc.pid, sig)
                self.proc.wait(timeout=2)
            except (ProcessLookupError, PermissionError, subprocess.TimeoutExpired):
                try:
                    self.proc.terminate()
                except OSError:
                    pass
        try:
            os.close(self.master)
        except OSError:
            pass


def check(condition: bool, message: str) -> None:
    if not condition:
        raise AssertionError(message)


def run_flow(harness: Harness) -> None:
    tui = Terminal([OPENCODE_BIN, "--server", harness.url], harness.work, harness.env)
    try:
        tui.wait_for("Ask anything", timeout=30)
        tui.drain(0.5)

        # ---------------------------------------------------------- cancel flow
        tui.send_text("/prune")
        tui.wait_for("Review and delete chats whose latest update is older")
        tui.key("enter")
        tui.wait_for("Prune old sessions")
        tui.wait_for("Older than 30 days")
        tui.wait_for("Custom cutoff")
        tui.key("down", 3)
        tui.key("enter")
        tui.wait_for("Delete 2 chats?", timeout=10)
        tui.wait_for("This also deletes their")
        tui.wait_for("subagent sessions and cannot be undone.")
        tui.wait_for("TUI Old 400d")
        tui.wait_for("TUI Old 40d")
        review_text = tui.drain(0.4)
        check("TUI Old 10d" not in review_text, "10-day chat must not be listed for a 30-day cutoff")
        check("TUI Fresh" not in review_text, "fresh chat must not be listed")
        tui.key("escape")
        tui.drain(0.6)
        check(
            harness.roots() == ["TUI Fresh", "TUI Old 10d", "TUI Old 400d", "TUI Old 40d"],
            f"Escape must cancel without deleting; roots={harness.roots()}",
        )
        print("[tui-e2e] picker + review        shows 2 matching chats, excludes child/fresh, Escape cancels safely")

        # ----------------------------------------------------------- delete flow
        tui.send_text("/prune")
        tui.wait_for("Review and delete chats whose latest update is older")
        tui.key("enter")
        tui.wait_for("Older than 30 days")
        tui.key("down", 3)
        tui.key("enter")
        tui.wait_for("Delete 2 chats?", timeout=10)
        tui.wait_for("TUI Old 400d")
        tui.wait_for("TUI Old 40d")
        tui.drain(0.4)
        tui.key("right")
        tui.drain(0.3)
        tui.key("enter")
        tui.wait_for("Old chats pruned", timeout=10)
        tui.wait_for("Deleted 2 chats")
        tui.drain(0.3)
        check(harness.roots() == ["TUI Fresh", "TUI Old 10d"], f"unexpected roots after delete: {harness.roots()}")
        status, _ = harness.api("GET", f"/api/session/{harness.ids['TUI Old 40d Child']}")
        check(status == 404, f"child chat should be deleted with its parent, got HTTP {status}")
        status, _ = harness.api("GET", f"/api/session/{harness.ids['TUI Old 40d']}")
        check(status == 404, f"parent chat should be gone, got HTTP {status}")
        print("[tui-e2e] confirm + delete       deleted 2 old chats, cascaded the child, kept the 10-day and fresh chats")

        # ----------------------------------------------------------- custom flow
        tui.send_text("/prune")
        tui.wait_for("Review and delete chats whose latest update is older")
        tui.key("enter")
        tui.wait_for("Custom cutoff")
        tui.key("down", 6)
        tui.key("enter")
        tui.wait_for("Duration like 12h", timeout=10)
        tui.drain(0.25)
        tui.send_text("5d")
        tui.drain(0.35)
        tui.key("enter")
        tui.wait_for("Delete 1 chat?", timeout=10)
        tui.wait_for("TUI Old 10d")
        tui.drain(0.6)
        tui.key("right")
        tui.drain(0.3)
        tui.key("enter")
        # The toast reuses the same title as the previous one, so partial
        # terminal redraws only emit the changed character. Verify the effect
        # through the session API instead of waiting for "Deleted 1 chat".
        harness.wait_roots(["TUI Fresh"], timeout=10)
        tui.drain(0.3)
        status, _ = harness.api("GET", f"/api/session/{harness.ids['TUI Old 10d']}")
        check(status == 404, f"10-day chat should be deleted, got HTTP {status}")
        check(harness.roots() == ["TUI Fresh"], f"unexpected roots after custom delete: {harness.roots()}")
        print("[tui-e2e] custom cutoff         5d matched and deleted the 10-day chat")

        # -------------------------------------------------------------- no match
        tui.send_text("/prune")
        tui.wait_for("Review and delete chats whose latest update is older")
        tui.key("enter")
        tui.wait_for("Older than 30 days")
        tui.key("down", 3)
        tui.key("enter")
        tui.wait_for("No old chats", timeout=10)
        tui.wait_for("No chats last updated before")
        tui.drain(0.3)
        check(harness.roots() == ["TUI Fresh"], "no-match run must not delete anything")
        print("[tui-e2e] no matches            reported 'No old chats' and kept the fresh chat")
    finally:
        tui.close()


def main() -> int:
    harness = Harness()
    started = time.time()
    try:
        harness.setup()
        print(f"[tui-e2e] plugin         {PLUGIN_PATH}")
        print(f"[tui-e2e] opencode       {OPENCODE_BIN}")
        print(f"[tui-e2e] isolated dir   {harness.base}")
        harness.start_server()
        info = harness.wait_for_plugin()
        check(info.get("features", {}).get("tui") is True, "plugin did not report its TUI feature")
        harness.seed()
        harness.backdate()
        print(f"[tui-e2e] serve          {harness.url} (5 sessions seeded and backdated)")
        run_flow(harness)
        print(f"[tui-e2e] PASS in {time.time() - started:.1f}s")
        return 0
    except Exception as error:  # noqa: BLE001
        print(f"\n[tui-e2e] FAIL: {error}", file=sys.stderr)
        import traceback

        traceback.print_exc()
        print("--- serve log tail ---", file=sys.stderr)
        print(harness.read_server_log(), file=sys.stderr)
        log = os.path.join(harness.data, "opencode", "log", "opencode.log")
        try:
            with open(log, "r", encoding="utf-8", errors="replace") as handle:
                print("--- opencode.log tail ---", file=sys.stderr)
                print(tail(handle.read(), 80), file=sys.stderr)
        except OSError:
            pass
        return 1
    finally:
        harness.cleanup()


if __name__ == "__main__":
    sys.exit(main())
