"""Checks that OMP's inline images are really visible in Orca (Windows).

Drives a real omp in real Orca tabs against a scripted local model, whose turns
call the real `read` and `eval` tools, then judges captures of the Orca window:
every test image is one color striped with a lighter one, and passes only when
those cover the image's area on screen, stripes and all. A cell colored like the
image, which is what a viewer without images gets, has the mean of both: it does
not pass. Bytes sent count for nothing.

    python lab.py [--omp "omp"] [--runs 1] [--only SUBSTRING] [--out DIR]

Needs Pillow and numpy, and a running Orca. Uses the isolated omp profile
`imglab`. The Orca window switches tabs while it runs.
"""

import argparse
import ctypes
import json
import os
import shutil
import subprocess
import sys
import threading
import time
from ctypes import wintypes
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np
from PIL import Image

# An image is sized in whole cells, so it may come out smaller than its pixels.
NEED = 0.7
PORT = 18977
PROFILE = "imglab"
# Low enough that a whole set fits one screen, even where `read` scales small images up.
WIDTH, HEIGHT = 800, 48
FORMATS = ["png", "jpg", "webp", "webp-lossless", "webp-alpha", "gif", "webp-anim", "svg"]
# Far apart, and none is a theme color drawn in blocks.
PALETTE = {
    "png": (230, 25, 75),
    "jpg": (60, 180, 75),
    "webp": (0, 60, 220),
    "webp-lossless": (245, 130, 48),
    "webp-alpha": (145, 30, 180),
    "gif": (0, 130, 130),
    "webp-anim": (240, 50, 230),
    "svg": (170, 110, 40),
}


# Thinner than a cell is high, and off its rhythm: a cell averages both colors.
STRIPE = 6


def lighter(color) -> tuple[int, int, int]:
    return tuple(round(c + (255 - c) * 0.6) for c in color)


# ── images ────────────────────────────────────────────────────────────────


def make_image(path: Path, fmt: str, color: tuple[int, int, int], size=(WIDTH, HEIGHT)) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    img = Image.new("RGB", size, color)
    for y in range(STRIPE, size[1], STRIPE * 2):
        img.paste(lighter(color), (0, y, size[0], y + STRIPE))
    if fmt == "png":
        img.save(path)
    elif fmt == "jpg":
        img.save(path, quality=92)
    elif fmt == "webp":
        img.save(path, quality=95)
    elif fmt == "webp-lossless":
        img.save(path, lossless=True)
    elif fmt == "webp-alpha":
        rgba = img.convert("RGBA")
        rgba.paste((0, 0, 0, 0), (0, 0, 6, 6))
        rgba.save(path, lossless=True)
    elif fmt == "gif":
        img.convert("P", palette=Image.Palette.ADAPTIVE).save(path)
    elif fmt == "webp-anim":
        second = img.copy()
        second.putpixel((0, 0), (0, 0, 0))
        img.save(path, save_all=True, append_images=[second], duration=400, loop=0)
    elif fmt == "svg":
        path.write_text(svg(color, size))
    return path


def svg(color, size=(WIDTH, HEIGHT)) -> str:
    w, h = size
    base, light = ("#" + bytes(c).hex() for c in (color, lighter(color)))
    stripes = "".join(f"M0 {y}h{w}v{STRIPE}h-{w}z" for y in range(STRIPE, h, STRIPE * 2))
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" width="{w}" height="{h}">'
        f'<rect width="{w}" height="{h}" fill="{base}"/><path d="{stripes}" fill="{light}"/></svg>'
    )


def extension(fmt: str) -> str:
    return "webp" if fmt.startswith("webp") else fmt


# ── scripted model ────────────────────────────────────────────────────────

# Conversation name → its turns: a list of tool calls, or text (a string, or chunks with pauses between them).
SCRIPTS: dict[str, list] = {}


class Model(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def do_GET(self):
        body = json.dumps({"object": "list", "data": [{"id": "lab", "object": "model"}]}).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["content-length"])))
        turn = self.turn(request.get("messages", []))
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.send_header("connection", "close")
        self.end_headers()
        try:
            if isinstance(turn, list) and turn and isinstance(turn[0], dict):
                calls = [
                    {
                        "index": i,
                        "id": f"call_{time.time_ns()}_{i}",
                        "type": "function",
                        "function": {"name": call["name"], "arguments": json.dumps(call["arguments"])},
                    }
                    for i, call in enumerate(turn)
                ]
                self.chunk({"role": "assistant", "tool_calls": calls}, None)
                self.chunk({}, "tool_calls")
            else:
                for part in [turn] if isinstance(turn, str) else turn:
                    if isinstance(part, (int, float)):
                        time.sleep(part)
                    else:
                        self.chunk({"role": "assistant", "content": part}, None)
                self.chunk({}, "stop")
            self.wfile.write(b"data: [DONE]\n\n")
        except OSError:
            pass
        self.close_connection = True

    def chunk(self, delta, finish):
        event = {
            "id": "lab",
            "object": "chat.completion.chunk",
            "created": int(time.time()),
            "model": "lab",
            "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 10, "total_tokens": 20} if finish else None,
        }
        self.wfile.write(f"data: {json.dumps(event)}\n\n".encode())
        self.wfile.flush()

    @staticmethod
    def turn(messages):
        name, answered = None, 0
        for message in messages:
            content = message.get("content")
            text = content if isinstance(content, str) else " ".join(
                part.get("text", "") for part in content or [] if isinstance(part, dict)
            )
            if message["role"] == "user" and "lab:" in text:
                name = text.split("lab:", 1)[1].split()[0]
                answered = 0
            elif message["role"] == "assistant":
                answered += 1
        turns = SCRIPTS.get(name or "", ["ok"])
        return turns[min(answered, len(turns) - 1)]


# ── Orca ──────────────────────────────────────────────────────────────────


def orca(*args: str) -> dict:
    exe = shutil.which("orca") or "orca"
    for attempt in range(3):
        done = subprocess.run([exe, "terminal", *args, "--json"], capture_output=True, text=True, encoding="utf-8")
        if done.returncode == 0:
            return json.loads(done.stdout)["result"]
        time.sleep(1)
    raise RuntimeError(f"orca terminal {' '.join(args[:2])}: {done.stderr or done.stdout}")


def orca_window() -> int:
    user32 = ctypes.windll.user32
    found: list[tuple[int, int]] = []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def visit(hwnd, _):
        title = ctypes.create_unicode_buffer(256)
        user32.GetWindowTextW(hwnd, title, 256)
        rect = wintypes.RECT()
        user32.GetWindowRect(hwnd, ctypes.byref(rect))
        if user32.IsWindowVisible(hwnd) and title.value.rstrip().endswith("Orca"):
            found.append(((rect.right - rect.left) * (rect.bottom - rect.top), hwnd))
        return True

    user32.EnumWindows(visit, 0)
    if not found:
        raise RuntimeError("no Orca window")
    return max(found)[1]


def window_rect(hwnd: int) -> tuple[int, int, int, int]:
    rect = wintypes.RECT()
    # DWMWA_EXTENDED_FRAME_BOUNDS: without the invisible resize borders.
    if ctypes.windll.dwmapi.DwmGetWindowAttribute(hwnd, 9, ctypes.byref(rect), ctypes.sizeof(rect)):
        ctypes.windll.user32.GetWindowRect(hwnd, ctypes.byref(rect))
    return rect.left, rect.top, rect.right, rect.bottom


def is_covered() -> bool:
    """Whether other windows cover the Orca window: it then stops painting, and captures show an old frame."""
    user32, gdi32, dwmapi = ctypes.windll.user32, ctypes.windll.gdi32, ctypes.windll.dwmapi
    target = orca_window()
    if user32.IsIconic(target):
        return True
    left, top, right, bottom = window_rect(target)
    visible = gdi32.CreateRectRgn(left, top, right, bottom)

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def subtract(hwnd, _):
        if hwnd == target:
            return False
        cloaked = wintypes.DWORD()
        dwmapi.DwmGetWindowAttribute(hwnd, 14, ctypes.byref(cloaked), 4)
        see_through = user32.GetWindowLongW(hwnd, -20) & 0x20
        if user32.IsWindowVisible(hwnd) and not user32.IsIconic(hwnd) and not cloaked.value and not see_through:
            other = gdi32.CreateRectRgn(*window_rect(hwnd))
            gdi32.CombineRgn(visible, visible, other, 4)
            gdi32.DeleteObject(other)
        return True

    user32.EnumWindows(subtract, 0)
    box = wintypes.RECT()
    gdi32.GetRgnBox(visible, ctypes.byref(box))
    gdi32.DeleteObject(visible)
    # A sliver at an edge does not count.
    return min(box.right - box.left, box.bottom - box.top) < 20


def wait_uncovered():
    """Pause while the Orca window is covered."""
    if not is_covered():
        return
    print("  Orca is covered by other windows: waiting for it to be visible", flush=True)
    while is_covered():
        time.sleep(2)
    time.sleep(5)


def capture(path: Path) -> np.ndarray:
    """The Orca window's own pixels, even where another window covers part of it."""
    wait_uncovered()
    user32, gdi32 = ctypes.windll.user32, ctypes.windll.gdi32
    for name in ("GetWindowDC", "CreateCompatibleDC", "CreateCompatibleBitmap", "SelectObject"):
        getattr(user32 if name == "GetWindowDC" else gdi32, name).restype = ctypes.c_void_p
    hwnd = orca_window()
    rect = wintypes.RECT()
    user32.GetWindowRect(hwnd, ctypes.byref(rect))
    width, height = rect.right - rect.left, rect.bottom - rect.top
    window = ctypes.c_void_p(user32.GetWindowDC(hwnd))
    memory = ctypes.c_void_p(gdi32.CreateCompatibleDC(window))
    bitmap = ctypes.c_void_p(gdi32.CreateCompatibleBitmap(window, width, height))
    try:
        gdi32.SelectObject(memory, bitmap)
        # PW_RENDERFULLCONTENT: without it a GPU-composited window comes out black.
        user32.PrintWindow(hwnd, memory, 2)
        header = (ctypes.c_int32 * 10)(40, width, -height, 1 | 32 << 16, 0, 0, 0, 0, 0, 0)
        data = ctypes.create_string_buffer(width * height * 4)
        gdi32.GetDIBits(memory, bitmap, 0, height, data, ctypes.byref(header), 0)
    finally:
        gdi32.DeleteObject(bitmap)
        gdi32.DeleteDC(memory)
        user32.ReleaseDC(hwnd, window)
    pixels = np.frombuffer(data, dtype=np.uint8).reshape(height, width, 4)[:, :, 2::-1]
    if pixels.max() == 0:
        raise RuntimeError("the Orca window captured black: is it minimized?")
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(pixels).save(path)
    return pixels.astype(np.int16)


class Tab:
    def __init__(self, title: str, command: str, cwd: Path):
        line = f"cd /d {cwd}&& {command}"
        self.handle = orca("create", "--title", title, "--shell", "cmd.exe", "--command", line)["terminal"]["handle"]

    def show(self):
        orca("switch", "--terminal", self.handle)

    def send(self, text: str, enter=False):
        orca("send", "--terminal", self.handle, "--text", text, *(["--enter"] if enter else []))

    def text(self) -> str:
        result = orca("read", "--terminal", self.handle)
        tail = result.get("terminal", result).get("tail", [])
        return "\n".join(tail) if isinstance(tail, list) else str(tail)

    def wait_for(self, marker: str, timeout: float) -> bool:
        deadline = time.time() + timeout
        while time.time() < deadline:
            if marker in self.text():
                return True
            time.sleep(0.5)
        return False

    def close(self):
        try:
            orca("close", "--terminal", self.handle, "--tab")
        except RuntimeError:
            pass


# ── judging ───────────────────────────────────────────────────────────────


def coverage(pixels: np.ndarray, color, scale: float, size=(WIDTH, HEIGHT)) -> float:
    """Share of the image's nominal screen area it covers; 0 when it is not one rectangle without gaps, or has no stripes."""
    base, light = (np.array(c, dtype=np.float32) for c in (color, lighter(color)))
    # How far from one color to the other each pixel is, and whether it lies between them.
    step = light - base
    at = ((pixels - base) @ step / (step @ step)).clip(0, 1)
    near = np.abs(pixels - base - at[:, :, None] * step).max(axis=2) <= 26
    wide = size[0] * scale / 3
    rows = np.flatnonzero(near.sum(axis=1) >= wide)
    if len(rows) == 0:
        return 0.0
    # The largest unbroken run: a gap costs the image its area.
    rows = max(np.split(rows, np.flatnonzero(np.diff(rows) > 1) + 1), key=len)
    columns = np.flatnonzero(near[rows].sum(axis=0) >= len(rows) / 2)
    if len(columns) == 0:
        return 0.0
    box = near[rows[0] : rows[-1] + 1, columns[0] : columns[-1] + 1]
    if box.mean() < 0.97:
        return 0.0
    shade = at[rows[0] : rows[-1] + 1, columns[0] : columns[-1] + 1]
    if min((shade < 0.2).mean(), (shade > 0.8).mean()) < 0.2:
        return 0.0
    return float(box.sum()) / (size[0] * size[1] * scale * scale)


def has_chart(pixels: np.ndarray) -> bool:
    """Whether some saturated color fills a block at least 60x8 px (a chart's bar)."""
    saturated = (pixels.max(axis=2) - pixels.min(axis=2)) > 60
    rows = np.zeros(pixels.shape[1], dtype=int)
    for y in range(pixels.shape[0]):
        same = saturated[y] & ((y == 0) | (np.abs(pixels[y] - pixels[y - 1]).max(axis=1) < 6))
        rows = np.where(same, rows + 1, 0)
        tall = rows >= 8
        if tall.sum() >= 60:
            edges = np.flatnonzero(np.diff(np.concatenate(([0], tall.astype(int), [0]))))
            if (edges[1::2] - edges[::2]).max() >= 60:
                return True
    return False


# ── cases ─────────────────────────────────────────────────────────────────


class Lab:
    def __init__(self, options):
        ctypes.windll.user32.SetProcessDPIAware()
        self.options = options
        self.root = Path(options.out).resolve()
        self.work = self.root / "work"
        self.scale = ctypes.windll.user32.GetDpiForWindow(orca_window()) / 96
        self.home = os.environ.get("ORCA_TERMINAL_HANDLE")
        self.results: list[tuple[str, str, bool, str]] = []
        self.run = 0

    def image(self, case: str, fmt: str, color=None, size=(WIDTH, HEIGHT), name=None) -> str:
        path = self.work / case / f"{name or fmt}.{extension(fmt)}"
        make_image(path, fmt, color or PALETTE[fmt], size)
        return path.relative_to(self.work).as_posix()

    def omp(self, *args: str, log=False) -> str:
        flags = f"--profile {PROFILE} --model lab/lab --auto-approve --no-title --no-skills --no-rules --no-context-files --no-extensions --no-lsp"
        log = self.root / "write.log"
        return " ".join([f"set PI_TUI_WRITE_LOG={log}&&" if self.options.log or log else "", self.options.omp, flags, *args]).strip()

    def home_tab(self):
        if self.home:
            orca("switch", "--terminal", self.home)
            time.sleep(0.6)

    def shoot(self, tab: Tab, label: str, wait=4.0) -> np.ndarray:
        tab.show()
        time.sleep(wait)
        return capture(self.root / "shots" / f"run{self.run}" / f"{label}.png")

    def judge(self, state: str, source: str, pixels: np.ndarray, formats, need=NEED, size=(WIDTH, HEIGHT)):
        for fmt in formats:
            if fmt == "chart":
                ok, note = has_chart(pixels), ""
            else:
                share = coverage(pixels, PALETTE[fmt], self.scale, size)
                ok, note = share >= need, f"{share:.0%}"
            self.record(state, f"{source}/{fmt}", ok, note)

    def record(self, state: str, what: str, ok: bool, note=""):
        self.results.append((state, what, ok, note))
        print(f"  {'ok  ' if ok else 'FAIL'} {state:<22} {what:<24} {note}", flush=True)

    # Each source shows every format it can carry, in one conversation.
    def sources(self) -> dict[str, tuple[list[str], str]]:
        bitmaps = FORMATS[:-1]
        plans = {}
        # Two tabs: `read` scales images up to at least 200 px, and seven of those do not fit one screen.
        for name, formats in (("read", bitmaps[:4]), ("read-rest", bitmaps[4:])):
            paths = [self.image(name, f) for f in formats]
            calls = [{"name": "read", "arguments": {"path": p, "i": "Reading"}} for p in paths]
            SCRIPTS[name] = [calls, f"done-{name}"]
            plans[name] = (formats, f'"lab:{name}"')
        paths = [self.image("eval", f) for f in bitmaps]
        code = "\n".join(f'await tool.read({{path: "{p}", i: "Reading"}});' for p in paths)
        SCRIPTS["eval"] = [[{"name": "eval", "arguments": {"language": "js", "code": code, "title": "Images"}}], "done-eval"]
        plans["eval"] = (bitmaps, '"lab:eval"')
        paths = [self.image("pasted", f) for f in bitmaps]
        SCRIPTS["pasted"] = ["done-pasted"]
        plans["pasted"] = (bitmaps, " ".join(f"@{p}" for p in paths) + ' "lab:pasted"')
        paths = [self.image("embed", f) for f in FORMATS]
        SCRIPTS["embed"] = ["\n\n".join(f'<img src="{p}" alt="{p}">' for p in paths) + "\n\ndone-embed"]
        plans["embed"] = (FORMATS, '"lab:embed"')
        table = "| Item | Count |\n|---|---|\n" + "\n".join(f"| Row {i} | {i * 10 + 20} |" for i in range(1, 6))
        SCRIPTS["fence"] = [f"```svg\n{svg(PALETTE['svg'])}\n```\n\n{table}\n\ndone-fence"]
        plans["fence"] = (["svg", "chart"], '"lab:fence"')
        return plans

    def matrix(self):
        """Every source x format: drawn hidden with all tabs open, after more hidden output, resized, resumed, and drawn visible."""
        plans = self.sources()
        tabs = {}
        for source, (_, prompt) in plans.items():
            if self.wanted(source):
                tabs[source] = Tab(f"lab-{source}", self.omp("--session-id", self.session(source), prompt), self.work)
        self.home_tab()
        for source, tab in tabs.items():
            if not tab.wait_for(f"done-{source}", 60):
                self.record("drawn hidden", source, False, "no reply")
        time.sleep(3)
        for source, tab in tabs.items():
            self.judge("drawn hidden", source, self.shoot(tab, f"hidden-{source}"), plans[source][0])
        self.home_tab()
        time.sleep(2)
        for source, tab in tabs.items():
            self.judge("hidden, no output", source, self.shoot(tab, f"idle-{source}"), plans[source][0])
        self.home_tab()
        for tab in tabs.values():
            tab.send("x")
        time.sleep(2)
        for source, tab in tabs.items():
            self.judge("hidden again", source, self.shoot(tab, f"again-{source}"), plans[source][0])
        for source, tab in tabs.items():
            tab.show()
            split = orca("split", "--terminal", tab.handle, "--direction", "vertical")["split"]["handle"]
            time.sleep(3)
            narrow = capture(self.root / "shots" / f"run{self.run}" / f"narrow-{source}.png")
            self.judge("resized narrower", source, narrow, plans[source][0])
            orca("close", "--terminal", split)
            time.sleep(3)
            wide = capture(self.root / "shots" / f"run{self.run}" / f"wide-{source}.png")
            self.judge("resized back", source, wide, plans[source][0])
            tab.close()
        self.home_tab()
        for source in tabs:
            tabs[source] = Tab(f"lab-{source}", self.omp("--resume", self.session(source)), self.work)
        self.home_tab()
        for source, tab in tabs.items():
            tab.wait_for(f"done-{source}", 40)
        time.sleep(3)
        for source, tab in tabs.items():
            self.judge("resumed hidden", source, self.shoot(tab, f"resumed-{source}"), plans[source][0])
            tab.close()
        for source, (formats, prompt) in plans.items():
            if source not in tabs:
                continue
            tab = Tab(f"lab-{source}", self.omp("--no-session", prompt), self.work)
            tab.show()
            tab.wait_for(f"done-{source}", 60)
            time.sleep(3)
            self.judge("drawn visible", source, self.shoot(tab, f"visible-{source}", 1), formats)
            tab.close()
        self.home_tab()

    def midstream(self):
        """A reply still streaming when its tab is shown: what arrived is visible, and stays."""
        if not self.wanted("midstream"):
            return
        paths = [self.image("mid", f) for f in ("webp", "jpg", "png")]
        SCRIPTS["mid"] = [[
            f'<img src="{paths[0]}" alt="one">\n\n', "word " * 30, 14, f'\n\n<img src="{paths[1]}" alt="two">\n\n',
            f"```svg\n{svg(PALETTE['svg'])}\n```\n\n", 8, "last words\n\ndone-mid",
        ]]
        tab = Tab("lab-mid", self.omp("--no-session", '"lab:mid"'), self.work)
        self.home_tab()
        tab.wait_for("word word", 60)
        time.sleep(3)
        self.judge("mid-stream shown", "embed", self.shoot(tab, "mid-1", 3), ["webp"])
        self.home_tab()
        tab.wait_for("done-mid", 60)
        time.sleep(1)
        self.judge("mid-stream finished", "embed", self.shoot(tab, "mid-2"), ["webp", "jpg", "svg"])
        tab.close()
        self.home_tab()

    def edge(self):
        """A tall image the top of the screen cuts: its visible part is drawn."""
        for fmt in FORMATS:
            if not self.wanted(f"edge-{fmt}"):
                continue
            path = self.image(f"edge-{fmt}", fmt, size=(400, 340))
            words = "\n\n".join(f"line {i}" for i in range(20))
            SCRIPTS[f"edge-{fmt}"] = [f'<img src="{path}" alt="tall">\n\n{words}\n\ndone-edge']
            tab = Tab("lab-edge", self.omp("--no-session", f'"lab:edge-{fmt}"'), self.work)
            self.home_tab()
            tab.wait_for("done-edge", 60)
            time.sleep(2)
            self.judge("cut by screen edge", "embed", self.shoot(tab, f"edge-{fmt}"), [fmt], 0.15, (400, 340))
            tab.close()
            self.home_tab()

    def counts(self):
        """Many images: the newest are drawn; past what a pane keeps, the oldest say why they are not."""
        for count in (1, 8, 9, 200, 270):
            if not self.wanted(f"count-{count}"):
                continue
            case = f"count-{count}"
            shown = min(count, 6)
            colors = list(PALETTE.values())
            paths = []
            for i in range(count):
                left = count - i
                color = colors[left - 1] if left <= shown else (90 + i % 8 * 9, 90 + i // 8 % 8 * 9, 90 + i // 64 * 9)
                paths.append(self.image(case, "webp", color, name=f"i{i}"))
            # Reads of one turn are shown in the order they finish: the ones judged come one per turn.
            early = paths[:-shown]
            groups = [*(early[i : i + 10] for i in range(0, len(early), 10)), *([p] for p in paths[-shown:])]
            SCRIPTS[case] = [
                *[[{"name": "read", "arguments": {"path": p, "i": "Reading"}} for p in group] for group in groups],
                f"done-{case}",
            ]
            full = count > 240
            tab = Tab(f"lab-{case}", self.omp("--no-session", f'"lab:{case}"', log=full), self.work)
            self.home_tab()
            tab.wait_for(f"done-{case}", 180)
            time.sleep(3)
            for state in ("many images", "many, hidden again"):
                pixels = self.shoot(tab, f"{case}-{state.split(', ')[-1].replace(' ', '-')}", 6 if count > 50 else 4)
                for left in range(1, shown + 1):
                    share = coverage(pixels, colors[left - 1], self.scale)
                    self.record(state, f"{count}/newest-{left}", share >= NEED, f"{share:.0%}")
                self.home_tab()
                tab.send("x")
                time.sleep(2)
            if full:
                # Out of reach of the screen and of Orca's reads: look in the history as last written.
                history = (self.root / "write.log").read_text("utf-8", "replace").rpartition("\x1b[3J")[2]
                self.record("many images", f"{count}/older say why", "older image, past" in history)
            tab.close()

    def tall(self):
        """More image than screen, drawn while hidden: the first reveal shows the newest."""
        if not self.wanted("tall"):
            return
        size = (800, 300)
        paths = [self.image("tall", f, size=size) for f in FORMATS[:-1]]
        SCRIPTS["tall"] = [*[[{"name": "read", "arguments": {"path": p, "i": "Reading"}}] for p in paths], "done-tall"]
        tab = Tab("lab-tall", self.omp("--no-session", '"lab:tall"'), self.work)
        self.home_tab()
        tab.wait_for("done-tall", 60)
        time.sleep(3)
        for state in ("tall, first reveal", "tall, hidden again"):
            pixels = self.shoot(tab, f"tall-{state.split(', ')[-1].replace(' ', '-')}")
            self.judge(state, "read", pixels, ["gif", "webp-anim"], size=size)
            self.home_tab()
            tab.send("x")
            time.sleep(2)
        tab.close()

    def flipped(self):
        """Heavy images while the tab is shown and hidden in quick succession: uploads cut off halfway."""
        if not self.wanted("flipped"):
            return
        size = (800, 300)
        rng = np.random.default_rng(self.run)
        paths = []
        for fmt in ("png", "webp-lossless", "gif", "webp-alpha"):
            # Noise too faint for the color check, which no format compresses.
            striped = np.arange(size[1])[:, None, None] // STRIPE % 2
            noise = rng.integers(-12, 13, (size[1], size[0], 3)) + np.where(striped, lighter(PALETTE[fmt]), PALETTE[fmt])
            path = self.work / "flipped" / f"{fmt}.png"
            path.parent.mkdir(parents=True, exist_ok=True)
            Image.fromarray(noise.clip(0, 255).astype(np.uint8)).save(path)
            paths.append(path.relative_to(self.work).as_posix())
        SCRIPTS["flipped"] = [*[[{"name": "read", "arguments": {"path": p, "i": "Reading"}}] for p in paths], "done-flipped"]
        tab = Tab("lab-flipped", self.omp("--no-session", '"lab:flipped"'), self.work)
        self.home_tab()
        for wait in (1.5, 0.3, 0.2, 0.5, 0.1, 0.4, 0.2, 0.3):
            time.sleep(wait)
            tab.show()
            time.sleep(wait / 2)
            orca("switch", "--terminal", self.home)
        tab.wait_for("done-flipped", 60)
        self.judge("flipped while sending", "read", self.shoot(tab, "flipped", 6), ["gif", "webp-alpha"], size=size)
        tab.close()
        self.home_tab()

    def covered(self):
        """Images drawn in the shown tab while another window covers all of Orca, then uncovered."""
        if not self.wanted("covered"):
            return
        formats = ("png", "webp", "gif")
        paths = [self.image("covered", f) for f in formats]
        SCRIPTS["covered"] = [[{"name": "read", "arguments": {"path": p, "i": "Reading"}} for p in paths], "done-covered"]
        wait_uncovered()
        rect = window_rect(orca_window())
        size = f"{rect[2] - rect[0]}x{rect[3] - rect[1]}+{rect[0]}+{rect[1]}"
        script = f"import tkinter as t; w = t.Tk(); w.overrideredirect(1); w.geometry('{size}'); w.attributes('-topmost', 1); w.mainloop()"
        script = "import ctypes; ctypes.windll.user32.SetProcessDPIAware(); " + script
        cover = subprocess.Popen([sys.executable, "-c", script])
        try:
            time.sleep(4)
            hidden = is_covered()
            tab = Tab("lab-covered", self.omp("--no-session", '"lab:covered"'), self.work)
            tab.show()
            tab.wait_for("done-covered", 60)
            time.sleep(3)
        finally:
            cover.kill()
        self.record("window covered", "was covered", hidden)
        self.judge("window covered", "read", self.shoot(tab, "covered"), formats)
        tab.close()
        self.home_tab()

    def late(self):
        """An `<img>` that loads after a dozen older images were painted is still the newest one."""
        if not self.wanted("late"):
            return
        old = [self.image("late", "webp", (90 + i * 5, 90, 90), name=f"old{i}") for i in range(12)]
        SCRIPTS["late"] = [
            *[[{"name": "read", "arguments": {"path": p, "i": "Reading"}}] for p in old],
            f'<img src="{self.image("late", "jpg")}" alt="newest">\n\ndone-late',
        ]
        session = self.session("late")
        for state, args in (("late image", f'--session-id {session} "lab:late"'), ("late image, resumed", f"--resume {session}")):
            tab = Tab("lab-late", self.omp(args), self.work)
            self.home_tab()
            tab.wait_for("done-late", 60)
            time.sleep(3)
            self.judge(state, "embed", self.shoot(tab, state.replace(", ", "-").replace(" ", "-")), ["jpg"])
            tab.close()
            self.home_tab()

    def missing(self):
        """Files that are not there: the note says so."""
        if not self.wanted("missing"):
            return
        gone = self.image("missing", "png")
        SCRIPTS["missing"] = ['<img src="missing/never.webp" alt="never">\n\ndone-missing']
        tab = Tab("lab-missing", self.omp("--no-session", '"lab:missing"'), self.work)
        self.home_tab()
        tab.wait_for("done-missing", 60)
        time.sleep(2)
        self.record("missing file", "embed note", "couldn't load" in tab.text())
        tab.close()
        # Deleted after it was read: the transcript keeps its own copy.
        SCRIPTS["deleted"] = [[{"name": "read", "arguments": {"path": gone, "i": "Reading"}}], "done-deleted"]
        tab = Tab("lab-deleted", self.omp("--no-session", '"lab:deleted"'), self.work)
        self.home_tab()
        tab.wait_for("done-deleted", 60)
        (self.work / gone).unlink()
        self.judge("deleted after read", "read", self.shoot(tab, "deleted"), ["png"])
        tab.close()
        self.home_tab()

    def wanted(self, name: str) -> bool:
        return not self.options.only or any(part in name for part in self.options.only.split(","))

    def session(self, source: str) -> str:
        digits = f"{self.run:02d}{list(['read', 'eval', 'pasted', 'embed', 'fence', 'late', 'read-rest']).index(source):02d}"
        return f"01a29b2e-{self.stamp}-7000-8000-00000000{digits}"

    def start(self) -> bool:
        profile = Path.home() / ".omp" / "profiles" / PROFILE / "agent"
        profile.mkdir(parents=True, exist_ok=True)
        (profile / "models.yml").write_text(
            f"providers:\n  lab:\n    baseUrl: http://127.0.0.1:{PORT}/v1\n    api: openai-completions\n    type: vllm\n"
            "    auth: none\n    models:\n      - id: lab\n        name: Lab\n        input: [text, image]\n"
            "        contextWindow: 1000000\n        maxTokens: 8192\n"
        )
        # No setup wizard, nor the notice of a newer version, which pushes a full screen's first image off it.
        (profile / "config.yml").write_text("setupVersion: 1000\nstartup:\n  checkUpdate: false\n")
        server = ThreadingHTTPServer(("127.0.0.1", PORT), Model)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            for self.run in range(1, self.options.runs + 1):
                self.stamp = f"{int(time.time()) & 0xFFFF:04x}"
                shutil.rmtree(self.work, ignore_errors=True)
                self.work.mkdir(parents=True)
                before = len(self.results)
                print(f"run {self.run}", flush=True)
                self.matrix()
                self.midstream()
                self.edge()
                self.counts()
                self.tall()
                self.flipped()
                self.covered()
                self.late()
                self.missing()
                mine = self.results[before:]
                print(f"run {self.run}: {sum(r[2] for r in mine)}/{len(mine)} pass", flush=True)
        finally:
            for terminal in orca("list")["terminals"]:
                if (terminal.get("title") or "").startswith("lab-"):
                    orca("close", "--terminal", terminal["handle"], "--tab")
            self.home_tab()
            server.shutdown()
            (self.root / "results.json").write_text(json.dumps(self.results, indent=1))
        failed = [r for r in self.results if not r[2]]
        print(f"total: {len(self.results) - len(failed)}/{len(self.results)} pass")
        return not failed


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--omp", default="omp")
    parser.add_argument("--runs", type=int, default=1)
    parser.add_argument("--only", help="run the cases whose name contains one of these comma-separated parts")
    parser.add_argument("--out", default=str(Path.home() / "tmp" / "orca-image-lab"))
    parser.add_argument("--log", action="store_true", help="log omp's terminal output (use with --only)")
    raise SystemExit(0 if Lab(parser.parse_args()).start() else 1)
