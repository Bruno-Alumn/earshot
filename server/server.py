"""Local transcription server for Earshot.

The desktop app sends each call participant's audio as its own stream
(16 kHz mono int16, tagged with their Discord user id and name). Per person,
we cut the stream into utterances on silence, transcribe each utterance
locally with an MLX speech model, and append "[time] Name: text" to
transcripts/YYYY-MM-DD.md.

Run:  uv run server.py            (see --help for model choices)
"""

import argparse
import sys
import asyncio
import base64
import datetime as dt
import functools
import gc
import glob
import itertools
import json
import os
import queue
import shutil
import signal
import subprocess
import re
import threading
import time
from collections import deque
from contextlib import contextmanager
from pathlib import Path

import numpy as np

import sync
import websockets
from websockets.datastructures import Headers
from websockets.http11 import Response

SR = 16000
ROOT = Path(__file__).resolve().parent.parent
TRANSCRIPTS = ROOT / "transcripts"
DASHBOARD = Path(__file__).resolve().parent / "dashboard"

HALLUCINATIONS = {
    "thank you.", "thank you", "thanks for watching!", "thanks for watching.",
    "you", "bye.", "bye", ".", "thank you very much.", "subtitles by the amara.org community",
}


FILLER = re.compile(r"(?i)(^|[\s,])(?:um+|uh+|uhm|erm|hmm+|mm+)(?=[\s,.!?]|$)[,]?")


def tidy(text: str) -> str:
    """Readability pass: drop um/uh fillers, respell listed words, capitalise 'i' and sentence starts."""
    t = FILLER.sub(r"\1", text)
    v = vocab_now()
    if v:                                          # listed words: "hot zone" -> "hotzone" (before capitals are fixed)
        t = v.respell(t)
    t = re.sub(r"\s{2,}", " ", t).strip(" ,")
    t = re.sub(r"\bi\b", "I", t)
    t = re.sub(r"\bi'(m|ll|ve|d)\b", lambda m: "I'" + m.group(1), t)
    t = re.sub(r"(^|[.!?]\s+)([a-z])", lambda m: m.group(1) + m.group(2).upper(), t)
    if t.count('"') % 2 and re.search(r'[.!?,]"$', t):   # 2B sometimes ends a line with a stray quote mark (not 6'2")
        t = t[:-1]
    return t


# ---------------------------------------------------------------- voice detection
# Loudness alone can't tell a voice from keyboard clicks, a fan, breathing or
# music, and every noise burst that starts an utterance comes back as a junk
# line ("I.", "Oh."). Silero VAD (v5: a 2 MB ONNX model, CPU, ONNX Runtime)
# scores each 32 ms of audio with a speech probability. The model is
# recurrent, so each person has their own VadStream (state + leftover
# samples); the model itself is loaded once, in the background at startup,
# and shared. Until it is ready, or if it can't be loaded, Segmenter falls
# back to the loudness gate alone.
VAD_REPO, VAD_FILE = "onnx-community/silero-vad", "onnx/model.onnx"
VAD_WINDOW, VAD_CONTEXT = 512, 64   # samples per score (32 ms at 16 kHz); samples of the previous window in front
# Loudness bars, as multiples of the speech threshold (which sensitivity sets).
# The VAD tells speech from noise, not this person from a quiet voice in their
# room (TV, a roommate, other people leaking back through their speakers), so
# an utterance still has to start as loud as the threshold; once it is going,
# quieter audio may continue it (soft words, trailing off), but only down to
# VAD_REL of the utterance's own level.
VAD_START = 1.0                     # x threshold: an utterance starts only above this (and with speech)
VAD_FLOOR = 0.25                    # x threshold: below this nothing continues an utterance
VAD_WARM = 0.5                      # x threshold: between utterances, quieter than this isn't scored
VAD_REL = 0.15                      # x the utterance's level (-16 dB): quieter audio doesn't continue it
VAD_MIN_VOICED_MS = 160             # an utterance needs this much speech-scored audio to be transcribed (see flush)


class Vad:
    model = None                    # the shared scoring function once loaded
    state = "off"                   # off -> loading -> ready | waiting (couldn't be loaded; tried again) | failed (can't work here)
    again = staticmethod(time.sleep)
    fresh = False                   # a new copy was fetched already: when that won't open either, the file isn't the problem

    @classmethod
    def keep_loading(cls):
        """Until it is there: a first start without internet must not leave the whole session on loudness only."""
        wait = 30
        while True:
            cls.load(quiet=wait > 30)
            if cls.state != "waiting":
                return
            cls.again(wait)
            wait = min(wait * 2, 300)

    @classmethod
    def load(cls, quiet=False):
        if cls.state != "waiting":
            cls.state = "loading"
        try:
            import onnxruntime as ort
            from huggingface_hub import hf_hub_download
            try:
                path = hf_hub_download(VAD_REPO, VAD_FILE, local_files_only=True)   # cached: no network
            except Exception:
                path = hf_hub_download(VAD_REPO, VAD_FILE)
            opts = ort.SessionOptions()
            # One thread: a 32 ms window is tiny, and threads would cost more than the math.
            opts.intra_op_num_threads = opts.inter_op_num_threads = 1
            try:
                sess = ort.InferenceSession(path, sess_options=opts, providers=["CPUExecutionProvider"])
            except Exception:               # the saved copy is damaged: it would fail at every start
                if cls.fresh:
                    raise
                path = hf_hub_download(VAD_REPO, VAD_FILE, force_download=True)
                cls.fresh = True
                sess = ort.InferenceSession(path, sess_options=opts, providers=["CPUExecutionProvider"])
            sr = np.array(SR, dtype=np.int64)

            def score(x, state):
                out, state = sess.run(None, {"input": x[None, :], "state": state, "sr": sr})
                return float(out[0, 0]), state
            score(np.zeros(VAD_CONTEXT + VAD_WINDOW, np.float32), np.zeros((2, 1, 128), np.float32))
            cls.model, cls.state = score, "ready"
            print("  Speech detection: Silero VAD ready", flush=True)
        except Exception as e:
            cls.state = "failed" if isinstance(e, ImportError) else "waiting"      # (a missing package won't appear by itself)
            if not quiet:
                print(f"  Speech detection: Silero VAD unavailable ({type(e).__name__}: {e}); using loudness only"
                      + (" until it can be loaded" if cls.state == "waiting" else ""), flush=True)

    @classmethod
    def load_async(cls):
        if cls.state == "off":
            cls.state = "loading"
            threading.Thread(target=cls.keep_loading, daemon=True, name="vad-load").start()


class VadStream:
    """One person's VAD: feed chunks of any length, get a probability per 32 ms."""

    def __init__(self):
        self.reset()

    def reset(self):
        self.state = np.zeros((2, 1, 128), np.float32)
        self.ctx = np.zeros(VAD_CONTEXT, np.float32)
        self.rest = np.zeros(0, np.float32)      # samples short of a full window, kept for next time

    def feed(self, score, pcm: np.ndarray) -> list[float]:
        x = np.concatenate([self.rest, pcm]) if len(self.rest) else pcm
        n = len(x) // VAD_WINDOW
        probs = []
        for i in range(n):
            w = x[i * VAD_WINDOW:(i + 1) * VAD_WINDOW]
            p, self.state = score(np.concatenate([self.ctx, w]), self.state)
            self.ctx = w[-VAD_CONTEXT:]
            probs.append(p)
        self.rest = x[n * VAD_WINDOW:]
        return probs


# ---------------------------------------------------------------- segmenter
class _Marks(list):
    """Chunk offset/timestamp list carrying the active-speech slice for voiceprinting."""
    vp_slice: tuple[int, int] | None = None


class Segmenter:
    """One person's stream -> utterances. Loudness is a cheap first gate; what
    passes it is scored by the VAD (once loaded), which decides speech."""

    def __init__(self, out: queue.Queue, threshold: float, label: str, uid: str = "",
                 silence_ms=700, max_ms=25000, preroll_ms=300, vad_threshold: float | None = 0.5):
        self.out, self.threshold, self.label, self.uid = out, threshold, label, uid
        self.vad_threshold = vad_threshold        # None: loudness only
        self.channel: dict | None = None
        self.silence_ms, self.max_ms, self.preroll_ms = silence_ms, max_ms, preroll_ms
        self.pre: deque[tuple[float, np.ndarray]] = deque()
        self.cur: list[tuple[float, np.ndarray]] = []
        self.cur_ms = 0.0            # sound in the current utterance (ms)
        self.cur_samples = 0         # total samples in self.cur
        self.vp_start = 0            # first active-speech sample offset in self.cur
        self.vp_end = 0              # end of last active-speech sample in self.cur
        self.silent_ms = 0.0
        self.noise = 0.0             # loudness-only floor (starts at 0 so quiet voices aren't gated at 3x threshold)
        self.last_seen = time.time()
        self.last_end = 0.0          # audio-clock end of the previous chunk (ms)
        self.vad = VadStream()
        self.voiced_ms = 0.0         # VAD-scored speech in the current utterance
        self.cur_vad = False         # the current utterance was started by the VAD
        self.level = 0.0             # typical loudness of the current utterance's speech
        self.carry = False           # the last utterance was cut at max_ms: what follows continues it
        self.cur_carry = False       # the current utterance is such a continuation
        self.dropped = 0             # utterances the VAD found too little speech in

    def push(self, t: float, pcm: np.ndarray):
        self.last_seen = time.time()
        dur = len(pcm) / SR * 1000
        # The browser only sends speech, so a jump in the audio timeline is
        # silence that was skipped: count it, and end the utterance if it's long.
        gap = t - self.last_end if self.last_end else 0
        self.last_end = t + dur
        if gap < -300:
            self.pre.clear()                     # the clock was set back: this sound isn't from just before
        if gap > 300:
            self.vad.reset()                     # unrelated audio follows: start the VAD fresh
            self.pre.clear()                     # and the sound before the gap is no lead-in to it
            self.noise *= 0.98 ** min(gap / 200.0, 200.0)   # skipped silence lowers the noise floor
            if self.cur or self.carry:
                self.silent_ms += gap
                if self.silent_ms >= self.silence_ms:
                    self.flush()
                    self.carry = False           # (a pause this long ends a carry too)
        rms = float(np.sqrt(np.mean(pcm * pcm))) if len(pcm) else 0.0
        score = Vad.model if self.vad_threshold is not None else None
        voiced = 0
        going = bool(self.cur) or self.carry
        if score is None:
            speech = rms > max(self.threshold, self.noise * 3)
        elif rms > self.threshold * VAD_WARM or going:
            # Near a voice's loudness (or mid-utterance, where the VAD's
            # memory of the voice matters): ask the model. Silero is slow to
            # rise at onsets, so once speaking, a lower bar keeps it going.
            probs = self.vad.feed(score, pcm)
            voiced = sum(p > self.vad_threshold for p in probs)
            stay = self.vad_threshold - 0.15 if going else self.vad_threshold
            bar = max(self.threshold * VAD_FLOOR, self.level * VAD_REL) if going else self.threshold * VAD_START
            speech = rms > bar and any(p > stay for p in probs)
            if speech:
                self.level = 0.8 * self.level + 0.2 * rms if going else rms
        else:
            self.vad.reset()                     # quiet, between utterances: nothing worth remembering
            speech = False
        if not speech and rms <= self.threshold:
            self.noise = 0.98 * self.noise + 0.02 * rms   # (only quiet non-speech updates the loudness floor)
        if self.cur:
            self.cur.append((t, pcm))
            self.cur_ms += dur
            self.cur_samples += len(pcm)
            if speech:
                self.vp_end = self.cur_samples
            self.voiced_ms += voiced * VAD_WINDOW / SR * 1000
            self.silent_ms = 0 if speech else self.silent_ms + dur
            if self.silent_ms >= self.silence_ms:
                self.flush()
            elif self.cur[-1][0] + dur - self.cur[0][0] >= self.max_ms or self.cur_ms >= self.max_ms:   # (by length too: the clock can be set back)
                self.flush()
                self.carry = True                # mid-speech cut: the rest is the same person still talking
        elif speech:
            # the lead-in: only the sound just before this, never something left from long ago
            lead = [(pt, pp) for pt, pp in self.pre if t - pt <= self.preroll_ms + 50]
            pre_samples = sum(len(pp) for _, pp in lead)
            self.cur = lead + [(t, pcm)]
            self.pre.clear()
            self.cur_samples = pre_samples + len(pcm)
            self.vp_start, self.vp_end = pre_samples, self.cur_samples
            self.cur_ms = self.cur_samples / SR * 1000
            self.silent_ms = 0
            self.voiced_ms = voiced * VAD_WINDOW / SR * 1000
            self.cur_vad = score is not None
            self.cur_carry, self.carry = self.carry, False
        else:
            if self.carry:                       # a pause after the cut: still the same talk until it's a long one
                self.silent_ms += dur
                self.carry = self.silent_ms < self.silence_ms
            self.pre.append((t, pcm))
            while self.pre and t - self.pre[0][0] > self.preroll_ms:
                self.pre.popleft()

    def set_channel(self, ch: dict):
        if self.cur and (self.channel or {}).get("id") not in (None, ch.get("id")):
            self.flush()                         # moved to another channel mid-sentence: what was said belongs to the first
        self.channel = ch

    def flush(self):
        if not self.cur:
            return
        t0 = self.cur[0][0]
        audio = np.concatenate([p for _, p in self.cur])
        # (sample offset in `audio`, clock ms) per chunk: skipped silence means
        # audio time != clock time, and lines are split back onto the clock.
        marks, off = _Marks(), 0
        for t, p in self.cur:
            marks.append((off, t)); off += len(p)
        marks.vp_slice = (max(0, min(self.vp_start, len(audio))), max(0, min(self.vp_end, len(audio))))
        self.cur, self.silent_ms, self.cur_samples, self.vp_start, self.vp_end = [], 0, 0, 0, 0
        self.carry = False
        # A quick "no" or "yes" scores about 250 ms of speech; a cough, a click
        # or a breath that fooled the VAD for a window or two doesn't. (The
        # tail of a talk cut at max_ms is exempt: it can be one short word.)
        if self.cur_vad and not self.cur_carry and self.voiced_ms < VAD_MIN_VOICED_MS:
            self.dropped += 1
            print(f"  Speech detection: dropped a {len(audio) / SR:.1f} s sound with only "
                  f"{self.voiced_ms:.0f} ms of speech ({self.dropped} so far for this person)", flush=True)
            return
        if self.cur_vad and self.cur_carry and len(audio) < SR * 0.4:
            # The last word of a talk cut at max_ms can be a single chunk:
            # pad it with silence rather than lose it to the length minimum.
            audio = np.pad(audio, (0, int(SR * 0.4) - len(audio)))
        if len(audio) >= SR * 0.4:
            self.out.put((t0, audio, self.label, self.uid, self.channel, marks))


# ---------------------------------------------------------------- output
# Held for every write to a .jsonl transcript (append or rewrite), so sync and
# deletes never lose a line being written at the same moment.
JSONL_LOCK = threading.RLock()
WRITER = None                        # the Writer (set by main), so deletes can drop .md lines still waiting


def read_lines(path: Path) -> list[str]:
    """A transcript file's lines. A write cut off inside a character (é, an emoji) costs
    that one line, not the whole file; only a line feed ends a line (a name can hold
    other separators, which splitlines() would split at)."""
    lines = path.read_text(encoding="utf-8", errors="replace").split("\n")
    if lines and lines[-1] == "":
        lines.pop()
    return lines


def still_there(days, ids) -> bool:
    """Are these lines all in those days' data files, and not rewritten since? Only the lines that mention
    them are read: this is asked for every rewritten utterance, and a day can hold thousands of lines."""
    left = set(ids)
    for d in days:
        try:
            raw = (TRANSCRIPTS / f"{d}.jsonl").read_bytes()
        except FileNotFoundError:
            continue
        for i in ids:
            key, at = json.dumps(i, ensure_ascii=False).encode(), 0        # (as append_jsonl writes it)
            while (at := raw.find(key, at)) >= 0:
                end = raw.find(b"\n", at)
                end = len(raw) if end < 0 else end
                try:
                    r = json.loads(raw[raw.rfind(b"\n", 0, at) + 1:end])
                except ValueError:
                    r = None                       # (a write that was cut off)
                if good_rec(r):
                    if i in (r.get("replaces") or ()):
                        return False
                    if r.get("id") == i and not r.get("tomb"):
                        left.discard(i)
                at = end
    return not left


def swap_in(tmp: Path, path: Path):
    """Put a finished temporary file in place of the real one, safely on disk first:
    after a power cut the old file or the new one is there, never an empty one."""
    if path in WAITING:                              # what is being saved was put together without what is in the file
        tmp.unlink(missing_ok=True)
        raise held(path)
    with open(tmp, "rb+") as f:
        os.fsync(f.fileno())
        text = f.read().decode("utf-8") if path in SAVED else None
    os.replace(tmp, path)
    if text is not None:
        SAVED[path] = text
    JOINED.pop(path, None)


# Another program (a virus scanner, a backup) can hold a file for a moment. That must not read as
# "nothing saved yet": the next save would wipe it.
SAVED: dict[Path, str] = {}       # what each small file held when it was last read or written (shown while it is held, never saved from)
HELD: set[Path] = set()           # couldn't be opened, not even once: said, and not waited for again
WAITING: dict[Path, tuple] = {}   # files kept in memory that couldn't be read at the start -> (join, save)
JOINED: dict[Path, object] = {}   # read since, and not saved yet with what came meanwhile -> save
_settling = threading.RLock()
_strict = threading.local()
held = lambda path: OSError(f"{path.name} couldn't be opened. Another program may be using it. Try again in a moment.")


@contextmanager
def changing():
    """Around reading a small file, changing it and saving it: one that can't be opened now is an
    error in here, so nothing is ever saved over what couldn't be read."""
    was, _strict.on = getattr(_strict, "on", False), True
    try:
        yield
    finally:
        _strict.on = was


def in_changing(f):
    @functools.wraps(f)
    def g(*a, **k):
        with changing():
            return f(*a, **k)
    return g


def read_kept(path: Path, join, save) -> dict:
    """read_saved for a file that is kept in memory from the start on. If it can't be opened, nothing
    is saved to it until it was read: then join(contents) adds it to what came since."""
    try:
        with changing():
            return read_saved(path)
    except OSError as e:
        print(f"{path.name} can't be opened ({type(e).__name__}); it is left as it is and read again later", flush=True)
        WAITING[path] = (join, save)
        return {}


def settle(path: Path, save=False):
    """Before saving a file kept in memory: what was in it is there too. OSError while it can't be read.
    save=True (every now and then, see people_files_loop): save it as well, if it was held."""
    if save:
        saver = WAITING[path][1] if path in WAITING else JOINED.get(path)
        return saver() if saver else None                  # (it takes its own lock first, then comes here)
    with _settling:
        if path not in WAITING:
            return
        join, saver = WAITING[path]
        try:
            path.read_text(encoding="utf-8", errors="replace")      # (one look: this can be the thread that answers everyone)
        except FileNotFoundError:
            pass
        except OSError as e:
            raise held(path) from e
        with changing():
            join(read_saved(path))
        JOINED[path] = saver
        del WAITING[path]


def read_saved(path: Path) -> dict:
    """A small JSON file this app keeps ({} when there is none yet). One that makes no sense
    is copied to <name>.damaged first: the next save replaces it, and it may hold things
    that can still be rescued (names, personality reads, test scores). One that can't be opened
    reads as it was last time (inside changing(): OSError)."""
    strict, text = getattr(_strict, "on", False), None
    for i in range(6):
        try:
            text = path.read_text(encoding="utf-8")
            HELD.discard(path)
            break
        except FileNotFoundError:
            SAVED.pop(path, None); HELD.discard(path)
            return {}
        except OSError as e:
            if not strict and path in SAVED:
                return json.loads(SAVED[path])
            if i < 5 and (strict or path not in HELD):
                time.sleep(0.1)
                continue
            if strict:
                raise held(path) from e
            if path not in HELD:
                print(f"{path.name} can't be opened ({type(e).__name__}); it is left as it is", flush=True)
            HELD.add(path)
            return {}
        except ValueError:
            break
    try:
        d = json.loads(text) if text is not None else None
    except ValueError:
        d = None
    if isinstance(d, dict):
        SAVED[path] = text
        return d
    SAVED.pop(path, None)
    try:
        dst = path.with_suffix(path.suffix + ".damaged")
        if path.exists() and not dst.exists():
            shutil.copy(path, dst)                    # (keeps who may read it)
            print(f"{path.name} can't be read; a copy is kept as {dst.name}", flush=True)
    except OSError:
        pass
    return {}


def line_start(r: dict) -> int:
    """When a line started. Lines written before the lead-in fix could start minutes early
    (a scrap of old sound was glued to the front): a few words can't take minutes, so such
    a line starts where its words could have (about 2.6 words a second, at least 1.5 s)."""
    t, end, text = r["t"], r.get("end"), r.get("text")
    if isinstance(end, (int, float)) and isinstance(text, str) and text and end - t > 30000:
        need = max(1500, len(text.split()) / 2.6 * 1000)
        if end - t > need * 4:
            return int(end - need)
    return t


def md_times(base: dt.datetime, h: int, mi: int, se: int) -> list[int]:
    """The moment(s) an .md line's clock time can mean: two in the hour the clocks go back."""
    w = base.replace(hour=h, minute=mi, second=se)
    return sorted({int(w.replace(fold=f).timestamp() * 1000) for f in (0, 1)})


def plain(v):
    """Text that can always be written and sent: half an emoji (a name cut in the middle of one)
    becomes "?" instead of making every later save fail."""
    if isinstance(v, str):
        return v if v.isascii() else v.encode("utf-8", "replace").decode("utf-8")
    if isinstance(v, dict):
        return {plain(k): plain(x) for k, x in v.items()}
    if isinstance(v, list):
        return [plain(x) for x in v]
    return v


def append_jsonl(path: Path, recs: list[dict]):
    """Append records to a .jsonl file. If the file ends mid-line (the app was killed
    during a write), start on a fresh line first, so the next record isn't glued to
    the broken one and lost with it."""
    data = "".join(json.dumps(plain(r), ensure_ascii=False) + "\n" for r in recs)
    if not data:
        return
    with JSONL_LOCK:
        try:
            if path.stat().st_size:
                with path.open("rb") as f:
                    f.seek(-1, os.SEEK_END)
                    if f.read(1) != b"\n":
                        data = "\n" + data
        except FileNotFoundError:
            pass
        with path.open("a", encoding="utf-8") as f:
            f.write(data)


def good_rec(r) -> bool:
    """A transcript record the code can rely on (a stray or broken line is skipped, not fatal)."""
    return isinstance(r, dict) and isinstance(r.get("t"), (int, float)) and not isinstance(r.get("t"), bool)


def this_run() -> list:
    import psutil
    return [os.getpid(), psutil.Process().create_time()]


def other_run(note) -> bool:
    """Was this written by another server that is still running? (Its start time tells it from a
    later program that got the same number.)"""
    import psutil
    try:
        pid, born = note["run"]
        return pid != os.getpid() and abs(psutil.Process(pid).create_time() - born) < 2
    except (TypeError, KeyError, ValueError, psutil.Error):
        return False


class Writer:
    """Appends each line to the readable .md transcript and to a .jsonl data
    file (used by the dashboard's analytics), then pushes it to the dashboard."""

    def __init__(self, hub: "Hub"):
        self.hub = hub
        self.q = None                    # the utterance queue (set by main)
        self.pending: list = []          # .md lines waiting for anything said earlier
        self.unsaved: list = []          # (file, record) the disk refused: tried again with the next line
        self.md_warned = 0.0
        self.noted: list = []            # what is in .md-waiting.json now
        self.lock = threading.Lock()

    def _jl(self, when) -> Path:
        return TRANSCRIPTS / f"{when:%Y-%m-%d}.jsonl"

    def _paths(self, when):
        TRANSCRIPTS.mkdir(parents=True, exist_ok=True)
        md = TRANSCRIPTS / f"{when:%Y-%m-%d}.md"
        if not md.exists():
            md.write_text(f"# Voice call transcript, {when:%A %B} {when.day}, {when.year}\n\n", encoding="utf-8")
        return md, TRANSCRIPTS / f"{when:%Y-%m-%d}.jsonl"

    # Lines wait in memory for anything said before them, so a hard kill (or a power cut) used to
    # cost them their place in the .md. Their ids are kept in a small file meanwhile; at the next
    # start they are looked up in the .jsonl and added. The .md itself is never compared or
    # rebuilt: people can have edited it, and old lines exist only there.
    def note_waiting(self, more=()):
        """Save which lines aren't in the .md yet. Never in the way of the lines themselves."""
        try:
            with JSONL_LOCK:
                with self.lock:
                    now = [[x[6], f"{x[1]:%Y-%m-%d}"] for x in self.pending] + [list(x) for x in more]
                if now == self.noted:
                    return
                p = TRANSCRIPTS / WAITING_FILE
                if now:
                    tmp = p.with_suffix(".tmp")
                    tmp.write_text(json.dumps({"run": this_run(), "lines": now}), encoding="utf-8")
                    os.replace(tmp, p)
                else:
                    p.unlink(missing_ok=True)
                self.noted = now
        except Exception:
            pass

    def recover_md(self, wait: float = 10) -> int:
        """At start: lines the last run saved but didn't get into the .md any more."""
        end = time.time() + wait                 # (a server that is still stopping, or one started twice, writes its lines itself)
        while other_run((_read_json(TRANSCRIPTS / WAITING_FILE, None) or {})):
            if time.time() > end:
                return 0
            time.sleep(0.1)
        with JSONL_LOCK:
            d = _read_json(TRANSCRIPTS / WAITING_FILE, None)
            self.noted = None                    # (what is in the file is the last run's: it is written or removed below)
            days: dict[str, set] = {}
            for x in (d.get("lines") if isinstance(d, dict) and isinstance(d.get("lines"), list) else []):
                if isinstance(x, list) and len(x) == 2 and all(isinstance(v, str) for v in x) and DAY_NAME.fullmatch(x[1]):
                    days.setdefault(x[1], set()).add(x[0])
            if not days:
                self.note_waiting()
                return 0
            dead = {k for e in sync_deletions() for k in e.get("keys") or [] if isinstance(k, str)}      # (a delete that was cut off)
            found = []
            for day, ids in days.items():
                raw, md = _raw_day(day), TRANSCRIPTS / f"{day}.md"
                gone = {i for r in raw for i in r.get("replaces") or []}
                have = set(read_lines(md)) if md.exists() else set()
                for r in raw:
                    if r.get("id") not in ids or r.get("tomb") or r.get("via") or r["id"] in gone or r["id"] in dead or not r.get("text"):
                        continue
                    when = dt.datetime.fromtimestamp(r["t"] / 1000)
                    who, text, bg = str(r.get("speaker") or ""), str(r["text"]), bool(r.get("bg"))
                    # (another time zone now: its clock time would be wrong; or it did get in, just before the stop)
                    if f"{when:%Y-%m-%d}" == day and plain(md_line(when, who, r.get("chName"), text, bg)) not in have:
                        found.append((r["t"], when, who, text, r.get("chName"), 0.0, r["id"], bg))
            with self.lock:
                self.pending += found
            self.flush_md(force=True)
            self.note_waiting()
        if found:
            print(f"{len(found)} lines from before the last stop added to the .md transcript", flush=True)
        return len(found)

    def write(self, t_ms: float, dur_s: float, uid: str, speaker: str, text: str, ch: dict | None = None, bg: bool = False):
        when = dt.datetime.fromtimestamp(t_ms / 1000)
        jl = self._jl(when)
        rec = {"id": os.urandom(5).hex(), "t": int(t_ms), "end": int(t_ms + dur_s * 1000), "user": uid, "speaker": speaker, "text": text}
        if SYNC_RECENT and uid:
            with JSONL_LOCK:
                got = sync_recent_dup(rec)
                if got:                  # the other computer sent this speech already: keep its copy
                    return {**got, "_dup": True}
        un = self.hub.username_of(uid)
        if un:
            rec["username"] = un         # their Discord username: the same whatever name they show
        if bg:
            rec["bg"] = True             # not the person's own voice (a video, someone in their room)
        if ch and ch.get("id"):
            rec.update({"ch": ch["id"], "chName": ch.get("name"), "guild": ch.get("guild"), "guildName": ch.get("guildName")})
        # The data file first: trouble with the readable .md must never cost the line itself.
        with JSONL_LOCK:
            self.note_waiting([(rec["id"], f"{when:%Y-%m-%d}")])
            self.unsaved.append((jl, rec))
            self.save_unsaved()
            with self.lock:
                self.pending.append((t_ms, when, speaker, text, (ch or {}).get("name"), time.time(), rec["id"], bg))
        if uid:
            self.hub.people_dirty.add(uid)      # (once it is saved: their file is written from the transcripts)
        try:
            self._paths(when)            # the day's .md is there from its first line, even while the line waits its turn
        except OSError:
            pass                         # (flush_md says so and tries again)
        self.flush_md()
        print(f"[{when:%H:%M:%S}] {speaker}: {text}", flush=True)
        self.hub.publish({"type": "line", **rec})
        return rec

    def replace(self, old: list[dict], parts: list[tuple[float, float, str]]):
        """The 2B pass rewrote an utterance: new lines replace the live ones, in
        the data file, the dashboard and (if not written yet) the .md file."""
        if not old or not parts:
            return
        base = old[0]
        ids = [r["id"] for r in old]
        # Held throughout: a delete between the check and the writes would otherwise
        # bring the rewritten lines back into a call that was just deleted.
        with JSONL_LOCK:
            # Deleted (or archived away) since? Then there is nothing to rewrite.
            days = {dt.datetime.fromtimestamp(r["t"] / 1000).strftime("%Y-%m-%d") for r in old}
            if not still_there(days, ids):
                return
            new = []
            for i, (t_ms, end_ms, text) in enumerate(parts):
                rec = {"id": os.urandom(5).hex(), "t": int(t_ms), "end": int(max(end_ms, t_ms + 300)), "user": base["user"],
                       "speaker": base["speaker"], "text": text, "refined": True}
                for k in ("ch", "chName", "guild", "guildName", "bg", "username"):   # the 2B rewrite keeps the background flag
                    if k in base:
                        rec[k] = base[k]
                new.append(rec)
            # Each new line in its own day's file (a call can cross midnight), and a per-day note in every
            # day file that held an old one (so midnight-crossing rewrites never put a Day-1 tomb in Day 2).
            # The notes come last: if the disk fills up in between, the old line shows next to the new one.
            old_by_day: dict[str, list[dict]] = {}
            for r in old:
                old_by_day.setdefault(dt.datetime.fromtimestamp(r["t"] / 1000).strftime("%Y-%m-%d"), []).append(r)
            files: dict[str, list] = {}
            for rec in new:
                files.setdefault(dt.datetime.fromtimestamp(rec["t"] / 1000).strftime("%Y-%m-%d"), []).append(rec)
            # (only if none of it is in the .md yet: the new wording doesn't go next to the old one)
            with self.lock:
                unwritten = {x[6] for x in self.pending}
            if set(ids) <= unwritten:
                self.note_waiting([(r["id"], d) for d, rs in files.items() for r in rs])
            for d in sorted(set(files) - days):
                append_jsonl(self._jl(dt.datetime.strptime(d, "%Y-%m-%d")), files[d])
            for d in sorted(days, key=lambda d: d not in files):
                d_old = old_by_day.get(d) or old
                d_ids = [r["id"] for r in d_old if r.get("id")] or ids
                note = {"tomb": True, "t": int(min(r["t"] for r in d_old)), "replaces": d_ids, **({"ch": base["ch"]} if base.get("ch") else {})}
                append_jsonl(self._jl(dt.datetime.strptime(d, "%Y-%m-%d")), files.get(d, []) + [note])
            with self.lock:
                if all(any(x[6] == i for x in self.pending) for i in ids):      # not in the .md yet: swap them
                    self.pending = [x for x in self.pending if x[6] not in ids]
                    for rec in new:
                        w = dt.datetime.fromtimestamp(rec["t"] / 1000)
                        self.pending.append((rec["t"], w, rec["speaker"], rec["text"], rec.get("chName"), time.time(), rec["id"], bool(rec.get("bg"))))
        if base.get("user"):
            self.hub.people_dirty.add(base["user"])     # their people/ file still has the old wording
        self.hub.publish({"type": "replace", "ids": ids, "lines": new})
        self.flush_md()

    def save_unsaved(self):
        """Write lines to their day files, oldest first; what the disk refuses stays for next time."""
        with JSONL_LOCK:
            while self.unsaved:
                jl, rec = self.unsaved[0]
                try:
                    jl.parent.mkdir(parents=True, exist_ok=True)      # (here: the folder can be on a drive that is unplugged)
                    append_jsonl(jl, [rec])
                except OSError as e:
                    if time.time() - self.md_warned > 60:
                        self.md_warned = time.time()
                        print(f"Couldn't write {jl.name} ({e}); {len(self.unsaved)} lines wait in memory and are tried again", flush=True)
                    return
                except Exception as e:           # this one line can't be written at all: it mustn't hold up the rest
                    print(f"A line couldn't be saved and was left out: {type(e).__name__}", flush=True)
                self.unsaved.pop(0)

    def drop_pending(self, ids) -> list:
        """Lines deleted before they reached the .md: don't write them there later. Returns them,
        for put_back if the delete couldn't be done after all."""
        ids = set(ids)
        if not ids:
            return []
        self.unsaved = [x for x in self.unsaved if x[1].get("id") not in ids]
        with self.lock:
            out = [x for x in self.pending if x[6] in ids]
            self.pending = [x for x in self.pending if x[6] not in ids]
        self.note_waiting()
        return out

    def put_back(self, lines: list):
        with self.lock:
            self.pending += lines
        self.note_waiting()

    def watermark(self) -> float:
        """Clock time (ms) of the earliest speech that could still produce a line:
        someone mid-sentence, an utterance waiting in the queue, or the one being
        transcribed now. Everything said before it is final."""
        marks = []
        try:      # (read each person's utterance once: the event loop can empty it meanwhile)
            marks += [c[0][0] for c in (p.cur for p in list(self.hub.people.values())) if c]
        except Exception:
            return -float("inf")
        if self.q is not None:
            try:
                with self.q.mutex:
                    marks += [item[0] for item in list(self.q.queue)]
            except Exception:
                return -float("inf")
        if getattr(self.hub, "busy_t0", None) is not None:
            marks.append(self.hub.busy_t0)
        try:      # lines waiting for the 2B rewrite (gives up on ones older than a minute)
            marks += [it["t0"] for it in list(getattr(self.hub, "refine_q", ())) if time.time() - it["queued"] < 60]
        except Exception:
            return -float("inf")
        return min(marks) if marks else float("inf")

    def flush_md(self, force: bool = False):
        """Write .md lines in the order they were said, not the order they were
        transcribed (a long sentence finishes after a short reply that came later)."""
        if self.unsaved:
            self.save_unsaved()
        if not self.pending:
            return
        # Under the transcript lock, so a delete that rewrites the .md can't lose a line
        # appended meanwhile, and lines it drops from pending can't be written after it.
        with JSONL_LOCK:
            with self.lock:
                self._flush(force)
            self.note_waiting()

    def _flush(self, force: bool):
        if not self.pending:
            return
        wm, now = self.watermark(), time.time()
        self.pending.sort(key=lambda x: x[0])
        cut = 0
        for i, x in enumerate(self.pending):
            if force or x[0] < wm or now - x[5] > 90:
                cut = i + 1
        if not cut:
            return
        ready, self.pending = self.pending[:cut], self.pending[cut:]
        for i, (t_ms, when, speaker, text, chname, _, _, bg) in enumerate(ready):
            try:
                md, _ = self._paths(when)
                append_md(md, plain(md_line(when, speaker, chname, text, bg)) + "\n\n")
            except OSError as e:          # locked by another program, read-only, a full disk: these lines wait
                self.pending = ready[i:] + self.pending
                if time.time() - self.md_warned > 60:
                    self.md_warned = time.time()
                    print(f"Couldn't write the .md transcript ({e}); trying again later (nothing is lost)", flush=True)
                return


def md_line(when, speaker: str, chname, text: str, bg: bool) -> str:
    # Background voices are marked, so the readable transcript doesn't put a video's words in their mouth.
    return f"**[{when:%H:%M:%S}] {speaker}{f' · {chname}' if chname else ''}:** {BG_MARK if bg else ''}{text}"


def append_md(md: Path, text: str):
    """Add to the end of a day's .md, on a line of its own: someone can have edited the file and
    saved it without a last line break. A write the disk cuts off is taken back."""
    with md.open("rb+", buffering=0) as f:      # (unbuffered: closing it must not write what was just taken back)
        size = f.seek(0, os.SEEK_END)
        if size:
            f.seek(size - 1)
            if f.read(1) not in b"\r\n":
                text = "\n\n" + text
        try:
            f.seek(size); data = text.replace("\n", os.linesep).encode("utf-8")
            while data:
                data = data[f.write(data):]
        except OSError:
            try:
                os.truncate(md, size)
            except OSError:
                pass
            raise


def md_in(t: int, who: str, stretches) -> bool:
    """Is an .md line (1-second time, \"Speaker · Channel\") inside one of these (start, end,
    channel name or None) stretches? Another channel's line at the same time is not."""
    def same(name):                                 # name: one channel name, a set of them (a renamed channel), or None
        if not name or " · " not in who:
            return True
        # (by its ending: a channel's own name can hold a " · " too)
        return any(who.endswith(" · " + n) for n in (name if isinstance(name, (set, frozenset)) else (name,)))
    return any(s0 - 1000 <= t <= e0 + 1000 and same(name) for s0, e0, name in stretches)


def md_marks(recs: list[dict]) -> set:
    """(second, text) of lines that stay, to tell apart .md lines in the hour the clocks go back."""
    return {(int(r["t"] // 1000), r.get("text")) for r in recs if not r.get("tomb")}


def md_text(m) -> str:
    return m.group(5)[len(BG_MARK):] if m.group(5).startswith(BG_MARK) else m.group(5)


def md_clock(day: str, found: list, recs: list[dict]):
    """For a day's .md lines (MD_LINE matches): a function giving the moment(s) each one can mean.
    The .md has clock times only, so after the computer's time zone changed they read hours off. The
    same lines in the .jsonl have the real time: if most lines without a match there are the same
    whole number of quarter hours away from one, that is how far off they are. (A line whose words
    only fit another distance has that one: the clocks changed that day, or it was a day of travel.)"""
    base = dt.datetime.strptime(day, "%Y-%m-%d")
    here = lambda m: md_times(base, *(int(x) for x in m.groups()[:3]))
    said: dict = {}
    for r in recs:
        if not r.get("tomb") and not r.get("via") and isinstance(r.get("text"), str):      # (what came by sync isn't in this .md)
            said.setdefault(r["text"], set()).add(int(r["t"] // 1000))
    off, votes = {}, {}                              # line -> how far off it can be; distance -> lines that fit it
    for m in found:
        secs, times = said.get(md_text(m), ()), here(m)
        if any(t // 1000 + k in secs for t in times for k in (0, -1, 1)):      # (not each of the many "Yeah." against all the others)
            continue
        near = off.setdefault(m.string, set())
        t = times[0] // 1000
        if len(secs) > 600:                          # said very often: fewer distances to try than times it was said
            near.update(q for q in range(-26 * 3600, 26 * 3600 + 1, 900) if q and any(t + q + k in secs for k in (0, -1, 1)))
            continue
        for s in secs:
            d = s - t; q = round(d / 900) * 900
            if q and abs(d - q) <= 1 and abs(q) <= 26 * 3600:
                near.add(q)
    for near in off.values():
        for q in near:
            votes[q] = votes.get(q, 0) + 1
    most = lambda q: (votes[q], -abs(q), q)          # as many lines for two of them: the nearest
    best = max(votes, key=most, default=0)
    if sum(map(bool, off.values())) * 2 < max(1, len(off)):
        return here
    def clock(m):
        if m.string not in off:
            return here(m)
        near = off[m.string]
        t = here(m)[0] + (max(near, key=most) if near else best) * 1000       # (best has the most votes: it wins where it fits)
        return [t, t]                                # (worked out, not read: md_hit looks whether that line stays)
    return clock


def md_hit(times: list[int], m, stretches, kept: set) -> bool:
    """Does this .md line (a MD_LINE match), said at one of `times`, belong to the stretches being deleted?"""
    if not any(md_in(t, m.group(4), stretches) for t in times):
        return False
    return len(times) == 1 or not any((t // 1000, md_text(m)) in kept for t in times)


def tomb_needed(r: dict, kept_ids: set) -> bool:
    """A note that the 2B pass replaced a line, while that line stays in the file (another
    channel's call): without the note the replaced line would come back."""
    return bool(r.get("tomb")) and any(i in kept_ids for i in r.get("replaces") or [])


WAITING_FILE = ".md-waiting.json"     # in transcripts/: ids of lines that aren't in the .md yet
BG_MARK = "(background voice) "      # .md prefix for lines that didn't sound like the speaker
MD_LINE = re.compile(r"^\*\*\[(\d\d):(\d\d):(\d\d)\] (.+?):\*\* (.*)$")


DAY_NAME = re.compile(r"\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])")


def one_copy(r):
    """A record with its names and ids shared between lines instead of kept once per line: about half the memory."""
    if type(r) is not dict:
        return r
    return {sys.intern(k): sys.intern(v) if type(v) is str and k in SHARED_FIELDS else v for k, v in r.items()}


SHARED_FIELDS = {"user", "speaker", "username", "ch", "chName", "guild", "guildName", "via"}


def load_day(day: str) -> list[dict]:
    """All lines for a day. Older lines that predate the .jsonl data file are
    recovered from the .md transcript (duration estimated from word count)."""
    recs: list[dict] = []
    jl, md = TRANSCRIPTS / f"{day}.jsonl", TRANSCRIPTS / f"{day}.md"
    if jl.exists():
        for line in read_lines(jl):
            try:
                r = one_copy(json.loads(line))
            except ValueError:
                continue
            if good_rec(r):                 # (a stray value or a broken record is skipped)
                recs.append(r)
    synced_text: dict = {}
    for r in recs:
        if r.get("via") and r.get("text"):
            synced_text.setdefault(sync.norm_text(r["text"]), []).append(r["t"])
    first = min((r["t"] for r in recs if not r.get("via")), default=float("inf"))   # lines synced in don't count:
    if md.exists():                                                                    # the .md holds only this machine's
        found = [m for m in map(MD_LINE.match, read_lines(md)) if m]
        clock = md_clock(day, found, recs)
        for m in found:
            who, text = m.group(4), m.group(5)
            times = clock(m)
            t = times[0]
            if times[-1] >= first - 1000:
                continue
            if synced_text and any(abs(x - t) <= 2500 for x in synced_text.get(sync.norm_text(text), ())):
                continue                                  # the other computer sent this same speech
            words = max(1, len(text.split()))
            recs.append({"t": t, "end": t + int(words / 2.6 * 1000), "user": "", "speaker": who, "text": text})
    for r in recs:
        if not r.get("tomb"):              # a line missing its end or text still loads, as a short empty one
            if not isinstance(r.get("end"), (int, float)):
                r["end"] = r["t"]
            if not isinstance(r.get("text"), str):
                r["text"] = "" if r.get("text") is None else str(r["text"])
            if not isinstance(r.get("speaker"), str):
                r["speaker"] = "" if r.get("speaker") is None else str(r["speaker"])
    for r in recs:
        r["t"] = line_start(r)                        # (a line whose saved start is far too early)
    gone = {x for r in recs for x in (r.get("replaces") or [])}   # lines the 2B pass rewrote
    if gone or any(r.get("tomb") for r in recs):
        recs = [r for r in recs if not r.get("tomb") and r.get("id") not in gone]
    recs.sort(key=lambda r: r["t"])
    return recs


GAP_MS = 15 * 60 * 1000
_day_cache: dict[str, tuple[float, list, list]] = {}


def day_data(day: str) -> tuple[list[dict], list[dict]]:
    """(lines, calls) for a day, cached until its files change."""
    files = [TRANSCRIPTS / f"{day}.jsonl", TRANSCRIPTS / f"{day}.md"]
    stamp = tuple((st.st_mtime_ns, st.st_size) for st in (f.stat() for f in files if f.exists()))   # size too: two writes can share a timestamp
    if not stamp:
        _day_cache.pop(day, None)
        return [], []
    hit = _day_cache.get(day)
    if hit and hit[0] == stamp:
        return hit[1], hit[2]
    recs = load_day(day)
    calls = build_calls(day, recs)
    _day_cache[day] = (stamp, recs, calls)
    return recs, calls


def build_calls(day: str, recs: list[dict]) -> list[dict]:
    """Split a day into calls: a new call starts when the voice channel
    changes or after 15 quiet minutes."""
    calls: list[dict] = []
    open_by_ch: dict = {}              # several calls can run at once, one per voice channel
    for r in recs:
        ch = r.get("ch")
        cur = open_by_ch.get(ch) if ch else (calls[-1] if calls else None)
        if ch and cur is None and calls and not calls[-1]["ch"] and r["t"] - calls[-1]["end"] < GAP_MS:
            cur = calls[-1]                # older lines without a channel: the call they belong to
        if cur and r["t"] - cur["end"] < GAP_MS and (not ch or not cur["ch"] or ch == cur["ch"]):
            cur["lines"].append(r); cur["end"] = max(cur["end"], r["end"])
            if ch and not cur["ch"]:
                cur.update(ch=ch, chName=r.get("chName"), guild=r.get("guild"), guildName=r.get("guildName"))
                open_by_ch[ch] = cur
        else:
            calls.append({"day": day, "start": r["t"], "end": r["end"], "ch": ch, "chName": r.get("chName"),
                          "guild": r.get("guild"), "guildName": r.get("guildName"), "lines": [r]})
            if ch:
                open_by_ch[ch] = calls[-1]
    out = []
    for c in calls:
        talk: dict[str, float] = {}
        words = 0
        own = [r for r in c["lines"] if not r.get("bg")]     # background voices aren't the person talking
        for r in own:
            talk[r["speaker"]] = talk.get(r["speaker"], 0) + (r["end"] - r["t"]) / 1000
            words += len(r["text"].split())
        people = sorted(talk.items(), key=lambda kv: -kv[1])
        out.append({"id": f"{day}@{c['start']}", "day": day, "start": c["start"], "end": c["end"],
                    "ch": c["ch"], "chName": c["chName"], "guild": c["guild"], "guildName": c["guildName"],
                    "people": [p for p, _ in people], "lines": len(own), "words": words,
                    "total": len(c["lines"]),          # every line, background included (what a delete removes)
                    "preview": next((r["text"] for r in reversed(own) if len(r["text"]) > 20), own[-1]["text"] if own else "")[:120]})
    return out


def srv_key(c: dict) -> str:
    if c.get("guild"):
        return "g:" + c["guild"]
    if c.get("guildName"):
        return "gn:" + c["guildName"]
    return "dm" if c.get("chName") == "Private call" else "unknown"


def ch_key(c: dict) -> str:
    return srv_key(c) + "|" + (c.get("ch") or c.get("chName") or "?")


def group_match(c: dict, kind: str, key: str, parts: dict | None = None) -> bool:
    if kind == "call":                     # a merged call matches every one of its parts
        return c["id"] == key or (parts or {}).get(c["id"]) == key
    return (kind == "channel" and ch_key(c) == key) or (kind == "server" and srv_key(c) == key)


# ---------------------------------------------------------------- merged calls
# Calls are split automatically (a new channel, 15 quiet minutes, midnight). You
# can merge several into one: the groups are kept in merges.json as lists of the
# calls' own ids, so merging changes no transcript and is undone by removing
# the group. A merged call takes the id of its earliest part.
def merges_path() -> Path:
    return TRANSCRIPTS.parent / "merges.json"


def json_unreadable(path: Path, field: str) -> bool:
    """The file is there but can't be read as this app wrote it (cut off, or edited badly).
    Missing is fine (nothing saved yet); unreadable must never pass for empty in sync, where
    \"empty\" would undo everything both machines had."""
    try:
        raw = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return False
    except OSError:
        return True
    try:
        d = json.loads(raw)
        return not isinstance(d, dict) or not isinstance(d.get(field, []), list)
    except ValueError:
        return True


def keep_damaged(path: Path, field: str):
    """Before replacing an unreadable file, keep a copy of it to look at (once)."""
    try:
        path.read_bytes()
    except OSError:
        return                                         # missing, or held by another program: not damaged
    if json_unreadable(path, field):
        try:
            dst = path.with_suffix(path.suffix + ".damaged")
            if not dst.exists():
                shutil.copyfile(path, dst)
        except OSError:
            pass
        # Starting over here must not read as "everything removed" at the next sync: with no
        # shared past for it, both computers' lists are put together instead.
        part = {"groups": "merges", "keys": "archive"}[field]
        for f in (TRANSCRIPTS.parent / "sync").glob("base-*.json"):
            if f.name.endswith(".pending.json"):
                continue
            b = _read_json(f, None)
            if isinstance(b, dict):
                # ... and until that has happened, this short list isn't handed out: the other computer
                # does have a shared past, and would take everything missing from it as removed.
                b.pop(part, None); b["reset"] = sorted({*b.get("reset", []), part})
                _write_json(f, b)


def merge_groups() -> list[list[str]]:
    try:
        groups = read_saved(merges_path()).get("groups", [])
        return [[str(i) for i in g] for g in groups if isinstance(g, list) and len(g) >= 2]
    except OSError:                                  # (only inside changing())
        raise
    except Exception:
        return []


@in_changing
def save_merge_groups(groups: list[list[str]]):
    read_saved(merges_path()); keep_damaged(merges_path(), "groups")      # (held: OSError, before anything is written)
    tmp = merges_path().with_suffix(".json.tmp")
    tmp.write_text(json.dumps({"groups": [g for g in groups if len(g) >= 2]}, indent=1), encoding="utf-8")
    swap_in(tmp, merges_path())


@in_changing
def merge_calls(ids: list[str]) -> dict:
    """Merge these calls (and any merged calls they already belong to) into one."""
    with JSONL_LOCK:                       # (runs off the event loop: two changes at once must not undo each other)
        return _merge_calls(ids)


def _merge_calls(ids: list[str]) -> dict:
    find = _call_lookup()
    raw = {c["id"] for d in all_days() for c in day_data(d)[1]}
    ids = [i for i in dict.fromkeys((find(x) or {"id": x})["id"] for x in ids) if i in raw]
    groups = kept_groups()
    owner = {i: g[0] for g in groups for i in g}
    if len({owner.get(i, i) for i in ids}) < 2:             # two different calls (or merged calls) at least
        return {"error": "pick at least two calls"}
    joined = set(ids)
    for g in [g for g in groups if joined & set(g)]:      # merging into an already merged call
        joined |= set(g); groups.remove(g)
    if len(joined) < 2:
        return {"error": "pick at least two calls"}
    parts = sorted(joined, key=lambda i: (i.split("@")[0], int(i.split("@")[1])))
    groups.append(parts)
    save_merge_groups(groups)
    here = [i for i in parts if i in raw]     # (the group can hold calls only the other computer has)
    return {"ok": True, "id": here[0], "parts": len(here)}


@in_changing
def unmerge_call(cid: str) -> dict:
    with JSONL_LOCK:
        find = _call_lookup()
        now = (find(cid) or {"id": cid})["id"]
        groups = kept_groups()
        hit = [g for g in groups if cid in g or now in g or any((find(x) or {}).get("id") == now for x in g)]
        save_merge_groups([g for g in groups if g not in hit])
    return {"ok": bool(hit), "parts": len(hit[0]) if hit else 0}


def _deleted_stretches() -> list:
    num = lambda v: isinstance(v, (int, float)) and not isinstance(v, bool)
    return [x for e in sync_deletions() for x in e.get("ranges") or [] if isinstance(x, list) and len(x) == 3 and num(x[0]) and num(x[1])]


def load_problem(mid: str, e: BaseException, again: bool = False, what: str = "speech model") -> str:
    """Why a model didn't load, in words for the dashboard."""
    mid = next((m["name"] for m in MODELS if m["id"] == mid), mid)
    kinds = {c.__name__ for c in type(e).__mro__}
    code = getattr(getattr(e, "response", None), "status_code", None)
    if isinstance(code, int) and 400 <= code < 500:
        return f"{mid}: the download site refused the {what} (error {code}). Pick another model, or try again later."
    if kinds & {"LocalEntryNotFoundError", "OfflineModeIsEnabled", "HfHubHTTPError", "ConnectionError", "ConnectError", "ConnectTimeout", "ReadTimeout", "Timeout"} or "cached snapshot" in str(e):
        return f"{mid}: couldn't download the {what}. Check your internet connection." + (" Earshot keeps trying." if again else "")
    return f"{mid}: {str(e)[:200] or type(e).__name__}"


_DELETION_SEEN: dict = {}            # deletion id -> when it was first seen here
local_day = lambda ms: dt.date.fromtimestamp(ms / 1000)


def in_deleted_call(t: float, ch) -> bool:
    """Was this said in a call that was deleted since? Its first or last words can lie outside the
    deleted stretch, if they had no line yet."""
    for e in sync_deletions():
        at = e.get("at") or 0
        # (its clock can be ahead of this one: what is said after the delete got here is never part of it)
        at = min(at, _DELETION_SEEN.setdefault(e.get("id"), time.time() * 1000))
        for x in e.get("ranges") or []:
            # a call ends at midnight: words from after it belong to the next day's, which wasn't deleted
            near = t <= at and any(local_day(t) == local_day(s) for s in x[:2])
            if sync.in_ranges({"t": t, "ch": ch}, [x], slack=GAP_MS - 1 if near else 0):
                return True
    return False


def _call_at(calls: list[dict], t: int, deleted: list) -> dict | None:
    """The call a stored start time means, when no call has exactly that start: the one covering it
    with the nearest start (two channels can overlap: the first in the list isn't necessarily it).
    If a deleted call started nearer to it, that was the one: a call in another channel at the same
    time must not become archived or merged in its place."""
    cands = [c for c in calls if c["start"] - 60000 <= t <= c["end"]]
    best = min(cands, key=lambda c: abs(c["start"] - t), default=None)
    was = min(((abs(s - t), ch) for s, e, ch in deleted if ch and s - 60000 <= t <= e), default=None, key=lambda x: x[0])
    if best and was and was[0] < abs(best["start"] - t) and best["ch"] and best["ch"] != was[1]:
        best = min((c for c in cands if c["ch"] == was[1]), key=lambda c: abs(c["start"] - t), default=None)
    return best


def _call_lookup():
    """A stored call id -> that call now, or None. A call's id is the day and start of its
    first line, so it changes if an earlier line arrives late: a stored id that no
    longer exists is matched to the call on that day (or adjacent local day) that covers its time."""
    calls = {d: day_data(d)[1] for d in all_days()}
    ids = {c["id"]: c for cs in calls.values() for c in cs}
    deleted = _deleted_stretches()
    def find(i):
        if i in ids:
            return ids[i]
        try:
            d, t = i.split("@"); t = int(t)
        except ValueError:
            return None
        hit = _call_at(calls.get(d, []), t, deleted)
        if hit:
            return hit
        try:
            dt_t = dt.datetime.fromtimestamp(t / 1000)
            local_d = dt_t.strftime("%Y-%m-%d")
            adj = [local_d, (dt_t - dt.timedelta(days=1)).strftime("%Y-%m-%d"), (dt_t + dt.timedelta(days=1)).strftime("%Y-%m-%d")]
        except (OSError, OverflowError, ValueError):
            adj = []
        for cd in dict.fromkeys(adj):
            if cd != d and cd in calls:
                hit = _call_at(calls[cd], t, deleted)
                if hit:
                    return hit
        return None
    return find


def _joined(groups: list[list[str]]) -> list[list[str]]:
    """Groups that share a call are one merged call (two calls can grow into one when a
    line in between arrives late): kept apart, one of them would hide the other's calls."""
    out: list[list[str]] = []
    for g in groups:
        for x in [x for x in out if set(x) & set(g)]:
            out.remove(x); g = x + g
        out.append(list(dict.fromkeys(g)))
    return [g for g in out if len(g) >= 2]


def kept_groups() -> list[list[str]]:
    """The merge groups in today's call ids. A call this computer can't find (it is filed under
    another day here: the other computer is in another time zone) keeps the id it came with, so
    saving the groups doesn't break them up."""
    find = _call_lookup()
    now = lambda i: (find(i) or {"id": i})["id"]
    return _joined([list(dict.fromkeys(now(i) for i in g if re.fullmatch(r"\d{4}-\d{2}-\d{2}@\d+", i))) for g in merge_groups()])


def resolved_groups() -> list[list[str]]:
    """The merge groups, with only the calls that are here."""
    find = _call_lookup()
    return _joined([list(dict.fromkeys(c["id"] for c in map(find, g) if c)) for g in merge_groups()])


def merged_id_of() -> dict[str, str]:
    """call id -> id of the merged call it is part of, as /api/calls shows it."""
    return {p["id"]: c["id"] for c in all_calls() if c.get("merged") for p in c["parts"]}


def merged_before() -> dict:
    """Which call each merged id means right now; taken before a delete, for prune_merges."""
    find = _call_lookup()
    return {i: (c["id"], c["ch"]) for g in merge_groups() for i in g if (c := find(i))}


@in_changing
def prune_merges(before: dict):
    """after a delete: take the calls it removed out of their groups; keep groups that still have two."""
    with JSONL_LOCK:
        if merges_path().exists() and not json_unreadable(merges_path(), "groups"):
            find = _call_lookup()
            def left(i):
                was, c = before.get(i), find(i)
                # (a call in another channel at that time is not what is left of it)
                return not was or (c is not None and (c["id"] == was[0] or c["ch"] == was[1]))
            save_merge_groups([[i for i in g if left(i)] for g in merge_groups()])
            save_merge_groups(kept_groups())


def all_calls() -> list[dict]:
    """Every call, newest first, with merged calls folded into one entry.
    Each call lists its parts ({id, day, start, end, ch}); a plain call has one."""
    raw = [c for d in all_days() for c in reversed(day_data(d)[1])]
    by_id = {c["id"]: c for c in raw}
    part = lambda c: {k: c[k] for k in ("id", "day", "start", "end", "ch")}
    named = lambda c: {**part(c), **{k: c.get(k) for k in ("chName", "guild", "guildName")}}     # (parts of a merged call can be in different channels)
    merged, used = {}, set()
    for g in resolved_groups():
        cs = sorted((by_id[i] for i in g if i in by_id), key=lambda c: c["start"])
        if len(cs) < 2:
            continue
        first, talk = cs[0], {}
        for c in cs:
            for rank, p in enumerate(c["people"]):
                talk[p] = talk.get(p, 0) + 1 / (rank + 1)        # people ranked by how high they were in each part
        latest = max(cs, key=lambda c: c["end"])             # channel and server of where it is now
        merged[first["id"]] = {**first, **{k: latest[k] for k in ("ch", "chName", "guild", "guildName")},
                               "start": first["start"], "end": max(c["end"] for c in cs),
                               "people": sorted(talk, key=lambda p: -talk[p]),
                               "lines": sum(c["lines"] for c in cs), "words": sum(c["words"] for c in cs),
                               "total": sum(c["total"] for c in cs), "preview": cs[-1]["preview"],
                               "merged": True, "parts": [named(c) for c in cs],
                               "chNames": list(dict.fromkeys(c["chName"] or "" for c in cs))}
        used |= {c["id"] for c in cs[1:]}
    out = []
    for c in raw:
        if c["id"] in used:
            continue
        out.append(merged.get(c["id"]) or {**c, "parts": [part(c)]})
    out.sort(key=lambda c: -c["parts"][-1]["start"])          # newest first, by each call's latest part
    return out


def archive_path() -> Path:
    return TRANSCRIPTS.parent / "archive.json"


def archived_keys() -> set[str]:
    try:
        return set(read_saved(archive_path()).get("keys", []))
    except OSError:
        raise
    except Exception:
        return set()


@in_changing
def set_archived(key: str, on: bool):
    """A merged call is archived with every call in it, so they stay archived if it is split later
    (here, or on the other computer meanwhile). It shows as archived when its first call is."""
    with JSONL_LOCK:
        keys, own = archived_keys(), {key}
        if key.startswith("call:"):
            find, i = _call_lookup(), key[5:]
            now = (find(i) or {"id": i})["id"]
            ids = next((g for g in resolved_groups() if now in g), [now])
            own |= {"call:" + x for x in ids}
            if not on:                     # (also under the id it had when it was archived)
                own |= {k for k in keys if k.startswith("call:") and (find(k[5:]) or {}).get("id") in ids}
        save_archived(keys | own if on else keys - own)


def archived_now() -> set[str]:
    """The archived keys, with calls under the id they have today."""
    find = _call_lookup()
    return {"call:" + (find(k[5:]) or {"id": k[5:]})["id"] if k.startswith("call:") else k for k in archived_keys()}


@in_changing
def save_archived(keys: set):
    read_saved(archive_path()); keep_damaged(archive_path(), "keys")
    tmp = archive_path().with_suffix(".json.tmp")
    tmp.write_text(json.dumps({"keys": sorted(keys)}, indent=1), encoding="utf-8")
    swap_in(tmp, archive_path())


def delete_group(kind: str, key: str) -> dict:
    """Remove every line of a call / channel / server from the transcripts.
    Removed lines go to transcripts/.trash/ (recoverable), not into the void.
    The deletion is logged for sync, so the other machine deletes them too."""
    touched: dict[str, int] = {}
    try:
        with JSONL_LOCK:
            return _delete_group(kind, key, touched)
    finally:                                      # (also when it stopped halfway: for the days that did go)
        lines_went(touched)


PEOPLE_FILES_NOW = threading.Event()


def lines_went(touched: dict):
    """Lines of these people were deleted ({uid: earliest lost line}): what was made from them goes too."""
    if not touched:
        return
    if HUB:
        HUB.people_dirty |= set(touched)          # their people/ files still have the lines: written again now
        PEOPLE_FILES_NOW.set()
    if PERSONA_BOOK:
        try:
            PERSONA_BOOK.forget(touched)
        except OSError as e:
            print(f"Personality reads made from deleted lines couldn't be saved away: {e}", flush=True)


def trash_stamp(tag: str = "") -> str:
    """A name for this delete's copies in transcripts/.trash that no other delete has."""
    base = stamp = dt.datetime.now().strftime("%Y%m%d-%H%M%S") + tag
    n = 1
    while any((TRANSCRIPTS / ".trash").glob(f"*-deleted-{glob.escape(stamp)}.*")):
        n += 1; stamp = f"{base}-{n}"
    return stamp


def to_trash(name: str, text: str) -> Path:
    """Keep a copy of what a delete takes away. A copy that couldn't be written whole doesn't stay."""
    p = TRANSCRIPTS / ".trash" / name
    p.parent.mkdir(parents=True, exist_ok=True)
    f = p.open("x", encoding="utf-8")            # (never into another delete's copy)
    try:
        with f:
            f.write(text)
    except BaseException:
        p.unlink(missing_ok=True)
        raise
    return p


def cut_day(d: str, jl: Path, keep: list, gone: list, gone_ids: list, stretches: list, stamp: str, kept: set, copy: Path | None) -> int:
    """Take the lines out of a day: the readable .md first, the .jsonl last. If neither could be
    changed, the copy in the trash goes again (nothing was deleted)."""
    n_md = 0
    waited = WRITER.drop_pending(gone_ids) if WRITER else []       # not written to the .md yet: never will be
    try:
        n_md = _md_cut(d, stretches, stamp, kept)
        if gone:
            tmp = jl.with_suffix(".jsonl.tmp"); tmp.write_text("".join(l + "\n" for l in keep), encoding="utf-8"); swap_in(tmp, jl)
    except BaseException:
        if waited:
            WRITER.put_back(waited)
        if copy and not n_md:
            copy.unlink(missing_ok=True)
        raise
    finally:
        _day_cache.pop(d, None)
    return n_md


def _delete_group(kind: str, key: str, touched: dict) -> dict:
    """In this order, so that stopping anywhere (a crash, a locked file) never half-deletes:
    work out what goes, copy it to the trash, log it for sync, then per day the readable .md
    first and the .jsonl last. A line is gone once it is out of the .jsonl; until then the call is still there to
    delete again. (The other way round, the .md would bring the lines back without their call.)"""
    stamp = trash_stamp()
    n_lines = n_calls = 0
    lost: dict[str, dict] = {}            # day -> who loses lines -> earliest lost line (their reads since then used it)
    archived, call_of, ids = archived_keys(), _call_lookup(), set()
    if kind == "call":
        key = (call_of(key) or {"id": key})["id"]
    del_ranges: list = []                 # for sync: the stretches cut, and the lines that went
    del_keys: list = []
    parts, before = merged_id_of(), merged_before()
    cuts: list = []                       # per day: what to put in the trash, and how each file looks after
    for d in all_days():
        recs_d, calls = day_data(d)
        targets = [c for c in calls if group_match(c, kind, key, parts)]
        if not targets:
            continue
        # each call's channel name(s), as its .md lines carry them (a channel renamed mid-call has two)
        md_names = {c["id"]: ({r.get("chName") for r in recs_d if c["start"] <= r["t"] <= c["end"]
                               and (not r.get("ch") or not c["ch"] or r.get("ch") == c["ch"])} - {None}) or None for c in targets}
        n_calls += len(targets); ids |= {c["id"] for c in targets}
        who = lost.setdefault(d, {})
        ranges = [(c["start"], c["end"], c["ch"]) for c in targets]
        del_ranges.extend([c["start"], c["end"], c["ch"]] for c in targets)
        def hit(t, ch, slack=0):
            return any(s0 - slack <= t <= e0 + slack and (not ch or not cc or ch == cc) for s0, e0, cc in ranges)
        jl, md = TRANSCRIPTS / f"{d}.jsonl", TRANSCRIPTS / f"{d}.md"
        md_more, kept = [], set()
        keep, gone, gone_ids = [], [], []
        if jl.exists():
            stays = [r for r in _raw_day(d) if not hit(line_start(r), r.get("ch"))]
            kept_ids, kept = {r.get("id") for r in stays if not r.get("tomb")}, md_marks(stays)
            for line in read_lines(jl):
                try:
                    r = json.loads(line)
                except ValueError:
                    keep.append(line); continue
                if not good_rec(r):
                    keep.append(line); continue
                if hit(line_start(r), r.get("ch")) and not tomb_needed(r, kept_ids):
                    gone.append(line)
                    gone_ids.append(r.get("id"))
                    del_keys.append(sync.rec_key(r))
                    if not r.get("tomb"):
                        md_more.append((r["t"], r["t"], r.get("chName")))    # (where the .md has it, if its start was put right)
                    if r.get("user"):
                        who[r["user"]] = min(who.get(r["user"], r["t"]), r["t"])
                else:
                    keep.append(line)
        cuts.append((d, jl, md, keep, gone, gone_ids, [(c["start"], c["end"], md_names.get(c["id"])) for c in targets] + md_more, kept))
    # The trash first: a disk that can't take it stops the delete before the other computer is told of it.
    # archived calls among them, by whatever id they were archived under
    dead = {k for k in archived if k.startswith("call:") and (call_of(k[5:]) or {}).get("id") in ids}
    copies: dict[str, Path] = {}
    try:
        for d, _, _, _, gone, *_ in cuts:
            if gone:
                copies[d] = to_trash(f"{d}-deleted-{stamp}.jsonl", "\n".join(gone) + "\n")
        if del_keys or del_ranges:
            total: dict[str, int] = {}
            for u, t in ((u, t) for who in lost.values() for u, t in who.items()):
                total[u] = min(total.get(u, t), t)
            sync_log_deletion(kind, key, del_ranges, del_keys, total)
        for d, jl, md, keep, gone, gone_ids, md_stretches, kept in cuts:
            n_md = cut_day(d, jl, keep, gone, gone_ids, md_stretches, stamp, kept, copies.pop(d, None))
            n_lines += len(gone) if jl.exists() else n_md
            for u, t in lost[d].items():
                touched[u] = min(touched.get(u, t), t)
            _prune_qa_day(d, gone_ids)
    except BaseException:
        for p in copies.values():         # days it never got to: nothing of them was deleted
            p.unlink(missing_ok=True)
        raise
    # The lines are gone. Tidying the lists that named those calls can't undo that, so it can't fail the delete either.
    try:
        with changing():
            archived = archived_keys()
            rest = archived - {f"{kind}:{key}"} - dead
            if rest != archived and not json_unreadable(archive_path(), "keys"):       # (a damaged list is left for a person to replace, not emptied here)
                save_archived(rest)
    except OSError as e:
        print(f"Deleted, but the list of archived calls couldn't be saved: {e}", flush=True)
    try:
        prune_merges(before)              # (first: once its calls are gone, their ids could be taken for another channel's)
        if kind == "call" and not json_unreadable(merges_path(), "groups"):
            unmerge_call(key)
    except OSError as e:
        print(f"Deleted, but the list of merged calls couldn't be saved: {e}", flush=True)
    return {"calls": n_calls, "lines": n_lines}


def search_all(q: str, limit: int = 300, hide_bg: bool = False) -> dict:
    """Every transcript, newest first: the first `limit` lines whose text or speaker has q
    (already lower-cased), and how many there are in all. Runs off the event loop."""
    hits, total, parts = [], 0, merged_id_of()
    for d in all_days():
        recs, calls = day_data(d)
        for r in reversed(recs):
            if hide_bg and r.get("bg"):
                continue
            if q in (r.get("text") or "").lower() or q in (r.get("speaker") or "").lower():
                total += 1
                if len(hits) >= limit:
                    continue
                call = next((c for c in calls if c["start"] <= r["t"] <= c["end"]
                             and (not r.get("ch") or not c.get("ch") or r["ch"] == c["ch"])), None)
                hits.append({"day": d, "t": r["t"], "speaker": r.get("speaker") or "", "text": r.get("text") or "", "bg": bool(r.get("bg")),
                             "chName": r.get("chName") or (call or {}).get("chName"),
                             "guildName": r.get("guildName") or (call or {}).get("guildName"),
                             "call": call and parts.get(call["id"], call["id"])})
    return {"hits": hits, "total": total}


def parse_parts(raw: str) -> list | None:
    """'day~start~end~channel;...' from the dashboard: the stretches a (merged) call covers."""
    from urllib.parse import unquote_plus
    out = []
    for sp in unquote_plus(raw or "").split(";"):
        bits = sp.split("~")
        if len(bits) == 4 and re.fullmatch(r"\d{4}-\d{2}-\d{2}", bits[0]) and all(re.fullmatch(r"[0-9]{1,15}", b) for b in bits[1:3]):
            out.append((bits[0], int(bits[1]), int(bits[2]), bits[3]))
    return out or None


# ---------------------------------------------------------------- people
# Everyone ever heard, by their Discord id (it never changes, unlike display
# names). people.json holds the usernames and names each id has used; every
# person with a known username also gets people/<username>.md with all their lines.
_WIN_RESERVED = {"con", "prn", "aux", "nul", *(f"com{i}" for i in range(1, 10)), *(f"lpt{i}" for i in range(1, 10))}


def safe_file_name(name: str) -> str:
    base = re.sub(r"[^\w.-]+", "_", name).strip("._")[:60] or "person"
    if base.split(".", 1)[0].lower() in _WIN_RESERVED:
        base = f"_{base}"
    return base


def lines_of(uids) -> dict[str, list]:
    """[(day, line)] per person, from one pass over the days."""
    out: dict[str, list] = {u: [] for u in uids}
    for d in sorted(all_days()):
        for r in day_data(d)[0]:
            own = out.get(r.get("user"))
            if own is not None and not r.get("bg") and r.get("text"):
                own.append((d, r))
    return out


def person_lines(uid: str, own: list | None = None) -> list[dict]:
    out = []
    for d, rs in itertools.groupby(lines_of([uid])[uid] if own is None else own, key=lambda x: x[0]):
        calls = day_data(d)[1]
        for _, r in rs:
            call = next((c for c in calls if c["start"] <= r["t"] <= c["end"] and (not r.get("ch") or not c.get("ch") or c["ch"] == r["ch"])), None)   # (two channels can overlap)
            out.append({"day": d, "t": r["t"], "end": r.get("end", r["t"]), "text": r["text"], "speaker": r.get("speaker"),
                        "chName": r.get("chName") or (call or {}).get("chName"), "guildName": r.get("guildName") or (call or {}).get("guildName"),
                        "call": call and call["id"]})
    return out


_people_cache: tuple | None = None


def people_summary(hub) -> list[dict]:
    """Everyone with at least one line: id, username, every name used, counts, first and last time."""
    global _people_cache
    days = all_days()
    stamp = (tuple((d, day_data(d)[0].__len__()) for d in days), len(hub.people_dir), getattr(hub, "people_rev", 0))
    if _people_cache and _people_cache[0] == stamp:
        return _people_cache[1]
    agg: dict = {}
    for d in days:
        for r in day_data(d)[0]:
            uid = r.get("user")
            if not uid or r.get("bg") or not r.get("text") or not re.fullmatch(r"\d{15,22}", uid):
                continue
            a = agg.setdefault(uid, {"id": uid, "lines": 0, "words": 0, "first": r["t"], "last": r["t"], "spoke": {}})
            a["lines"] += 1; a["words"] += len(r["text"].split())
            a["first"] = min(a["first"], r["t"]); a["last"] = max(a["last"], r["t"])
            if r.get("speaker") and not re.fullmatch(r"user-\d{4}", r["speaker"]):
                a["spoke"][r["speaker"]] = max(a["spoke"].get(r["speaker"], 0), r["t"])
    out = []
    for uid, a in agg.items():
        p = hub.people_dir.get(uid) or {}
        shown = sorted(a.pop("spoke").items(), key=lambda kv: -kv[1])
        out.append({**a, "username": p.get("username"), "usernames": p.get("usernames", []),
                    "names": list(dict.fromkeys([n for n, _ in shown] + p.get("names", []) + p.get("nicks", []))),
                    "display": (p.get("names") or [None])[-1], "nick": (p.get("nicks") or [None])[-1],
                    "name": shown[0][0] if shown else (p.get("names") or [uid])[-1]})
    out.sort(key=lambda x: -x["last"])
    _people_cache = (stamp, out)
    return out


def person_markdown(hub, uid: str, own: list | None = None) -> str:
    p = hub.people_dir.get(uid) or {}
    lines = person_lines(uid, own)
    names = list(dict.fromkeys([r["speaker"] for r in reversed(lines) if r.get("speaker")] + p.get("names", []) + p.get("nicks", [])))
    title = p.get("username") and "@" + p["username"] or (names[0] if names else uid)
    head = [f"# {title}", "", f"Discord id: {uid}"]
    if p.get("usernames"):
        head.append("Usernames: " + ", ".join("@" + u for u in p["usernames"]))
    if names:
        head.append("Names shown: " + ", ".join(names))
    head.append(f"Lines: {len(lines)}")
    body, last_key = [], None
    for r in lines:
        key = (r["day"], r.get("call"))
        if key != last_key:
            where = " · ".join(x for x in (r.get("chName"), r.get("guildName")) if x)
            body += ["", f"## {r['day']}" + (f" · {where}" if where else "")]
            last_key = key
        when = dt.datetime.fromtimestamp(r["t"] / 1000).strftime("%H:%M:%S")
        body.append(f"- {when} **{r.get('speaker') or title}:** {r['text']}")
    return "\n".join(head + body) + "\n"


def voice_only_ids(hub) -> set:
    """People known only from a voice channel's member list (flagged "seen": "voice") who have
    no lines: no people/<name>.md for them, and kept out of personality reads. Someone flagged
    who has spoken since counts as an ordinary person, even if the flag wasn't cleared."""
    flagged = {uid for uid, p in list((hub.people_dir if hub else {}).items()) if p.get("seen") == "voice"}   # list(): the event loop adds people meanwhile
    return flagged - {p["id"] for p in people_summary(hub)} if flagged else set()


def write_people_files(hub, uids) -> int:
    folder = TRANSCRIPTS.parent / "people"
    n = 0
    skip = voice_only_ids(hub)
    names: dict[str, set] = {}                    # file name (ignoring case, as Mac and Windows do) -> whose
    for u in list(hub.people_dir):
        if u not in skip and (n2 := hub.username_of(u)):
            names.setdefault(safe_file_name(n2).lower(), set()).add(u)
    twins = {u for own in names.values() if len(own) > 1 for u in own}
    def file_of(uid, un):                         # (someone else's name can be "alex-1111" itself: then the whole id)
        name = safe_file_name(un)
        if uid not in twins:
            return folder / f"{name}.md"
        short = f"{name}-{uid[-4:]}"
        same_end = any(u != uid and u[-4:] == uid[-4:] for u in names.get(name.lower(), ()))
        return folder / f"{name}-{uid if same_end or short.lower() in names else uid[-4:]}.md"
    # someone now shares a name with a person written before: both files get their id's last digits
    late = {u for u in twins if not file_of(u, hub.username_of(u)).exists()} if twins & set(uids) else set()
    todo = {**dict.fromkeys(uids), **dict.fromkeys(late)}
    said = lines_of([u for u in todo if u not in skip and hub.username_of(u)])
    for uid in todo:
        un = hub.username_of(uid)
        p_rec = hub.people_dir.get(uid) or {}
        if not un or uid in skip or not said.get(uid):
            # All lines deleted (or voice-only again): remove any stale people/<name>.md left behind.
            try:
                for old_u in {*(p_rec.get("usernames") or []), *([un] if un else [])}:
                    if old_u:
                        cand = safe_file_name(old_u)
                        if cand.lower() not in names or names.get(cand.lower()) == {uid}:
                            (folder / f"{cand}.md").unlink(missing_ok=True)
                        short_cand = f"{cand}-{uid[-4:]}"
                        if short_cand.lower() not in names:
                            (folder / f"{short_cand}.md").unlink(missing_ok=True)
                        full_cand = f"{cand}-{uid}"
                        if full_cand.lower() not in names:
                            (folder / f"{full_cand}.md").unlink(missing_ok=True)
            except OSError as e:
                print("people file:", e, flush=True)
                hub.people_dirty.add(uid)
            continue
        try:
            folder.mkdir(exist_ok=True)
            name = safe_file_name(un)             # (alex and _alex would otherwise share alex.md)
            f = file_of(uid, un)
            text = person_markdown(hub, uid, said.pop(uid, None))
            try:
                same = f.read_text(encoding="utf-8") == text
            except (OSError, ValueError):
                same = False
            if not same:
                tmp = f.with_suffix(".md.tmp"); tmp.write_text(text, encoding="utf-8"); tmp.replace(f)
            old = name if uid in twins else f"{name}-{uid[-4:]}"     # from before the name was shared, or while it was
            if uid in twins or old.lower() not in names:
                (folder / f"{old}.md").unlink(missing_ok=True)
            if uid not in twins and f"{name}-{uid}".lower() not in names:
                (folder / f"{name}-{uid}.md").unlink(missing_ok=True)
            for prev_u in p_rec.get("usernames") or []:
                if prev_u and prev_u != un:
                    prev_name = safe_file_name(prev_u)
                    if prev_name.lower() != name.lower() and prev_name.lower() not in names:
                        (folder / f"{prev_name}.md").unlink(missing_ok=True)
                    if prev_name.lower() != name.lower():
                        prev_short = f"{prev_name}-{uid[-4:]}"
                        if prev_short.lower() not in names:
                            (folder / f"{prev_short}.md").unlink(missing_ok=True)
                        prev_full = f"{prev_name}-{uid}"
                        if prev_full.lower() not in names:
                            (folder / f"{prev_full}.md").unlink(missing_ok=True)
            n += 1
        except OSError as e:
            print("people file:", e, flush=True)
            hub.people_dirty.add(uid)              # (tried again in the next round)
    return n


# ---------------------------------------------------------------- voice presence
# Who is in which voice channel, across the servers Earshot records, even when
# none of your accounts is in the call. The main account's Discord page already
# knows every voice channel's members (Discord keeps them in memory); the hook
# sends that list ("lobby") with its status report, and nothing is asked of
# Discord. Stored as stints (one person in one channel, from join to leave), not
# snapshots. Kept out of personality reads.
PRESENCE_KEEP_DAYS = 180
PRESENCE_STALE_MS = 45_000       # the source's report is older than this: stop counting, close stints as "cut"
PRESENCE_RESUME_MS = 120_000     # back within this after a cut, in the same channel: the same stint goes on
PRESENCE_PAIRS_EVERY_S = 180     # "in voice with" totals are worked out again at most this often
PRESENCE_MAX_BACK_MS = 7 * 86_400_000   # Discord's join time is trusted up to this far back
_presence_n = 0


def _presence_id(uid: str, start: int) -> str:
    global _presence_n
    _presence_n += 1
    return f"{start:x}{uid[-4:]}{_presence_n:x}{os.getpid() % 4096:x}"


def presence_ok(r) -> bool:
    return (isinstance(r, dict) and all(isinstance(r.get(k), str) and r.get(k) for k in ("id", "u", "g", "c"))
            and isinstance(r.get("s"), int) and isinstance(r.get("e"), int))


class Presence:
    """Voice stints from the main account's lobby snapshots.
    A stint: {id, u, g, gn, c, cn, s, e, cut, own, rec, from}; times in ms.
    s = start (Discord's join time when it is believable, else when first seen),
    e = end (last seen while open), cut = we lost sight of them (stale report,
    disconnect, restart, out of scope), not a real leave."""

    def __init__(self):
        self.file = TRANSCRIPTS.parent / "presence.jsonl"
        self.open_file = TRANSCRIPTS.parent / "presence-open.json"
        self.lock = threading.RLock()
        self.open: dict[str, dict] = {}          # user id -> their open stint (one channel at a time)
        self.closed: list[dict] = []
        self.by_user: dict[str, list] = {}       # user id -> closed stints, oldest first
        self.guild_at: dict[str, int] = {}       # server id -> last snapshot that covered it (continuity)
        self.src_token = None                    # which connection the snapshots come from
        self.source: dict | None = None
        self.updated = 0                         # ms of the last snapshot used
        self.last_lobby_at = None
        self.view: dict | None = None            # the last snapshot, cut to the tracked servers
        self.told: dict = {}                     # the accounts that came with it: id -> {u, g, n}
        self.mode = "recorded"
        self.name_ids: set = set()
        self.pairs: dict[str, dict[str, int]] = {}
        self.totals: dict[str, list] = {}        # user id -> [seconds, stints]
        self.pairs_at = 0.0
        self.own_seen: set = set()               # every id that was one of your accounts (kept out of "in voice with")
        self.lines = 0                           # lines in presence.jsonl (more than stints: compact it)
        self._open_dirty = False
        self.unsaved: dict[str, dict] = {}       # closed stints that aren't in presence.jsonl yet (it was locked, or the disk full)
        self.peers: dict[str, list] = {}         # the other machine's own stints (sync), kept apart from ours
        self._load()
        self._load_peers()

    def _peer_file(self, peer: str) -> Path:
        return TRANSCRIPTS.parent / "sync" / f"presence-{re.sub(r'[^a-z0-9]', '', peer.lower())[:24] or 'peer'}.jsonl"

    def _load_peers(self):
        d = TRANSCRIPTS.parent / "sync"
        for f in d.glob("presence-*.jsonl") if d.exists() else []:
            recs = []
            for line in read_lines(f):
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                if presence_ok(r):
                    recs.append(r)
            self.peers[f.stem[len("presence-"):]] = recs

    def set_peer(self, peer: str, recs: list[dict]):
        """The other machine's voice history: stored apart, so pruning or resuming here never touches it."""
        cutoff = int(time.time() * 1000) - PRESENCE_KEEP_DAYS * 86400000
        recs = [r for r in recs if r["e"] >= cutoff]
        f = self._peer_file(peer)
        f.parent.mkdir(parents=True, exist_ok=True)
        key = f.stem[len("presence-"):]
        with self.lock:
            if self.peers.get(key) == recs:
                return False
        tmp = f.with_suffix(".jsonl.tmp")
        tmp.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in recs), encoding="utf-8")
        tmp.replace(f)
        with self.lock:
            self.peers[key] = recs
            self.own_seen |= {r["u"] for r in recs if r.get("own")}
        return True

    def _peer_stints(self) -> list[dict]:
        return [r for lst in self.peers.values() for r in lst]

    # ---- storage
    def _load(self):
        recs: dict[str, dict] = {}
        raw_lines: list[str] = []
        loaded = not self.file.exists()
        if self.file.exists():
            for i in range(6):
                try:
                    raw_lines = read_lines(self.file)
                    loaded = True
                    break
                except OSError as e:
                    if i < 5:
                        time.sleep(0.1)
                        continue
                    print("presence file (startup):", e, flush=True)
            for line in raw_lines:
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                if presence_ok(r):
                    recs[r["id"]] = r                       # a stint that went on after a cut: the later line wins
        self._loaded = loaded
        n_lines = len(raw_lines)
        try:
            saved = json.loads(self.open_file.read_text(encoding="utf-8"))
            left = saved.get("open") or []
            self.own_seen = {x for x in saved.get("own") or [] if isinstance(x, str)}
            unsaved = saved.get("unsaved") or []
        except Exception:
            left, unsaved = [], []
        for r in unsaved:
            if presence_ok(r) and (r["id"] not in recs or recs[r["id"]]["e"] < r["e"]):
                recs[r["id"]] = self.unsaved[r["id"]] = r
        self._set_closed(list(recs.values()))
        self.lines = n_lines
        if loaded and self.file.exists():
            self.prune(force=n_lines != len(self.closed))     # old stints dropped; duplicate lines compacted
        # Stints still open when the server last stopped: closed where they were last seen.
        for r in left:
            if presence_ok(r):
                old = recs.get(r["id"])
                if old is not None:
                    if old["e"] >= r["e"]:
                        continue                           # closed after this copy was saved (killed before the next save): keep that
                    self._unclose(old)                     # resumed after a cut: this newer copy replaces it
                self._close(r, r["e"], cut=True)
        self.own_seen |= {r["u"] for r in self.closed if r.get("own")}
        self._save_closed()
        if left or unsaved:
            self._write_open()

    def _set_closed(self, recs: list[dict]):
        recs.sort(key=lambda r: (r["e"], r["s"]))
        self.closed, self.by_user = recs, {}
        for r in recs:
            self.by_user.setdefault(r["u"], []).append(r)

    def _append(self, rec: dict):
        self.unsaved[rec["id"]] = rec
        self._save_closed()

    def _save_closed(self):
        """Add the closed stints that aren't in the file yet. What can't be written now stays in
        presence-open.json and is tried again with the next one, and every few minutes."""
        if not self.unsaved:
            return
        try:
            lead = ""
            if self.file.exists() and self.file.stat().st_size > 0:
                with self.file.open("rb") as f:
                    f.seek(-1, os.SEEK_END)
                    if f.read(1) != b"\n":
                        lead = "\n"
            with self.file.open("a", encoding="utf-8") as f:
                f.write(lead + "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in self.unsaved.values()))
            self.lines += len(self.unsaved)
            self.unsaved.clear()
            self._open_dirty = True
        except OSError as e:
            print("presence file:", e, flush=True)

    def _write_open(self):
        try:
            tmp = self.open_file.with_suffix(".json.tmp")
            with tmp.open("w", encoding="utf-8") as f:
                f.write(json.dumps({"at": self.updated, "open": list(self.open.values()), "unsaved": list(self.unsaved.values()), "own": sorted(self.own_seen)},
                                   ensure_ascii=False))
                f.flush(); os.fsync(f.fileno())
            os.replace(tmp, self.open_file)
            self._open_dirty = False
        except OSError as e:
            print("presence file:", e, flush=True)

    def _ensure_loaded(self) -> bool:
        """If presence.jsonl was locked at startup, retry loading and merge disk stints before pruning or syncing."""
        if getattr(self, "_loaded", True):
            return True
        if not self.file.exists():
            self._loaded = True
            return True
        try:
            raw_lines = read_lines(self.file)
        except OSError:
            return False
        disk: dict[str, dict] = {}
        for line in raw_lines:
            try:
                r = json.loads(line)
            except ValueError:
                continue
            if presence_ok(r):
                disk[r["id"]] = r
        with self.lock:
            if getattr(self, "_loaded", True):
                return True
            for r in self.open.values():
                disk.pop(r["id"], None)                 # went on since: it is written again when it ends
            for r in self.closed:
                old = disk.get(r["id"])
                if old is None or r["e"] >= old["e"]:
                    disk[r["id"]] = r
            self._set_closed(list(disk.values()))
            self.own_seen |= {r["u"] for r in self.closed if r.get("own")}
            self.lines = max(self.lines, len(raw_lines))
            self._loaded = True
        return True

    def prune(self, now_ms: int | None = None, force: bool = False) -> int:
        """Drop stints that ended more than PRESENCE_KEEP_DAYS ago; rewrite the file (one line per stint).
        Also rewritten when resumed stints left many extra lines."""
        if not self._ensure_loaded():
            return 0
        now_ms = now_ms or int(time.time() * 1000)
        cutoff = now_ms - PRESENCE_KEEP_DAYS * 86_400_000
        with self.lock:
            keep = [r for r in self.closed if r["e"] >= cutoff]
            gone = len(self.closed) - len(keep)
            if gone or force or self.lines > 2 * len(keep) + 1000:
                self._set_closed(keep)
                try:
                    tmp = self.file.with_suffix(".jsonl.tmp")
                    with tmp.open("w", encoding="utf-8") as f:
                        f.write("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in keep))
                        f.flush(); os.fsync(f.fileno())
                    os.replace(tmp, self.file)
                    self.lines = len(keep)
                    self.unsaved.clear()
                    self._open_dirty = True
                except OSError as e:
                    print("presence file:", e, flush=True)
            return gone

    # ---- stints
    def _close(self, rec: dict, end: int, cut: bool):
        rec["e"] = max(rec["s"], int(end))
        rec["cut"] = bool(cut)
        self.closed.append(rec)
        self.by_user.setdefault(rec["u"], []).append(rec)
        self._append(rec)
        self._open_dirty = True

    def _unclose(self, rec: dict):
        """Take a closed stint back out (by identity, searching from the newest: it is near the end)."""
        self.unsaved.pop(rec["id"], None)
        for lst in (self.closed, self.by_user.get(rec["u"], [])):
            for i in range(len(lst) - 1, -1, -1):
                if lst[i] is rec:
                    del lst[i]
                    break

    def _last_closed(self, uid: str) -> dict | None:
        lst = self.by_user.get(uid)
        return lst[-1] if lst else None

    def cut_all(self, why: str = ""):
        """We can't see voice any more: close every open stint where it was last seen, marked cut."""
        with self.lock:
            for uid in list(self.open):
                rec = self.open.pop(uid)
                self._close(rec, rec["e"], cut=True)
            self.guild_at.clear()
            if self._open_dirty:
                self._write_open()

    def _start(self, since, g: str, at: int, last: dict | None) -> tuple[int, str]:
        prev = self.guild_at.get(g)
        cont = prev is not None and at - prev <= PRESENCE_STALE_MS
        lo = prev - 5000 if cont else at - PRESENCE_MAX_BACK_MS
        if isinstance(since, (int, float)) and lo <= since <= at + 5000:
            s, how = min(int(since), at), "discord"
        elif cont:
            s, how = (prev + at) // 2, "seen"        # joined between the last snapshot and this one
        else:
            s, how = at, "seen"
        if last and s < last["e"]:
            s = last["e"]                            # never overlap their previous stint
        return min(s, at), how

    def observe(self, lobby: dict, at: int, source: dict, token, scope: dict, own: set, recording: set):
        """One snapshot from the source account. scope: {"mode": "recorded"|"all"|"off", "ids": set, "names": set}.
        recording: channel ids one of your accounts is recording right now."""
        with self.lock:
            self.mode = scope.get("mode", "recorded")
            self.own_seen |= {x for x in own if isinstance(x, str)}
            if self.updated - int(at) > 60_000:        # the computer's clock was set back: go on from there
                self.cut_all("clock")
                self.updated = 0
            at = max(int(at), self.updated)            # another window's snapshot can be a few seconds older: time never runs back
            if token != self.src_token:
                if self.src_token is not None:
                    self.cut_all("source changed")
                self.src_token = token
            elif self.open and self.updated and at - self.updated > PRESENCE_STALE_MS:
                self.cut_all("gap")                     # a gap the stale check didn't catch yet: never stretch stints across it
            self.source, self.last_lobby_at = source, lobby.get("at")
            if self.mode == "off":
                self.cut_all("off")
                self.view, self.updated = None, at
                return
            names = scope.get("names", ())
            for g in lobby.get("guilds") or []:
                if isinstance(g, dict) and g.get("id") and g.get("name") in names:
                    self.name_ids.add(g["id"])                 # matched by name once (old calls had no server id): keep the id
            want = lambda gid, name: (self.mode == "all" or gid in scope.get("ids", ()) or gid in self.name_ids
                                      or bool(name and name in names))
            guilds = [g for g in (lobby.get("guilds") or []) if isinstance(g, dict) and g.get("id") and want(g["id"], g.get("name"))]
            member_of = set(lobby.get("guildIds") or []) | {g.get("id") for g in (lobby.get("guilds") or []) if isinstance(g, dict)}
            capped = bool(lobby.get("capped"))
            part = {g["id"] for g in guilds if g.get("capped")}    # servers whose list was cut short: missing isn't leaving
            listed ={g["id"] for g in (lobby.get("guilds") or []) if isinstance(g, dict) and g.get("id")}
            covered = {gid for gid in member_of if want(gid, None)} | {g["id"] for g in guilds}   # servers this snapshot speaks for
            seen: dict[str, tuple] = {}
            for g in guilds:
                for c in g.get("channels") or []:
                    for p in c.get("people") or []:
                        uid = p.get("id") if isinstance(p, dict) else None
                        if isinstance(uid, str) and re.fullmatch(r"\d{15,22}", uid):
                            seen[uid] = (g, c, p)
            # who left, moved, or went out of sight
            for uid, rec in list(self.open.items()):
                hit = seen.get(uid)
                if hit and hit[1].get("id") == rec["c"]:
                    continue
                if hit:
                    continue                                       # moved: closed below, where the new stint starts
                g = rec["g"]
                if g in covered and g in member_of and not (capped and g not in listed) and g not in part:
                    prev = self.guild_at.get(g)
                    end = (rec["e"] + at) // 2 if prev is not None and at - prev <= PRESENCE_STALE_MS else rec["e"]
                    self._close(self.open.pop(uid), end, cut=False)     # left voice
                else:
                    self._close(self.open.pop(uid), rec["e"], cut=True)  # that server is out of sight or out of scope
            for uid, (g, c, p) in seen.items():
                rec = self.open.get(uid)
                if rec and rec["c"] == c["id"]:
                    rec.update(e=at, gn=g.get("name") or rec.get("gn"), cn=c.get("name") or rec.get("cn"))
                    rec["own"] = rec.get("own") or uid in own
                    rec["rec"] = rec.get("rec") or c["id"] in recording
                    continue
                since = p.get("since")
                if isinstance(since, (int, float)) and since < 1e11:
                    since = int(since * 1000)                  # seconds (older hook) -> ms
                if rec:                                        # moved channels
                    s, how = self._start(since, g["id"], at, None)
                    self._close(self.open.pop(uid), min(max(s, rec["e"]), at), cut=False)
                last = self._last_closed(uid)
                same_join = isinstance(since, (int, float)) and last is not None and abs(since - last["s"]) <= 2000
                if (last and last["c"] == c["id"] and last["e"] <= at
                        and ((last.get("cut") and (at - last["e"] <= PRESENCE_RESUME_MS or same_join))
                             # one empty snapshot (Discord reconnecting): same join time, so they never left
                             or (same_join and last.get("from") == "discord" and at - last["e"] <= 600_000))):
                    self._unclose(last)                        # the same stint, seen again after a gap on our side
                    last.update(e=at, cut=False, gn=g.get("name") or last.get("gn"), cn=c.get("name") or last.get("cn"))
                    last["rec"] = last.get("rec") or c["id"] in recording
                    self.open[uid] = last
                    continue
                s, how = self._start(since, g["id"], at, last)
                self.open[uid] = {"id": _presence_id(uid, s), "u": uid, "g": g["id"], "gn": g.get("name"), "c": c["id"],
                                  "cn": c.get("name"), "s": s, "e": at, "cut": False, "own": uid in own,
                                  "rec": c["id"] in recording, "from": how}
                self._open_dirty = True
            self.guild_at = {gid: at for gid in covered}
            self.updated = at
            self.view = {"at": at, "guilds": guilds}

    def check(self, now_ms: int):
        """The source stopped reporting: close everything where it was last seen."""
        with self.lock:
            if self.open and self.updated and not -60_000 <= now_ms - self.updated <= PRESENCE_STALE_MS:
                self.cut_all("stale")

    def gone(self, token):
        """A Discord window disconnected: if it was the source, stop counting now."""
        with self.lock:
            if token is not None and token == self.src_token:
                self.cut_all("disconnected")
                self.src_token = None

    # ---- derived
    def recompute(self, now_ms: int):
        """Seconds each pair spent in the same channel, and each person's total (your accounts left out of pairs).
        Runs in the background thread; requests only read the result."""
        self._ensure_loaded()
        with self.lock:
            self._save_closed()
        with self.lock:                          # plain tuples: stints can change (a resume) while this runs
            own = set(self.own_seen)
            both = sync.presence_union(self.closed, self._peer_stints()) if self.peers else self.closed
            stints = [(r["u"], r["c"], r["s"], r["e"], bool(r.get("own"))) for r in both]
            stints += [(r["u"], r["c"], r["s"], max(r["e"], min(now_ms, r["e"] + PRESENCE_STALE_MS)), bool(r.get("own")))
                       for r in self.open.values()]
        totals: dict[str, list] = {}
        by_ch: dict[str, list] = {}
        for u, c, s, e, is_own in stints:
            t = totals.setdefault(u, [0, 0]); t[0] += max(0, e - s) // 1000; t[1] += 1
            if not is_own and u not in own and e > s:
                by_ch.setdefault(c, []).append((s, e, u))
        for lst in by_ch.values():               # someone's own stints can overlap (the clock was set back): each minute counts once
            lst.sort(key=lambda x: (x[2], x[0]))
            one: list[tuple] = []
            for s, e, u in lst:
                if one and one[-1][2] == u and s <= one[-1][1]:
                    one[-1] = (one[-1][0], max(e, one[-1][1]), u)
                else:
                    one.append((s, e, u))
            lst[:] = one
        pairs: dict[str, dict[str, int]] = {}
        for lst in by_ch.values():
            lst.sort()
            active: list[tuple] = []
            for s, e, u in lst:
                active = [a for a in active if a[1] > s]
                for _, ae, au in active:
                    if au == u:
                        continue
                    ms = min(ae, e) - s                  # active ones started no later than this one
                    if ms > 0:
                        for x, y in ((au, u), (u, au)):
                            d = pairs.setdefault(x, {}); d[y] = d.get(y, 0) + ms
                active.append((s, e, u))
        self.pairs = {u: {o: ms // 1000 for o, ms in d.items()} for u, d in pairs.items()}
        self.totals, self.pairs_at = totals, time.time()

    def fresh_pairs(self, now_ms: int):
        """Kept for callers: the totals are worked out in the background (loop), never on a request."""
        return self.pairs

    def stints_of(self, uid: str) -> list[dict]:
        with self.lock:
            mine = self.by_user.get(uid, [])
            peer = [r for r in self._peer_stints() if r["u"] == uid] if self.peers else []
            out = [dict(r) for r in (sync.presence_union(mine, peer) if peer else mine)]
            if uid in self.open:
                out.append({**self.open[uid], "open": True})
        return out

    def loop(self):
        """Background: stale check every 5 s, open stints saved every minute, totals every few minutes, pruning daily."""
        n = 0
        while True:
            time.sleep(5)
            n += 1
            try:
                now_ms = int(time.time() * 1000)
                self.check(now_ms)
                if n % 12 == 0 and (self._open_dirty or self.open):
                    with self.lock:
                        self._write_open()
                if n % 36 == 1:                          # first 5 s after start, then every 3 minutes
                    self.recompute(now_ms)
                if n % 17280 == 0:
                    self.prune(now_ms)
            except Exception as e:
                print("presence:", e, flush=True)

    def shutdown(self):
        self.cut_all("shutdown")
        with self.lock:
            self._write_open()


_rec_guilds: tuple = (0.0, set(), set())


def recorded_guilds() -> tuple[set, set]:
    """Server ids and names that appear in recorded calls (cached for a minute)."""
    global _rec_guilds
    if time.time() - _rec_guilds[0] < 60:
        return _rec_guilds[1], _rec_guilds[2]
    ids, names = set(), set()
    for d in all_days():
        for c in day_data(d)[1]:
            if c.get("guild"):
                ids.add(c["guild"])
            elif c.get("guildName"):
                names.add(c["guildName"])      # old lines without a server id
    _rec_guilds = (time.time(), ids, names)
    return ids, names


_rec_reading = threading.Lock()


def guilds_ready() -> bool:
    """Whether recorded_guilds() can answer without reading days: when it can't, they are read in the
    background and this status is passed over (the next one, a moment later, carries the same list)."""
    if current_settings().get("voiceWatch", "recorded") != "recorded" or time.time() - _rec_guilds[0] < 55:
        return True
    if _rec_reading.acquire(blocking=False):
        def read():
            global _rec_guilds
            try:
                _rec_guilds = (0.0, *_rec_guilds[1:])
                recorded_guilds()
            except Exception as e:
                print("presence:", e, flush=True)
            finally:
                _rec_reading.release()
        threading.Thread(target=read, daemon=True).start()
    return False


def presence_scope(hub, lobby: dict, mode: str, now: float) -> dict:
    """Which servers to track: those in recorded calls, those with auto-join channels,
    and those one of your accounts is in a call in now ("recorded"); every one ("all"); none ("off")."""
    if mode != "recorded":
        return {"mode": mode if mode in ("all", "off") else "recorded", "ids": set(), "names": set()}
    ids, names = recorded_guilds()
    ids = set(ids) | {g for g in (lobby.get("watchGuilds") or []) if isinstance(g, str)}
    for st, at in hub.ext_reports.values():
        if now - at < 15 and (st.get("channel") or {}).get("guild"):
            ids.add(st["channel"]["guild"])
    return {"mode": "recorded", "ids": ids, "names": set(names)}


def _lobby_fresh(st: dict, now: float) -> bool:
    lob = st.get("lobby")
    at = lob.get("at") if isinstance(lob, dict) else None
    return isinstance(lob, dict) and (not isinstance(at, (int, float)) or now * 1000 - at <= PRESENCE_STALE_MS)


def presence_source(hub, now: float):
    """The connection whose lobby is used: the main account; else the one already in use while it
    keeps reporting (no flipping between two listeners); else the newest report with a lobby."""
    pr = getattr(hub, "presence", None)
    cur = pr.src_token if pr is not None else None
    best, key = None, None
    for ws, (st, at) in hub.ext_reports.items():
        if now - at > PRESENCE_STALE_MS / 1000 or not _lobby_fresh(st, now):
            continue
        role = st.get("role") or (hub.conns.get(ws) or {}).get("role")
        k = (role == "main", cur is not None and id(ws) == cur, at)
        if key is None or k > key:
            best, key = ws, k
    return best


def recording_channels(hub, now: float) -> set:
    return {(a.get("channel") or {}).get("id") for a in hub.accounts_state(now) if a.get("inCall") and a.get("capturing")} - {None}


def presence_feed(hub, ws, now: float):
    """Called on each status report: use the lobby if it comes from the source and is new."""
    pr = getattr(hub, "presence", None)
    if pr is None or presence_source(hub, now) is not ws:
        return
    st, _ = hub.ext_reports[ws]
    lobby = st.get("lobby")
    if not isinstance(lobby, dict) or (lobby.get("at") == pr.last_lobby_at and id(ws) == pr.src_token):
        return
    conn = hub.conns.get(ws) or {}
    role = st.get("role") or conn.get("role")
    source = {"account": conn.get("account"), "role": role, "label": conn.get("label") or (st.get("me") or {}).get("name"),
              "userId": conn.get("userId") or (st.get("me") or {}).get("id"), "fallback": role != "main"}
    at = lobby.get("at")
    if isinstance(at, (int, float)) and now * 1000 - at > PRESENCE_STALE_MS:
        return                                       # an old list (the page stopped making new ones): never stamp it as now
    at_ms = int(at) if isinstance(at, (int, float)) and at - now * 1000 < 60_000 else int(now * 1000)
    mode = current_settings().get("voiceWatch", "recorded")
    pr.observe(lobby, at_ms, source, id(ws), presence_scope(hub, lobby, mode, now), hub.own_ids(), recording_channels(hub, now))
    accs = lobby.get("accounts") or {}
    if isinstance(accs, dict) and pr.view:          # names only for people in the servers being tracked
        keep = {p.get("id") for g in pr.view["guilds"] for c in g.get("channels") or [] for p in c.get("people") or []}
        was, pr.told = pr.told, accs
        hub.learn_accounts({u: a for u, a in accs.items() if u in keep}, voice=True, was=was)


def best_name(hub, uid: str, style: str | None = None) -> str | None:
    """How to show someone, by the nameStyle setting. Nickname: the name their call lines use, else what Discord last had for them."""
    p = hub.people_dir.get(uid) or {}
    heard, nick, disp, user = hub.names.get(uid), (p.get("nicks") or [None])[-1], (p.get("names") or [None])[-1], p.get("username")
    order = {"display": (disp, heard, nick, user), "username": (user, heard, disp, nick)}.get(style or "nick", (heard, nick, disp, user))
    return next((x for x in order if x), None)


def voice_view(hub, now: float) -> dict:
    """/api/voice: who is in which voice channel right now, in the servers being tracked."""
    pr = getattr(hub, "presence", None)
    mode = current_settings().get("voiceWatch", "recorded")
    if pr is None:
        return {"watch": mode, "source": None, "updatedAt": None, "stale": True, "guilds": []}
    now_ms, style = int(now * 1000), current_settings().get("nameStyle")
    ours: dict[str, list] = {}
    for a in hub.accounts_state(now):
        cid = (a.get("channel") or {}).get("id")
        if cid and a.get("inCall"):
            ours.setdefault(cid, []).append({"account": a.get("account"), "label": a.get("label"), "role": a.get("role"),
                                             "recording": bool(a.get("capturing"))})
    own = hub.own_ids()
    with pr.lock:
        view, src, upd = pr.view, pr.source, pr.updated
        opened = {u: r for u, r in pr.open.items()}
    def name(uid):                                   # (nickname: the one they have in the server they are in voice in)
        a = pr.told.get(uid) if (style or "nick") == "nick" else None
        return (a.get("n") or a.get("g") if isinstance(a, dict) else None) or best_name(hub, uid, style)
    stale = not upd or now_ms - upd > PRESENCE_STALE_MS or presence_source(hub, now) is None
    guilds = []
    for g in (view or {}).get("guilds", []) if mode != "off" else []:
        chans = []
        for c in g.get("channels") or []:
            people = []
            for p in c.get("people") or []:
                uid = p.get("id")
                rec = opened.get(uid)
                people.append({"id": uid, "name": name(uid), "username": hub.username_of(uid),
                               "since": rec["s"] if rec and rec["c"] == c.get("id") else p.get("since"),
                               "mute": bool(p.get("mute")), "deaf": bool(p.get("deaf")), "stream": bool(p.get("stream")),
                               "video": bool(p.get("video")), "own": uid in own})
            us = ours.get(c.get("id"), [])
            chans.append({"id": c.get("id"), "name": c.get("name"), "limit": c.get("limit") or 0, "people": people,
                          "count": len(people), "ours": us, "recording": any(x["recording"] for x in us)})
        chans.sort(key=lambda c: -c["count"])
        guilds.append({"id": g.get("id"), "name": g.get("name"), "channels": chans, "people": sum(c["count"] for c in chans)})
    return {"watch": mode, "source": src, "updatedAt": upd or None, "stale": stale, "guilds": guilds}


def voice_person_safe(hub, uid: str, now: float) -> dict:
    try:
        return voice_person(hub, uid, now)
    except Exception as e:
        print("presence:", e, flush=True)
        return {"id": uid, "totalSec": 0, "sessions": 0, "lastSeen": None, "with": [], "recent": []}


def voice_person(hub, uid: str, now: float) -> dict:
    """Voice time for one person: totals, last seen, who they are in voice with most, recent stints."""
    pr = getattr(hub, "presence", None)
    empty = {"id": uid, "totalSec": 0, "sessions": 0, "lastSeen": None, "with": [], "recent": []}
    if pr is None:
        return empty
    now_ms = int(now * 1000)
    pr.fresh_pairs(now_ms)
    stints = pr.stints_of(uid)
    if not stints:
        return empty
    style = current_settings().get("nameStyle")
    spoke = {p["id"] for p in people_summary(hub)}
    end_of = lambda r: max(r["e"], min(now_ms, r["e"] + PRESENCE_STALE_MS)) if r.get("open") else r["e"]
    total = sum(max(0, end_of(r) - r["s"]) for r in stints) // 1000
    last = max(stints, key=end_of)
    calls: dict[str, list] = {}

    def recorded(r) -> bool:
        if r.get("rec"):
            return True
        d0, d1 = (dt.date.fromtimestamp(x / 1000) for x in (r["s"], end_of(r)))
        days = [(d0 + dt.timedelta(days=i)).isoformat() for i in range(min((d1 - d0).days, 6) + 1)]
        for d in days:
            if d not in calls:
                calls[d] = day_data(d)[1] if (TRANSCRIPTS / f"{d}.jsonl").exists() or (TRANSCRIPTS / f"{d}.md").exists() else []
            if any(c.get("ch") == r["c"] and c["start"] < end_of(r) and c["end"] > r["s"] for c in calls[d]):
                return True
        return False

    with_ = sorted((pr.pairs.get(uid) or {}).items(), key=lambda kv: -kv[1])[:12]
    recent = sorted(stints, key=lambda r: -r["s"])[:20]
    return {"id": uid, "name": best_name(hub, uid, style), "totalSec": int(total), "sessions": len(stints),
            "lastSeen": {"ch": last["c"], "chName": last.get("cn"), "guild": last["g"], "guildName": last.get("gn"),
                         "at": end_of(last), "now": bool(last.get("open"))},
            "with": [{"id": o, "name": best_name(hub, o, style), "sec": s, "transcripts": o in spoke} for o, s in with_],
            "recent": [{"ch": r["c"], "chName": r.get("cn"), "guild": r["g"], "guildName": r.get("gn"), "start": r["s"],
                        "end": end_of(r), "open": bool(r.get("open")), "cut": bool(r.get("cut")), "recorded": recorded(r)}
                       for r in recent],
            "pairsAt": int(pr.pairs_at * 1000) if pr.pairs_at else None}


def all_days() -> list[str]:
    # (only day files: a copy such as "2026-11-10 2.md", or notes kept there, isn't a day)
    return sorted({f.stem for ext in ("md", "jsonl") for f in TRANSCRIPTS.glob("*." + ext) if DAY_NAME.fullmatch(f.stem)}, reverse=True)


# ---------------------------------------------------------------- updates
# Updates come from GitHub release tags (vX.Y.Z) via git, which is already
# signed in on each machine (the repo is private: no tokens in the app).
def git(*args, timeout=60):
    env = dict(os.environ, GIT_TERMINAL_PROMPT="0", GCM_INTERACTIVE="never")
    try:
        r = subprocess.run(["git", "-C", str(ROOT), *args], capture_output=True, text=True,
                           encoding="utf-8", errors="replace", timeout=timeout, env=env)
        return r.returncode, (r.stdout + r.stderr).strip()
    except (OSError, subprocess.TimeoutExpired) as e:
        return 1, str(e)


def vtuple(v: str) -> tuple:
    return tuple(int(x) for x in re.findall(r"\d+", v or "")[:3]) or (0,)


# What a new version still needs besides its code (Python packages, a new Electron), noted before the
# code goes in: "Restart now" installs it, and if you quit instead, the app asks at its next start.
PARTS_FILE = ROOT / "update-parts.json"


class Updater:
    def __init__(self, hub: "Hub"):
        self.hub = hub
        self.lock = threading.Lock()
        self.check_lock = threading.Lock()   # one git fetch at a time (the 6-hourly check and a click can meet)
        self.state = {"current": self.current(), "latest": None, "available": False, "notes": "",
                      "checked": None, "error": None, "busy": False, "applied": None}

    @staticmethod
    def current() -> str:
        try:
            return (ROOT / "VERSION").read_text(encoding="utf-8").strip()
        except OSError:
            return "0.0.0"

    def check(self) -> dict:
        with self.check_lock:
            return self._check()

    def _check(self) -> dict:
        st = self.state
        st["current"] = self.current()
        if not (ROOT / ".git").exists():
            st.update(error="This copy isn't a git checkout, so it can't update itself. Install with git clone to get updates.")
            return st
        rc, out = git("fetch", "--tags", "--force", "--quiet", "origin", timeout=90)
        if rc != 0:
            st.update(error="Couldn't reach GitHub: " + out[-200:], checked=time.time())
            return st
        rc, out = git("tag", "-l", "v*", "--sort=-v:refname")
        latest = next((t for t in out.splitlines() if re.fullmatch(r"v\d+\.\d+\.\d+", t.strip())), None)
        notes = git("tag", "-l", "--format=%(contents)", latest)[1] if latest else ""
        st.update(latest=latest, notes=notes.strip()[:4000], checked=time.time(), error=None,
                  available=bool(latest) and vtuple(latest) > vtuple(st["current"]))
        return st

    @staticmethod
    def note_parts(needs: dict):
        if not needs:
            return PARTS_FILE.unlink(missing_ok=True)
        tmp = PARTS_FILE.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(needs), encoding="utf-8")
        swap_in(tmp, PARTS_FILE)

    def apply(self) -> dict:
        with self.lock:
            st = self.check()
            if st.get("error"):
                return {"ok": False, "error": st["error"]}
            if not st["available"]:
                return {"ok": False, "error": "Already up to date."}
            st["busy"] = True
            try:
                tag = st["latest"]
                rc, dirty = git("status", "--porcelain", "--untracked-files=no")
                if rc != 0:
                    return {"ok": False, "error": "Couldn't read this copy's state with git: " + dirty[-200:]}
                if dirty:
                    return {"ok": False, "error": "This copy has local code changes; not touching them. (git status shows them.)"}
                rc, branch = git("rev-parse", "--abbrev-ref", "HEAD")
                if branch.strip() != "main":
                    return {"ok": False, "error": f"On branch {branch.strip()!r}, expected main."}
                rc, changed = git("diff", "--name-only", "HEAD", tag)
                if rc != 0:                      # (else the error text would be taken for file names)
                    return {"ok": False, "error": "Couldn't compare this copy with " + tag + ": " + changed[-200:]}
                files = [f for f in changed.splitlines() if f.strip()]
                needs = {"rebuild": any(f.startswith(("app/mac/", "app/desktop/package")) for f in files),
                         "app": any(f.startswith("app/desktop/package") for f in files),   # new Electron / npm packages
                         "deps": any(f in ("server/pyproject.toml", "server/uv.lock") for f in files)}
                try:
                    with changing():
                        old = read_saved(PARTS_FILE)        # (an earlier update's, still to do)
                except OSError as e:
                    return {"ok": False, "error": str(e)}
                if any(needs.values()):
                    try:
                        self.note_parts({k: bool(v or old.get(k)) for k, v in needs.items()})
                    except OSError as e:
                        return {"ok": False, "error": f"Couldn't write to Earshot's folder ({e.strerror or e}). Is the disk full?"}
                rc, out = git("merge", "--ff-only", "--quiet", tag)
                if rc != 0:
                    try:
                        self.note_parts(old)
                    except OSError:
                        pass                                 # (at worst the app offers to install what is there already)
                    return {"ok": False, "error": "Couldn't fast-forward to " + tag + ": " + out[-200:]}
                result = {"ok": True, "from": st["current"], "version": self.current(), "files": len(files),
                          "rebuildMac": needs["rebuild"], "app": needs["app"], "deps": needs["deps"],
                          "server": any(f.startswith("server/") for f in files)}
                st.update(applied=result, available=False, current=self.current())
                return result
            finally:
                st["busy"] = False

    def loop(self):
        time.sleep(20)
        while True:
            try:
                if current_settings()["autoUpdate"]:
                    self.check()
            except Exception as e:
                self.state["error"] = str(e)[:200]
            time.sleep(6 * 3600)


SEND_WAIT_S = 5                       # a dashboard window that takes nothing for this long is let go


class Hub:
    """Live state for the dashboard: who's connected, who's talking, new lines."""

    def __init__(self, model: str):
        self.model, self.model_ready, self.started = model, False, time.time()
        self.loop: asyncio.AbstractEventLoop | None = None
        self.clients: set = set()
        self.extensions = 0
        self.ext_sockets: set = set()
        self.ext_reports: dict = {}       # connection -> (status, time)
        # One entry per Discord window (account): who it is and whether it is the
        # one transcribing its channel (two of your accounts in one channel must
        # not transcribe everything twice).
        self.conns: dict = {}             # ws -> {account, role, userId, label, since, capturing}
        self.uid_owner: dict = {}         # person -> (connection, last chunk time): one source per person
        self.res: dict = {}
        self.parent_pid = 0
        self.audio_s = self.proc_s = 0.0             # transcription throughput
        self.latency: deque = deque(maxlen=50)        # s from end of speech to text
        self.people: dict[str, "Segmenter"] = {}
        self.queue: queue.Queue | None = None
        self.presence: "Presence | None" = None      # voice channel members over time (see Presence)
        self.load_people()
        self.names_file = TRANSCRIPTS.parent / "names.json"
        self.names: dict[str, str] = read_kept(self.names_file, lambda d: [self.names.setdefault(u, n) for u, n in d.items()], self.save_names)

    # ---- people: everyone's Discord account, with every name they have used
    def load_people(self):
        self.people_file = TRANSCRIPTS.parent / "people.json"
        self.people_dirty: set = set()
        self.people_rev = 0                        # goes up with every name learned (the list of people is made again then)
        self.people_dir: dict = {}
        def join(d):
            for u, p in d.items():
                try:
                    here = {u: self.people_dir[u]} if u in self.people_dir else {}
                    self.people_dir.update(sync.merge_people(here, {u: p})[0])
                except (TypeError, ValueError, AttributeError):
                    pass                                   # (one odd entry must not cost the others)
        self.people_dir.update({u: p for u, p in read_kept(self.people_file, join, self._save_people).items() if isinstance(p, dict)})

    def username_of(self, uid: str) -> str | None:
        return (self.people_dir.get(uid) or {}).get("username") if uid else None

    def _learn(self, uid: str, a: dict, voice: bool = False, was: dict | None = None) -> bool:
        if not uid or not re.fullmatch(r"\d{15,22}", uid) or not isinstance(a, dict) or not a.get("u"):
            return False
        new = uid not in self.people_dir
        p = self.people_dir.setdefault(uid, {"username": None, "usernames": [], "names": [], "nicks": [], "first": None})
        now = int(time.time() * 1000)
        changed = p.get("username") != a["u"]
        if changed:                     # (always later than the last change, also when the clock was set back)
            p["username_at"] = max(now, sync._name_time(p) + 1)
        p["username"] = a["u"]
        for key, val in (("usernames", a["u"]), ("names", a.get("g")), ("nicks", a.get("n"))):
            val = str(val or "")[:80]
            if val and (val not in p[key] or (val != p[key][-1] and a != was)):      # new, or back to an earlier one
                p[key] = [x for x in p[key] if x != val] + [val]; changed = True      # the last is the one they use now
        p["first"] = p.get("first") or now
        if voice and new:
            p["seen"] = "voice"        # only seen in a voice channel's member list: no people/<name>.md for them
        elif not voice and p.pop("seen", None):
            changed = True
        if changed and p.get("seen") != "voice":
            self.people_dirty.add(uid)
        self.people_rev += changed
        return changed

    def _save_people(self):
        try:
            settle(self.people_file)
            tmp = self.people_file.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(self.people_dir, ensure_ascii=False, indent=1), encoding="utf-8")
            swap_in(tmp, self.people_file)
        except OSError:
            pass

    def learn_account(self, uid: str, a: dict, was: dict | None = None):
        """{u: username, g: display name, n: server nickname} for a Discord id. was: what the same
        window said last time. Each window looks a name up once a minute, so for a while one can still
        say the old one: only what it says anew counts, or the two would change it back and forth."""
        if self._learn(uid, a, was=was):
            self._save_people()

    def learn_accounts(self, accs: dict, voice: bool = False, was: dict | None = None):
        """Many at once (one save): from the voice lobby, people we may never have heard."""
        was = was if isinstance(was, dict) else {}
        if isinstance(accs, dict) and sum([self._learn(str(uid), a, voice, was.get(uid)) for uid, a in list(accs.items())[:2000]]):
            self._save_people()

    def learn_name(self, uid: str, name: str):
        """Remember the real name behind a Discord id (relabels old user-1234 lines)."""
        if not name or re.fullmatch(r"user-\d{4}", name) or self.names.get(uid) == name:
            return
        self.names[uid] = name
        self.save_names()

    def save_names(self):
        try:
            settle(self.names_file)
            tmp = self.names_file.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(self.names, ensure_ascii=False, indent=1), encoding="utf-8")
            swap_in(tmp, self.names_file)
        except OSError:
            pass

    def takes(self, uid: str, ws) -> bool:
        """Two of your accounts in one call both hear this person: their audio is taken from one
        connection only, until it goes quiet for 2 s (or at once when that one stands by)."""
        own, now = self.uid_owner.get(uid), time.monotonic()       # (not the clock: set back, it would keep them on the old one)
        if own and own[0] is not ws and own[0] in self.conns and self.conns[own[0]]["capturing"] and now - own[1] < 2.0:
            return False
        self.uid_owner[uid] = (ws, now)
        return True

    def own_ids(self) -> set:
        ids = {c.get("userId") for c in self.conns.values() if c.get("userId")}
        for st, _ in self.ext_reports.values():
            if (st.get("me") or {}).get("id"):
                ids.add(st["me"]["id"])
        return ids

    def elect(self) -> list:
        """Per voice channel, pick the one connection that transcribes it:
        a listener account before your main one, then whoever joined first.
        Returns [(ws, on)] for connections whose role changed."""
        now, groups = time.time(), {}
        for ws, c in self.conns.items():
            st, at = self.ext_reports.get(ws, ({}, 0.0))
            ch = (st.get("channel") or {}).get("id") if now - at < 15 and st.get("pcs") and st.get("tracks") else None
            if ch:
                groups.setdefault(ch, []).append((ws, c))
        chosen, grouped = set(), set()
        for members in groups.values():
            def deaf(ws):                                # a deafened account hears nobody: only when there is no other
                me = ((self.ext_reports.get(ws, ({}, 0))[0].get("me") or {}).get("self") or {})
                return bool(me.get("deaf") or me.get("selfDeaf"))
            members.sort(key=lambda m: (deaf(m[0]), m[1].get("role") != "listener", m[1]["since"]))
            chosen.add(members[0][0])
            grouped.update(m[0] for m in members)
        changes = []
        for ws, c in self.conns.items():
            want = ws in chosen or ws not in grouped
            if c["capturing"] != want:
                c["capturing"] = want
                changes.append((ws, want))
        return changes

    def accounts_state(self, now: float) -> list:
        own, out = self.own_ids(), []
        for ws, c in self.conns.items():
            st, at = self.ext_reports.get(ws, ({}, 0.0))
            fresh = now - at < 15
            me = st.get("me") or {}
            self_st = (me.get("self") or {}) if fresh else {}
            out.append({"account": c.get("account"), "role": c.get("role"), "label": c.get("label") or me.get("name"),
                        "userId": c.get("userId") or me.get("id"), "capturing": c["capturing"],
                        "inCall": fresh and bool(st.get("pcs")) and bool(st.get("tracks")),
                        "channel": st.get("channel") if fresh else None,
                        "streams": len([x for x in (st.get("liveIds") or []) if x not in own]) if fresh else 0,
                        "present": [x for x in (st.get("liveIds") or []) if x not in own] if fresh else [],
                        "deafened": bool(self_st.get("deaf") or self_st.get("selfDeaf")),
                        # call audio lost: Discord kept failing to decrypt it over the last 30 s and
                        # nobody has been audible for 30 s (counted from joining if nobody has been yet)
                        "audioLost": bool(fresh and st.get("pcs") and st.get("tracks") and (st.get("decryptFails") or 0) > 100
                                          and st.get("heardAgo") is not None and st.get("heardAgo") > 30),
                        "lastReport": int(at * 1000) if at else None})
        return out

    def state(self) -> dict:
        now = time.time()
        ppl = [{"user": uid, "name": p.label, "talking": bool(p.cur) and now - p.last_seen < 1.5,
                "lastSeen": int(p.last_seen * 1000), "ch": (p.channel or {}).get("id")} for uid, p in self.people.items() if now - p.last_seen < 120]
        # Report from the connection that matters: in a call first, then the app, then the latest.
        reports = [r for r in self.ext_reports.values() if now - r[1] < 15] or \
                  sorted(self.ext_reports.values(), key=lambda r: r[1])[-1:]
        best = max(reports, key=lambda r: (bool(r[0].get("pcs")) and bool(r[0].get("tracks")),
                                           r[0].get("client") == "app", r[1]), default=({}, 0.0))
        st, at = best
        age = now - at
        ext = {"connected": self.extensions > 0,
               "discordTab": self.extensions > 0 and age < 15,          # a Discord tab reports every 5 s
               "paused": bool(st.get("paused")) if age < 15 else False,
               "inCall": bool(st.get("pcs")) and bool(st.get("tracks")),
               "streams": len([x for x in (st.get("liveIds") or []) if x not in self.own_ids()]) if st.get("liveIds") is not None else len(st.get("live") or []),   # in the channel now
               "named": sum(1 for n in (st.get("live") or []) if not re.fullmatch(r"\d{15,22}", str(n))),
               "audio": st.get("ctx"), "hook": st.get("v"), "errors": st.get("errors") or [],
               "channel": st.get("channel") if age < 15 else None,
               "present": [x for x in (st.get("liveIds") or []) if x not in self.own_ids()] if age < 15 else [],   # in the call now (not your accounts)
               "client": st.get("client") or "chrome",           # "app": Discord inside the desktop app
               "lastReport": int(at * 1000) if at else None}
        return {"type": "state", "model": self.model, "engine": getattr(self, "engine", None), "modelReady": self.model_ready,
                "modelId": getattr(self, "model_id", None), "modelLoading": getattr(self, "loading", None),
                "modelError": getattr(self, "model_error", None), "voiceDetection": Vad.state,
                "refine": getattr(self, "refine_id", None), "refineLoading": getattr(self, "refine_loading", None),
                "refineQueue": len(getattr(self, "refine_q", ()) or ()), "refined": getattr(self, "refined", 0),
                "extensions": self.extensions, "ext": ext, "people": ppl,
                "accounts": self.accounts_state(now), "own": sorted(self.own_ids()), "queue": self.queue.qsize() if self.queue else 0,
                "uptime": int(now - self.started), "now": int(now * 1000), "pid": os.getpid(),
                "res": {**self.res, "speed": round(self.audio_s / self.proc_s, 1) if self.proc_s else None,
                        "latency": round(sum(self.latency) / len(self.latency), 2) if self.latency else None,
                        "audioMin": round(self.audio_s / 60, 1)}}

    def sample_resources(self):
        """Every 2 s, what Earshot uses, measured the way the OS reports it:
        the speech server, the app and its call windows (the app is this
        server's parent process and its helpers), model / GPU memory, and the
        machine as a whole."""
        import psutil
        procs: dict[int, psutil.Process] = {}
        cores = os.cpu_count() or 1
        last_gpu, gpu = 0.0, {}

        def mem(p: psutil.Process) -> float:
            """Bytes of memory a process really uses (Activity Monitor's / Task Manager's number)."""
            if sys.platform == "darwin":
                fp = phys_footprint(p.pid)
                if fp:
                    return fp
            mi = p.memory_info()
            return getattr(mi, "private", 0) or mi.rss          # Windows: private bytes

        def tracked(pid: int):
            if pid not in procs:
                p = psutil.Process(pid)
                p.cpu_percent(None)                                 # first call primes the counter
                procs[pid] = p
            return procs[pid]

        while True:
            time.sleep(2)
            try:
                me = tracked(os.getpid())
                app_pids: list[int] = []
                server_pids = [me.pid] + [c.pid for c in me.children(recursive=True)]      # (once: it looks at every process there is)
                own = set(server_pids)
                if self.parent_pid and psutil.pid_exists(self.parent_pid):
                    parent = psutil.Process(self.parent_pid)
                    app_pids = [parent.pid] + [c.pid for c in parent.children(recursive=True) if c.pid not in own]
                live = set(server_pids + app_pids)
                for pid in list(procs):
                    if pid not in live:
                        procs.pop(pid, None)
                cpu_s = mem_s = cpu_a = mem_a = 0.0
                for pid in server_pids:
                    try:
                        p = tracked(pid); cpu_s += p.cpu_percent(None); mem_s += mem(p)
                    except psutil.Error:
                        pass
                for pid in app_pids:
                    try:
                        p = tracked(pid); cpu_a += p.cpu_percent(None); mem_a += mem(p)
                    except psutil.Error:
                        pass
                vm = psutil.virtual_memory()
                model = vram_used = vram_total = None
                if "mlx.core" in sys.modules:                         # Apple Silicon: GPU memory is shared memory
                    mx = sys.modules["mlx.core"]
                    model = mx.get_active_memory() + mx.get_cache_memory()
                elif "torch" in sys.modules and sys.modules["torch"].cuda.is_available():
                    torch = sys.modules["torch"]
                    model = torch.cuda.memory_reserved()
                    free, total = torch.cuda.mem_get_info()
                    vram_used, vram_total = total - free, total       # every program's use of the card
                if time.time() - last_gpu > 5 and shutil.which("nvidia-smi"):
                    last_gpu = time.time()
                    try:
                        out = subprocess.run(["nvidia-smi", "--query-gpu=utilization.gpu,memory.used,memory.total,name",
                                              "--format=csv,noheader,nounits"], capture_output=True, text=True, timeout=3,
                                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout.splitlines()[0]
                        u, used, tot, name = [x.strip() for x in out.split(",", 3)]
                        gpu = {"gpuLoad": float(u), "gpuName": name,
                               "vramUsedMB": round(float(used)), "vramTotalMB": round(float(tot))}
                        vram_used, vram_total = float(used) * 2**20, float(tot) * 2**20
                    except Exception:
                        gpu = {}
                MB = lambda b: round(b / 2**20) if b else None
                self.res = {
                    "cores": cores,
                    "cpu": round(cpu_s, 1),                                         # speech server, % of one core
                    "cpuServer": round(cpu_s / cores, 1), "cpuApp": round(cpu_a / cores, 1),
                    "cpuTotal": round((cpu_s + cpu_a) / cores, 1),                  # % of the whole processor
                    "memServerMB": MB(mem_s), "memAppMB": MB(mem_a), "memTotalMB": MB(mem_s + mem_a),
                    "rssMB": MB(mem_s + mem_a),
                    "modelMB": MB(model), "unified": "mlx.core" in sys.modules,
                    "vramUsedMB": MB(vram_used), "vramTotalMB": MB(vram_total), **gpu,
                    "sysMemUsedMB": MB(vm.total - vm.available), "sysMemTotalMB": MB(vm.total),
                    "appProcs": len(app_pids),
                }
            except Exception as e:
                self.res = {**self.res, "error": str(e)[:120]}

    def tell_extensions(self, msg: dict):   # safe to call from any thread
        data = json.dumps(msg)
        async def send():
            for w in list(self.ext_sockets):
                try:
                    await w.send(data)
                except Exception:
                    pass
        if self.loop:
            self.loop.call_soon_threadsafe(lambda: asyncio.ensure_future(send()))

    def publish(self, msg: dict):           # safe to call from any thread
        if self.loop:
            self.loop.call_soon_threadsafe(lambda: asyncio.ensure_future(self._send(msg)))

    async def _send(self, msg: dict):
        data = json.dumps(plain(msg), ensure_ascii=False)
        async def one(c):
            try:
                await asyncio.wait_for(c.send(data), SEND_WAIT_S)
            except asyncio.TimeoutError:         # it stopped reading: let go of it (the page connects again by itself)
                self.clients.discard(c)
                if t := getattr(c, "transport", None):
                    t.abort()
            except Exception:
                self.clients.discard(c)
        # all at once: a window that doesn't take it must not hold up the others
        await asyncio.gather(*(one(c) for c in list(self.clients)))


# ---------------------------------------------------------------- model
# ---------------------------------------------------------------- engines
# mlx  : Apple Silicon (Metal) via mlx-audio — the Mac default.
# torch: Hugging Face transformers on an NVIDIA GPU (CUDA) or the CPU.
# onnx : ONNX Runtime (onnx-asr) — light, fast on any CPU; the Windows default
#        when there is no NVIDIA GPU.
ENGINE_DEFAULTS = {
    "mlx": "ibm-granite/granite-speech-5.0-470m-turboctc",
    "torch": "ibm-granite/granite-speech-5.0-470m-turboctc",
    "onnx": "nemo-parakeet-tdt-0.6b-v2",
}


# Models the picker offers. "repos" maps engine -> model id for that runtime;
# "bench" holds our measured results on real meeting speech (AMI, 120 clips):
# word error rate % and speed (x real time) on the machines we tested.
MODELS = [
    {"id": "granite-470m", "name": "Granite Speech 5.0 · 470M", "default": True,
     "about": "Fast and light: transcribes live. English only.", "langs": "English",
     "repos": {"mlx": "ibm-granite/granite-speech-5.0-470m-turboctc", "torch": "ibm-granite/granite-speech-5.0-470m-turboctc"},
     "bench": {"mlx": {"wer": 5.5, "speed": 249, "mem": 1.6}, "torch": {"wer": 5.5, "speed": 82, "mem": 0.9}}},
    {"id": "granite-2b", "name": "Granite Speech 5.0 · 2B",
     "about": "The most accurate; about 5x the memory and much slower. English only.", "langs": "English",
     "repos": {"mlx": "ibm-granite/granite-speech-5.0-2b", "torch": "ibm-granite/granite-speech-5.0-2b"},
     "bench": {"mlx": {"wer": 5.4, "speed": 13, "mem": 9.1}, "torch": {"wer": 5.4, "speed": 11}}},
    # Not offered: used automatically on PCs without an NVIDIA GPU, where Granite can't keep up.
    {"id": "parakeet-v3", "name": "Parakeet TDT 0.6B v3", "fallback": True,
     "about": "Used on this PC because it has no NVIDIA graphics card: Granite needs one to keep up.", "langs": "25 European",
     "repos": {"onnx": "nemo-parakeet-tdt-0.6b-v3"},
     "bench": {"onnx": {"wer": 7.4, "speed": 30, "mem": 2.0}}},
]
GRANITE = ("granite-470m", "granite-2b")


def engines_here() -> list[str]:
    """Speech runtimes this machine can use, best first."""
    out = []
    import platform
    if sys.platform == "darwin" and platform.machine() == "arm64":
        try:
            import mlx_audio  # noqa: F401
            out.append("mlx")
        except Exception:
            pass
    try:
        import importlib.util, torch
        if torch.cuda.is_available() and importlib.util.find_spec("transformers"):
            out.append("torch")
    except Exception:
        pass
    try:
        import onnx_asr  # noqa: F401
        out.append("onnx")
    except Exception:
        pass
    return out


def models_here() -> list[dict]:
    have = engines_here()
    out = []
    for m in MODELS:
        eng = next((e for e in have if e in m["repos"]), None)
        out.append({**{k: v for k, v in m.items() if k != "repos"}, "engine": eng, "repo": m["repos"].get(eng) if eng else None,
                    "available": bool(eng), "stats": m.get("bench", {}).get(eng) if eng else None})
    return out


def phys_footprint(pid: int) -> int | None:
    """macOS: a process's physical footprint, the memory figure Activity Monitor
    shows (RSS misses GPU buffers that MLX models live in)."""
    try:
        import ctypes, ctypes.util
        lib = ctypes.CDLL(ctypes.util.find_library("proc") or "/usr/lib/libproc.dylib")
        class RUsageV2(ctypes.Structure):
            _fields_ = [("uuid", ctypes.c_uint8 * 16)] + [(n, ctypes.c_uint64) for n in (
                "user_time", "system_time", "pkg_idle_wkups", "interrupt_wkups", "pageins", "wired_size", "resident_size",
                "phys_footprint", "proc_start_abstime", "proc_exit_abstime", "child_user_time", "child_system_time",
                "child_pkg_idle_wkups", "child_interrupt_wkups", "child_pageins", "child_elapsed_abstime",
                "diskio_bytesread", "diskio_byteswritten")]
        buf = RUsageV2()
        if lib.proc_pid_rusage(ctypes.c_int(pid), ctypes.c_int(2), ctypes.byref(buf)) == 0:
            return int(buf.phys_footprint)
    except Exception:
        pass
    return None


def model_plan() -> dict:
    """Which models run: the Granite ones you switched on (470M live, 2B live, or
    470M live + 2B rewriting each line), or Parakeet when Granite can't run here."""
    here = {m["id"]: m for m in models_here() if m["available"]}
    granite = [g for g in GRANITE if g in here]
    if not granite:
        fb = here.get("parakeet-v3") or next(iter(here.values()), None)
        return {"live": fb, "refine": None, "selected": [], "fallback": True}
    st = load_settings()
    sel = [g for g in (st.get("models") or []) if g in granite]
    if not sel and st.get("model") in granite:          # the old single choice
        sel = [st["model"]]
    if not sel:
        sel = ["granite-470m"] if "granite-470m" in granite else granite[:1]
    live = here["granite-470m"] if "granite-470m" in sel else here[sel[0]]
    refine = here["granite-2b"] if len(sel) == 2 else None
    return {"live": live, "refine": refine, "selected": sel, "fallback": False}


def settings_path() -> Path:
    return TRANSCRIPTS.parent / "settings.json"


def load_settings() -> dict:
    return read_saved(settings_path())


@in_changing
def save_settings(**kw):
    st = load_settings(); st.update(kw)
    tmp = settings_path().with_suffix(".json.tmp")      # write then rename: a read never sees half a file
    tmp.write_text(json.dumps(st, indent=1), encoding="utf-8")
    swap_in(tmp, settings_path())


# Settings the dashboard can change (stored with the model choice in settings.json).
SETTING_DEFAULTS = {"splitLines": True, "personality": True, "qaLinks": True, "nameStyle": "nick", "autoUpdate": True, "sensitivity": "normal", "language": "en",
                    "background": "dim", "vocabulary": "", "boost": "normal",
                    "personaModel": "claude", "voiceWatch": "recorded"}
SETTING_CHOICES = {"nameStyle": ["nick", "display", "username"],   # how people are named: server nickname, display name, username
                   "sensitivity": ["high", "normal", "low"], "background": ["show", "dim", "hide"],   # how the dashboard shows "bg" lines
                   "boost": ["off", "low", "normal", "high"],     # how hard the models lean towards listed words
                   "personaModel": ["claude", "local"],   # who writes personality reads: Claude (online, with a key) or LFM3 here
                   "voiceWatch": ["recorded", "all", "off"],   # whose voice channels to keep track of: servers with recorded calls or auto-join channels, every server, none
                   "language": ["en"]}      # Earshot transcribes English only: every model is held to it
SENSITIVITY = {"high": 0.5, "normal": 1.0, "low": 2.0}     # x the speech threshold: high hears quieter voices
VAD_SENSITIVITY = {"high": 0.35, "normal": 0.5, "low": 0.65}  # speech probability the VAD must reach (Silero's default is 0.5)


PLUGINS_DIR = ROOT / "plugins"
PLUGIN_TYPES = {".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
                ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".webp": "image/webp", ".html": "text/html; charset=utf-8"}


def _plugin_inside(root: Path, rel) -> str | None:
    if not isinstance(rel, str) or not rel or rel.startswith("/") or "\\" in rel:
        return None
    try:
        r = root.resolve()
        rel_p = (r / rel).resolve().relative_to(r)
        if not rel_p.parts:
            return None
        return rel
    except (ValueError, OSError):
        return None


def list_plugins() -> list[dict]:
    """Plugins: one folder each in plugins/, described by manifest.json. Off until turned on in Settings."""
    on = set(load_settings().get("plugins") or [])
    out = []
    if PLUGINS_DIR.is_dir():
        for d in sorted(PLUGINS_DIR.iterdir()):
            mf = d / "manifest.json"
            if not d.is_dir() or not mf.is_file() or not re.fullmatch(r"[A-Za-z0-9._-]{1,64}", d.name):
                continue
            try:
                m = json.loads(mf.read_text(encoding="utf-8"))
            except (ValueError, OSError):
                continue
            if not isinstance(m, dict):
                continue
            main = _plugin_inside(d, m.get("main") if m.get("main") is not None else "main.js")
            if not main:
                continue
            style = _plugin_inside(d, m.get("style")) if m.get("style") is not None else None
            out.append({"id": d.name, "name": str(m.get("name") or d.name)[:80], "version": str(m.get("version") or "")[:20],
                        "description": str(m.get("description") or "")[:300], "main": main,
                        "style": style, "enabled": d.name in on})
    return out


def plugin_file(rel: str):
    """A file inside an enabled plugins/<id>/, or None (never outside that folder)."""
    try:
        root = PLUGINS_DIR.resolve()
        p = (PLUGINS_DIR / rel).resolve()
        parts = p.relative_to(root).parts
        if len(parts) < 2 or parts[0] not in set(load_settings().get("plugins") or []):
            return None
        return p if p.is_file() and p.suffix.lower() in PLUGIN_TYPES else None
    except (ValueError, OSError):
        return None


def current_settings() -> dict:
    st = load_settings()
    out = {k: st.get(k, v) for k, v in SETTING_DEFAULTS.items()}
    out["language"] = "en"           # English only, whatever an older settings.json says
    return out


def not_saved(e: OSError) -> dict:
    return {"error": f"Couldn't save that. {e if not e.errno else 'Is the disk full?'}"}


def set_setting(key: str, raw: str) -> dict:
    if key not in SETTING_DEFAULTS:
        return {"error": "unknown setting"}
    if isinstance(SETTING_DEFAULTS[key], bool):
        val = raw in ("1", "true", "on")
    elif key == "vocabulary":                     # free text: words to listen for
        val = "\n".join(w + (" = " + " / ".join(sd) if sd else "") for w, sd in parse_vocab(raw))
    else:
        val = raw if raw in SETTING_CHOICES.get(key, []) else None
        if val is None:
            return {"error": "not one of " + ", ".join(SETTING_CHOICES.get(key, []))}
    try:
        save_settings(**{key: val})
    except OSError as e:
        return not_saved(e)
    return {"ok": True, key: val}


# ---------------------------------------------------------------- personality read
# A quick, for-fun personality sketch of one person from what they said in a
# call, written by a small local language model (Liquid AI LFM3-1.7B). Loaded
# on first use, unloaded after 10 idle minutes.
LLM_REPOS = {"mlx": "LiquidAI/LFM3-1.7B-MLX-8bit", "torch": "LiquidAI/LFM3-1.7B"}
LLM_NAME = "LFM3 1.7B"
READS_MODEL = "model that writes the reads"
PERSONA_SYSTEM = """You read how one person comes across in a voice call between friends playing a game, using only things they said. This is an impression of how they talk with others, not a medical or psychological diagnosis.

Rate each item from their lines. If the lines don't show something, give it a low score. Do not invent; base every rating and note on what they actually said, and quote short bits.
Call them only by the name you are given. Other names that come up in their lines belong to other people they are talking to or about, never to them.

Big Five, each 1 to 5 (3 is average):
- O openness: curious, imaginative vs. plain, routine
- C conscientiousness: organised, careful vs. careless, impulsive
- E extraversion: talkative, energetic vs. quiet, reserved
- A agreeableness: warm, cooperative vs. blunt, combative
- S emotional stability: calm, steady vs. tense, reactive

Interpersonal signals, each 0 to 3 (0 none, 1 a little, 2 clear, 3 strong):
- self-focus: centres talk on themselves, brags, wants admiration or praise, dismisses others (a narcissistic style)
- antagonism: hostile, contemptuous, insulting, puts people down
- manipulation: flatters or guilt-trips to get their way, says one thing and means another
- impulsiveness: reactive, volatile, blurts things out, can't wait
- warmth: notices others, supportive, includes people, kind

Reply with exactly these lines, a number then a short reason from their words (at most 12 words, no second thoughts), and nothing else:
SUMMARY: <one sentence on how they come across>
self-focus: <0-3> <evidence>
antagonism: <0-3> <evidence>
manipulation: <0-3> <evidence>
impulsiveness: <0-3> <evidence>
warmth: <0-3> <evidence>
O: <1-5> <reason>
C: <1-5> <reason>
E: <1-5> <reason>
A: <1-5> <reason>
S: <1-5> <reason>
QUOTE: <a short quote>
QUOTE: <a short quote>"""


PERSONA_SIGNALS = [("self-focus", "Self-focus (narcissistic style)"), ("antagonism", "Antagonism"),
                   ("manipulation", "Manipulation"), ("impulsiveness", "Impulsiveness"), ("warmth", "Warmth")]
PERSONA_BIG5 = [("O", "Openness"), ("C", "Conscientiousness"), ("E", "Extraversion"),
                ("A", "Agreeableness"), ("S", "Emotional stability")]
_SIG_TRAIT = {"self-focus": "self-focused", "antagonism": "combative", "manipulation": "calculating",
              "impulsiveness": "impulsive", "warmth": "warm"}


def _persona_parse(raw: str):
    summary, big5, signals, quotes = "", {}, {}, []
    for line in (raw or "").splitlines():
        t = line.strip().strip("-*• ").strip()
        m = re.match(r"(?i)^summary\s*[:\-]\s*(.+)$", t)
        if m and not summary:
            summary = m.group(1).strip(); continue
        m = re.match(r"(?i)^quote\s*[:\-]\s*(.+)$", t)
        if m:
            q = m.group(1).strip().strip('"“”\'').strip()
            if q and q != "<a short quote>" and len(quotes) < 3:
                quotes.append(q)
            continue
        m = re.match(r"(?i)^(emotional stability|[OCEAS])\s*[:\-]\s*([1-5])\b[.\)\s]*(.*)$", t)
        if m:
            k = "S" if m.group(1).upper() not in ("O", "C", "E", "A", "S") else m.group(1).upper()
            big5[k] = (int(m.group(2)), m.group(3).strip()); continue
        m = re.match(r"(?i)^(self[\s-]?focus|antagonism|manipulation|impulsiveness|warmth)\s*[:\-]\s*([0-3])\b[.\)\s]*(.*)$", t)
        if m:
            k = "self-focus" if m.group(1).lower().replace(" ", "").replace("-", "") == "selffocus" else m.group(1).lower()
            signals[k] = (int(m.group(2)), m.group(3).strip()); continue
    return summary, big5, signals, quotes


def _persona_clean(ev: str) -> str:
    """Tidy a model's reason: drop a left-over <0-3>/<1-5> placeholder, a (12) line
    reference, a leading dash/colon/bracket, and cap the length."""
    ev = (ev or "").strip()
    ev = re.sub(r"^[\s\-–—•*:>]+", "", ev)            # leading dashes, colons, bullets
    ev = re.sub(r"^<?\s*[0-9]\s*-\s*[0-9]\s*>\s*", "", ev)   # <0-3>, 0-3>, <1-5> ...
    ev = re.sub(r"^<[^>]*>\s*", "", ev)               # any other leading <tag>
    ev = re.sub(r"^\([0-9]+\)[\s:]*", "", ev)         # (12) line reference
    ev = re.sub(r"^[\s\-–—•*:<>]+", "", ev).strip()   # whatever leading punctuation is left
    return (ev[:157].rstrip() + "…") if len(ev) > 160 else ev


def persona_build(raw: str) -> dict:
    """Turn the model's rated lines into structured data for the report graphic
    (and a plain-text version for Copy and as a fallback). Signals are ranked in
    code, so the order never depends on the small model."""
    summary, big5, signals, quotes = _persona_parse(raw)
    if not big5 and not signals:
        return {"text": (raw or "").strip()[:1500], "data": None}   # unparseable: show what came back
    return persona_from_fields(summary, big5, signals, quotes)


def persona_from_fields(summary: str, big5: dict, signals: dict, quotes: list) -> dict:
    """big5: {"O": (score, reason), ...}; signals: {"warmth": (score, reason), ...}."""
    summary = re.sub(r"\s+\([^()]{1,40}\)(?=\s+(?:is|comes|seems|sounds|was)\b)", "", summary, count=1)   # "Jo(h)n (Gator) comes across" -> "Jo(h)n comes across"

    b = lambda k: (big5.get(k) or (3, ""))[0] or 3      # not rated counts as average for the trait words
    traits = [_SIG_TRAIT[k] for k, _ in PERSONA_SIGNALS if ((signals.get(k) or (0, ""))[0] or 0) >= 2]
    for cond, word in [(b("E") >= 4, "outgoing"), (b("E") <= 2, "reserved"), (b("A") >= 4, "easygoing"),
                       (b("A") <= 2, "blunt"), (b("C") >= 4, "organised"), (b("S") <= 2, "tense"),
                       (b("S") >= 4, "steady"), (b("O") >= 4, "curious")]:
        if cond and word not in traits and "combative" not in (traits if word == "blunt" else []):
            traits.append(word)
    traits = traits[:3]

    labels = dict(PERSONA_SIGNALS)
    # every signal in the graphic (self-focus/narcissism always visible), strongest first
    sig = [{"key": k, "label": labels[k], "score": signals[k][0] if k in signals else None,
            "note": _persona_clean(signals.get(k, (0, ""))[1]), "good": k == "warmth"}
           for k, _ in PERSONA_SIGNALS]                     # (a signal the model didn't rate is None: "not rated")
    sig.sort(key=lambda s: (s["good"], s["score"] is None, -(s["score"] or 0)))   # warmth last; otherwise strongest first
    big = [{"key": k, "label": lbl, "score": big5[k][0], "note": _persona_clean(big5[k][1])}
           for k, lbl in PERSONA_BIG5 if k in big5]
    data = {"summary": summary, "traits": traits, "signals": sig, "big5": big, "quotes": quotes[:3]}

    out = []
    if summary:
        out.append(f"**In a sentence:** {summary}")
    if traits:
        out.append(f"**Comes across as:** {', '.join(traits)}")
    shown = [s for s in sig if s["key"] == "self-focus" or (s["score"] or 0) >= 1]
    if shown:
        out.append("**Signals (0 = none, 3 = strong):**")
        for s in shown:
            if s["score"] is None:
                out.append(f"- {s['label']}: not rated"); continue
            bar = "●" * s["score"] + "○" * (3 - s["score"])
            out.append(f"- {s['label']}: {bar} {s['score']}/3{(': ' + s['note']) if s['note'] else ''}")
    if big:
        out.append("**Big Five (1-5):**")
        out.extend(f"- {x['label']}: not rated" if x["score"] is None else f"- {x['label']}: {x['score']}/5{(': ' + x['note']) if x['note'] else ''}" for x in big)
    if quotes:
        out.append("**In their words:**")
        out.extend(f'- "{q}"' for q in quotes[:3])
    return {"text": "\n".join(out), "data": data}


class PersonalityReader:
    def __init__(self):
        self.lock = threading.Lock()
        self.model = self.proc = None
        self.engine = None
        self.last_used = 0.0
        self.jobs: dict[str, dict] = {}
        self.cache: dict[tuple, tuple[int, str]] = {}    # (day, call start, ch, who) -> (words, job id)
        threading.Thread(target=self._idle_unload, daemon=True).start()

    _engine_lock = threading.Lock()
    _engine_ok: tuple | None = None
    _engine_bad_at = 0.0
    _engine_bad: tuple | None = None         # why it didn't load, the last time that was tried

    @classmethod
    def engine_here(cls) -> tuple[str | None, str]:
        # One check at a time, remembered once it works: two threads importing the
        # library at once could see it half-loaded and wrongly report it missing.
        if cls._engine_ok:
            return cls._engine_ok
        with cls._engine_lock:
            if cls._engine_ok:
                return cls._engine_ok
            res = cls._find_engine()
            if res[0]:
                cls._engine_ok = res
            cls._engine_bad, cls._engine_bad_at = None if res[0] else res, time.monotonic()
            return res

    @classmethod
    def engine_installed(cls) -> tuple[str | None, str]:
        """engine_here for a page that only asks: on the Mac, whether the library is there, without loading
        it (2 to 12 s and about 90 MB). One that turned out not to load says so."""
        import importlib.util, platform
        if cls._engine_bad and time.monotonic() - cls._engine_bad_at < 60:
            return cls._engine_bad
        if cls._engine_ok or cls._engine_bad or not (sys.platform == "darwin" and platform.machine() == "arm64"):
            return cls.engine_here()                         # (it failed a while ago: maybe repaired since)
        return ("mlx", "") if importlib.util.find_spec("mlx_vlm") else cls._find_engine()

    @staticmethod
    def _find_engine() -> tuple[str | None, str]:
        import platform
        if sys.platform == "darwin" and platform.machine() == "arm64":
            try:
                import mlx_vlm  # noqa: F401
                return "mlx", ""
            except ImportError:
                return None, "Install the Mac add-on: cd server && uv sync"
            except Exception as e:                 # (there, but broken)
                return None, f"The reading model's library doesn't load ({type(e).__name__}). Install it again: cd server && uv sync --reinstall-package mlx-vlm"
        try:
            import importlib.util, torch
            if torch.cuda.is_available() and importlib.util.find_spec("transformers"):
                return "torch", ""
        except Exception:
            pass
        return None, "Needs an Apple Silicon Mac or an NVIDIA graphics card."

    def info(self) -> dict:
        eng, why = self.engine_installed()
        online = persona_engine() == "claude"
        return {"available": online or bool(eng), "engine": "claude" if online else eng, "model": CLAUDE_NAME if online else LLM_NAME,
                "online": online, "claudeKey": bool(claude_key()),
                "localAvailable": bool(eng), "reason": "" if online else why, "loaded": self.model is not None,
                "first": PERSONA_FIRST, "every": PERSONA_EVERY}

    def _load(self, eng: str):
        if self.model is not None:
            return
        repo = LLM_REPOS[eng]
        print(f"Personality read: loading {repo} …", flush=True)
        if eng == "mlx":
            from mlx_vlm import load
            self.model, self.proc = load(repo)
        else:
            import torch
            from transformers import AutoModelForCausalLM, AutoTokenizer
            self.proc = AutoTokenizer.from_pretrained(repo)
            self.model = AutoModelForCausalLM.from_pretrained(repo, dtype=torch.bfloat16).to("cuda").eval()
        self.engine = eng

    def _generate(self, messages: list[dict], max_tokens: int = 420, temperature: float = 0.3) -> str:
        if self.engine == "mlx":
            from mlx_vlm import generate
            from mlx_vlm.prompt_utils import apply_chat_template
            prompt = apply_chat_template(self.proc, self.model.config, messages, num_images=0)
            out = generate(self.model, self.proc, prompt, max_tokens=max_tokens, temperature=temperature, repetition_penalty=1.1, verbose=False)
            return (out.text if hasattr(out, "text") else str(out)).strip()
        import torch
        ids = self.proc.apply_chat_template(messages, add_generation_prompt=True, return_tensors="pt",
                                            return_dict=True, enable_thinking=False).to("cuda")
        with torch.inference_mode():
            gen = self.model.generate(**ids, max_new_tokens=max_tokens, do_sample=temperature > 0, temperature=max(temperature, 1e-3), top_p=0.9,
                                      repetition_penalty=1.05)
        return self.proc.decode(gen[0][ids["input_ids"].shape[1]:], skip_special_tokens=True).strip()

    def think_then_answer(self, messages: list[dict], prefix: str = "", think_tokens: int = 350, answer_tokens: int = 16) -> str:
        """LFM3 reasons inside <think>...</think> before it answers. Let it think for
        at most think_tokens, close the thinking, and start its answer with prefix so a
        small model writes the answer itself rather than more thinking. Returns prefix + answer."""
        if self.engine == "mlx":
            from mlx_vlm import generate
            from mlx_vlm.prompt_utils import apply_chat_template
            prompt = apply_chat_template(self.proc, self.model.config, messages, num_images=0, enable_thinking=True)
            gen = lambda p, n: (lambda o: o.text if hasattr(o, "text") else str(o))(
                generate(self.model, self.proc, p, max_tokens=n, temperature=0.0, repetition_penalty=1.1, verbose=False))
        else:
            import torch
            prompt = self.proc.apply_chat_template(messages, add_generation_prompt=True, tokenize=False, enable_thinking=True)
            def gen(p, n):
                ids = self.proc(p, return_tensors="pt", add_special_tokens=False).to("cuda")
                with torch.inference_mode():
                    out = self.model.generate(**ids, max_new_tokens=n, do_sample=False, repetition_penalty=1.05)
                return self.proc.decode(out[0][ids["input_ids"].shape[1]:], skip_special_tokens=False)
        if prompt.rstrip().endswith("<think></think>"):          # template turned thinking off: turn it on
            prompt = prompt.rstrip()[:-len("</think>")]
        thought = gen(prompt, think_tokens).split("</think>", 1)[0]
        return prefix + gen(prompt + thought + "\n</think>\n" + prefix, answer_tokens)

    def read_lines(self, name: str, said: list[str]) -> dict:
        """A read from the small local model, from their lines (oldest first)."""
        eng, why = self.engine_here()
        if not eng:
            raise PersonaError(why)
        messages = [{"role": "system", "content": PERSONA_SYSTEM},
                    {"role": "user", "content": f"Name: {name}\nThings {name} said in their calls, oldest first:\n" + "\n".join("- " + x for x in said)}]
        with self.lock:
            self._load(eng)
            raw = self.think_then_answer(messages, prefix="SUMMARY:", think_tokens=420, answer_tokens=800)
            self.last_used = time.time()
        return persona_build(raw)

    def _idle_unload(self):
        while True:
            time.sleep(30)
            with self.lock:
                if self.model is not None and time.time() - self.last_used > 600:
                    self.model = self.proc = None
                    gc.collect()
                    print("Personality read: model unloaded (idle).", flush=True)

    def start(self, day: str, t0: int, t1: int, ch: str, user: str, name: str, fresh: bool = False, parts: list | None = None) -> dict:
        if not current_settings()["personality"]:
            return {"error": "Personality reads are turned off in Settings."}
        eng, why = self.engine_here()
        if not eng:
            return {"error": why}
        recs = [r for d in day.split(",") if d for r in day_data(d)[0]]     # a merged call can span days
        inside = (lambda r: any(a <= r["t"] <= b and (not c or not r.get("ch") or r["ch"] == c) for _, a, b, c in parts)) if parts \
            else (lambda r: t0 <= r["t"] <= t1 and (not ch or not r.get("ch") or r.get("ch") == ch))
        mine = [r for r in recs if inside(r) and not r.get("bg")
                and ((user and r.get("user") == user) or (not user and r.get("speaker") == name))]
        said = [r["text"].strip() for r in mine if r.get("text", "").strip()]
        words = sum(len(x.split()) for x in said)
        if len(said) < 4 or words < 30:
            return {"error": f"Not enough to go on yet: {name} has said {words} words in this call. Try again once they've talked a bit more."}
        picked, total = [], 0                      # most recent lines, up to ~2500 words
        for x in reversed(said):
            total += len(x.split())
            if total > 2500:
                break
            picked.append(x)
        picked.reverse()
        # Reuse the last read of this person in this call; redo it every 10 minutes while they keep talking.
        ck = (day, t0, ch, user or name)
        hit = self.cache.get(ck)
        stale = hit and time.time() - self.jobs.get(hit[1], {}).get("started", 0) >= 600 and words - hit[0] >= 20
        if hit and not fresh and not stale:
            old = self.jobs.get(hit[1])
            if old and old["status"] in ("loading", "thinking", "done"):
                return {"id": old["id"], **{k: old[k] for k in ("status", "lines", "words")}, "cached": True}
        jid = os.urandom(6).hex()
        self.cache[ck] = (words, jid)
        job = {"id": jid, "status": "loading" if self.model is None else "thinking", "name": name,
               "lines": len(picked), "words": sum(len(x.split()) for x in picked), "model": LLM_NAME, "started": time.time()}
        self.jobs[jid] = job
        messages = [{"role": "system", "content": PERSONA_SYSTEM},
                    {"role": "user", "content": f"Name: {name}\nThings {name} said in this call, oldest first:\n"
                                                + "\n".join("- " + x for x in picked)}]

        def run():
            try:
                with self.lock:
                    self._load(eng)
                    job["status"] = "thinking"
                    raw = self.think_then_answer(messages, prefix="SUMMARY:", think_tokens=420, answer_tokens=800)
                    self.last_used = time.time()
                built = persona_build(raw)
                job.update(status="done", text=built["text"], data=built["data"], seconds=round(time.time() - job["started"], 1))
            except Exception as e:
                job.update(status="error", error=load_problem(LLM_NAME, e, what=READS_MODEL))
        threading.Thread(target=run, daemon=True).start()
        for old in [k for k, v in self.jobs.items() if time.time() - v["started"] > 3600]:
            self.jobs.pop(old, None)
        for ck_old in [k for k, (_, jid_) in self.cache.items() if jid_ not in self.jobs]:
            self.cache.pop(ck_old, None)
        return {"id": jid, **{k: job[k] for k in ("status", "lines", "words")}}


# ---------------------------------------------------------------- stored personality reads
# One read per person (by Discord id) across all their calls: the first once they
# have said PERSONA_FIRST lines, then again after every PERSONA_EVERY new lines.
# Every read is kept in personas.json. Claude (online, with an API key) or the
# small local model writes them.
CLAUDE_MODEL = "claude-sonnet-5-5"
CLAUDE_NAME = "Claude Sonnet 5.5"
PERSONA_FIRST = 40          # lines before the first read
PERSONA_EVERY = 400         # new lines before the next one
PERSONA_RECENT_DAYS = 3     # reads happen by themselves for people heard this recently; others when opened


def secrets_path() -> Path:
    return TRANSCRIPTS.parent / "secrets.json"


def load_secrets() -> dict:
    return read_saved(secrets_path())


SECRET_LOCK = threading.Lock()


@in_changing
def save_secret(key: str, val: str | None):
    with SECRET_LOCK:
        st = load_secrets()
        if val:
            st[key] = val
        else:
            st.pop(key, None)
        tmp = secrets_path().with_name(f"{secrets_path().name}.{os.getpid()}.{threading.get_ident()}.tmp")
        tmp.unlink(missing_ok=True)
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)   # only this user can ever read it
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(json.dumps(st))
            swap_in(tmp, secrets_path())
        except BaseException:
            tmp.unlink(missing_ok=True)
            raise


def claude_key() -> str:
    # Only a key saved in Settings: lines go to Anthropic only after you chose that there.
    return (load_secrets().get("anthropicKey") or "").strip()


def persona_engine() -> str:
    """"claude" when that is picked and there is a key, else "local"."""
    return "claude" if current_settings()["personaModel"] == "claude" and claude_key() else "local"


_BIG_KEYS = {"openness": "O", "conscientiousness": "C", "extraversion": "E", "agreeableness": "A", "stability": "S"}


def persona_from_json(d: dict) -> dict:
    sig = {k.replace("_", "-"): (int(d[k]["score"]), str(d[k].get("reason", ""))) for k in
           ("self_focus", "antagonism", "manipulation", "impulsiveness", "warmth") if isinstance(d.get(k), dict) and "score" in d[k]}
    big = {v: (int(d[k]["score"]), str(d[k].get("reason", ""))) for k, v in _BIG_KEYS.items() if isinstance(d.get(k), dict) and "score" in d[k]}
    quotes = [str(q).strip().strip('"“”').strip() for q in (d.get("quotes") or []) if str(q).strip()][:3]
    return persona_from_fields(str(d.get("summary", "")).strip(), big, sig, quotes)


class PersonaError(Exception):
    """retry: worth trying again later (network, rate limit). Otherwise the same
    lines would fail the same way, so wait for more lines or Read again."""
    def __init__(self, msg: str, retry: bool = False):
        super().__init__(msg)
        self.retry = retry


def claude_persona(name: str, excerpt: str, key: str, n: int = 0, talk_ratio: float | None = None) -> tuple[dict, str]:
    """One codebook read from Claude: it tags lines, score_codes() scores them.
    Returns (built report, model that wrote it)."""
    n = n or len(re.findall(r"(?m)^>> \[\d+\]", excerpt))
    shown_name, name = name, "P"                       # the coders and the summary only ever see "P"
    system = PERSONA_SYSTEM_CODEBOOK.replace("{codebook}", codebook_text())
    chunks = excerpt_chunks(excerpt)

    def tag(job):
        (text, a, b), _coder = job
        data, model = claude_json(system, _codebook_schema(), f"Part of P's calls, oldest first (lines {a} to {b}):\n\n{text}", key)
        got = (data.get("codes") or {})
        return {c: {x for x in (got.get(c) or []) if isinstance(x, int) and a <= x <= b} for c in CODEBOOK}, model

    jobs = [(ch, k) for ch in chunks for k in range(CODERS)]
    runs = run_all_or_none(tag, jobs, workers=6)   # one failed call fails the read: a partial count would skew the scores
    codes, agree, total = {c: [] for c in CODEBOOK}, 0, 0
    by_code = {c: [0, 0] for c in CODEBOOK}        # per code: tags both passes gave, tags either gave
    for i in range(len(chunks)):
        mine = [runs[i * CODERS + k][0] for k in range(CODERS)]
        for c in CODEBOOK:
            both = set.intersection(*(m[c] for m in mine))
            anyone = set.union(*(m[c] for m in mine))
            codes[c] += sorted(both)
            agree += len(both); total += len(anyone)
            by_code[c][0] += len(both); by_code[c][1] += len(anyone)
    agreement = round(agree / total, 2) if total else None     # share of tags every coder gave (1.0: they all agreed)
    model = runs[-1][1] if runs else CLAUDE_MODEL
    lines = {int(m.group(1)): m.group(2) for m in re.finditer(r"(?m)^>> \[(\d+)\] (.*)$", excerpt)}
    # Lines that count: ones that could show anything (3+ words) or got a code; never garbled ones.
    # Otherwise people who say "yeah" and "ok" a lot, or whose speech is transcribed badly, would look like they show less of everything.
    tagged = {x for c, xs in codes.items() if c != "GARBLED" for x in xs}
    garbled = set(codes.get("GARBLED", [])) - tagged
    eligible = sorted(x for x, t in lines.items() if x not in garbled and (len(t.split()) >= 3 or x in tagged))
    sc = score_codes(codes, n, talk_ratio, denom=len(eligible) or n)
    spread = lambda xs: [xs[round(i * (len(xs) - 1) / 2)] for i in range(3)] if len(xs) > 3 else xs   # oldest, middle, newest
    examples = "\n".join(f"{c} ({sc['counts'][c]}): " + " | ".join(lines[x][:80] for x in dict.fromkeys(spread(sc["lines"][c])) if x in lines)
                         for c in sorted(CODEBOOK, key=lambda c: -sc["counts"][c]) if sc["counts"][c])
    scores = ", ".join(f"{k} {f'{v[0]}/3' if v[0] is not None else 'not rated'}" for k, v in sc["signals"].items()) + "; " + \
        ", ".join(f"{dict(PERSONA_BIG5)[k]} {f'{v[0]}/5' if v[0] is not None else 'not rated'}" for k, v in sc["big5"].items())
    try:
        summ, _ = claude_json(PERSONA_SUMMARY_SYSTEM, {"type": "object", "properties": {"summary": {"type": "string"}}, "required": ["summary"], "additionalProperties": False},
                              f"From {sc['n']} lines.\nScores: {scores}\nTagged lines (code, count, latest examples):\n{examples or 'none'}", key)
    except PersonaError as e:                         # the scores stand without the sentence
        print(f"Personality read: summary failed for {name}: {e}", flush=True)
        summ = {}
    summary = str(summ.get("summary", "")).strip()
    if re.search(r"(?i)\b(he|him|his|himself|she|her|hers|herself)\b", summary):
        summary = ""                                  # it guessed a gender: keep the scores, drop the sentence
    summary = re.sub(r"\bP\b", lambda m: shown_name, summary)
    built = persona_from_fields(summary, sc["big5"], sc["signals"], [])
    if built.get("data"):
        built["data"].update(method=READ_METHOD, counts=sc["counts"], rates=sc["rates"], n=sc["n"], confidence=sc["confidence"], agreement=agreement, coders=CODERS,
                             garbled=len(garbled), short=n - len(eligible) - len(garbled), anonymous=True, agreementByCode={c: v for c, v in by_code.items() if v[1]},
                             talkRatio=round(talk_ratio, 2) if talk_ratio is not None else None)
        built["tagged"] = sc["lines"]
    return built, model


def run_all_or_none(fn, jobs: list, workers: int = 6) -> list:
    """fn over every job, in order, a few at a time. The first failure stops the rest:
    calls not started yet are cancelled (each is a paid API call whose result would be
    thrown away) and the error is raised."""
    from concurrent.futures import ThreadPoolExecutor, FIRST_EXCEPTION, wait
    pool = ThreadPoolExecutor(workers)
    try:
        futs = [pool.submit(fn, j) for j in jobs]
        done, _ = wait(futs, return_when=FIRST_EXCEPTION)
        bad = next((f for f in futs if f.done() and not f.cancelled() and f.exception()), None)
        if bad:
            for f in futs:
                f.cancel()
            raise bad.exception()
        return [f.result() for f in futs]
    finally:
        pool.shutdown(wait=True, cancel_futures=True)


def claude_json(system: str, schema: dict, user: str, key: str) -> tuple[dict, str]:
    """One structured answer from Claude. Returns (parsed JSON, model that wrote it)."""
    import anthropic
    client = anthropic.Anthropic(api_key=key, timeout=600, max_retries=3)
    try:
        # Streaming: a long transcript in, and Claude thinks before it answers.
        with client.beta.messages.stream(
                model=CLAUDE_MODEL, max_tokens=16000,
                betas=["server-side-fallback-2026-07-01"], fallbacks="default",   # if the model declines, the API reruns it on a fallback model
                output_config={"effort": "high", "format": {"type": "json_schema", "schema": schema}},
                system=system,
                messages=[{"role": "user", "content": user}]) as stream:
            resp = stream.get_final_message()
    except anthropic.AuthenticationError:
        raise PersonaError("Anthropic refused the API key. Check it in Settings.")
    except anthropic.PermissionDeniedError:
        raise PersonaError("This API key can't use " + CLAUDE_NAME + ".")
    except anthropic.RateLimitError:
        raise PersonaError("Anthropic is rate-limiting this key. Earshot tries again later.", retry=True)
    except anthropic.APIConnectionError:
        raise PersonaError("Couldn't reach Anthropic. Earshot tries again later.", retry=True)
    except anthropic.APIStatusError as e:
        raise PersonaError(f"Anthropic error {e.status_code}: {getattr(e, 'message', '')}"[:300], retry=e.status_code >= 500 or e.status_code in (408, 409, 429))
    if resp.stop_reason == "refusal":
        raise PersonaError("Claude declined to read this person.")
    if resp.stop_reason == "max_tokens":
        raise PersonaError("Claude's answer was cut off.")
    # After a server-side fallback, content holds the declined model's partial answer,
    # a "fallback" block, then the fallback model's answer (which may continue the partial).
    blocks = list(resp.content)
    cut = max((i for i, b in enumerate(blocks) if getattr(b, "type", "") == "fallback"), default=-1)
    text_of = lambda bs: "".join(b.text for b in bs if getattr(b, "type", "") == "text")
    after, before = text_of(blocks[cut + 1:]), text_of(blocks[:max(cut, 0)])
    data = None
    for cand in (after, before + after):
        try:
            data = json.loads(cand)
            break
        except ValueError:
            continue
    if not isinstance(data, dict):
        raise PersonaError("Claude's answer wasn't in the expected form.")
    return data, getattr(resp, "model", CLAUDE_MODEL)


# ---------------------------------------------------------------- codebook reads
# Claude doesn't score people. It only tags each of the person's lines with
# codes from a fixed codebook; fixed rules in code below turn the counts into
# scores, so every read follows the same structure and can be checked.
READ_METHOD = "codebook-6"
RESCORE_FROM = {"codebook-4", "codebook-5"}   # same tagging, older scoring rules: stored tags are scored again on load
CODERS = 2                # each piece is tagged this many times independently; only tags they all agree on count

# code: (what it means, what it is NOT, [(trait, +1/-1), ...])
CODEBOOK = {
    "BRAG": ("Boasts about their own skill, kills, rank, gear or status, or fishes for praise.",
             "Plain reports of what they are doing or got (\"I'm on the left\", \"got one\").", [("self-focus", 1)]),
    "SELF_TURN": ("Takes a topic someone else raised and turns it to themselves, or cuts in with their own story.",
                  "Answering a question about themselves.", [("self-focus", 1)]),
    "DISMISS": ("Brushes off another person's idea, worry or feelings as unimportant, said in earnest.",
                "Disagreeing with a reason; brushing off the game; teasing both sides enjoy (code BANTER).", [("self-focus", 1), ("A", -1)]),
    "PUTDOWN": ("Insults, mocks or belittles someone in the call in a way that reads as meant: visibly contemptuous, or the target objects in the lines around it.",
                "Teasing both sides enjoy (code BANTER); swearing at the game, enemies, NPCs or themselves.", [("antagonism", 1), ("A", -1)]),
    "BLAME": ("Angrily blames a teammate for something going wrong, in earnest.", "Calm feedback; blaming the game; joking blame (code BANTER).", [("antagonism", 1), ("A", -1)]),
    "BANTER": ("Playful teasing that is part of mutual joking.", "Put-downs that read as meant (code PUTDOWN).", []),
    "FLATTER_GAIN": ("Compliments or sweet-talks someone to get something from them.", "Sincere praise (code ENCOURAGE).", [("manipulation", 1)]),
    "GUILT": ("Guilt-trips or pressures someone emotionally to get their way.", "Asking plainly.", [("manipulation", 1)]),
    "DECEIVE": ("Misleads someone in the group on purpose, or says they are doing so.", "Tricking enemies in the game; obvious jokes.", [("manipulation", 1)]),
    "OUTBURST": ("A sudden burst of rage or yelling from frustration.", "Excited cheering; a single swear word.", [("impulsiveness", 1), ("S", -1)]),
    "RASH": ("Acts or decides on the spot without thinking (\"fuck it, I'm going in\"), or blurts something out and walks it back.",
             "Quick callouts.", [("impulsiveness", 1), ("C", -1)]),
    "HELP": ("Offers or gives help: items, heals, revives, rides, covering someone.", "Callouts about enemies.", [("warmth", 1)]),
    "ENCOURAGE": ("Praises, thanks, reassures or encourages someone else.", "Sarcastic praise.", [("warmth", 1)]),
    "ACCOUNTABLE": ("Owns a mistake or apologises to someone.", "Joking apologies.", [("A", 1)]),
    "INCLUDE": ("Checks on how someone is, or makes room for a quieter person.", "Asking where someone is for tactics.", [("warmth", 1), ("A", 1)]),
    "CURIOUS": ("Asks out of interest how something works, suggests a new idea or tactic, or riffs imaginatively.",
                "Routine questions (\"where are you?\").", [("O", 1)]),
    "ROUTINE": ("Rejects trying something new or different (\"just do what we always do\").", "Disagreeing with a reason.", [("O", -1)]),
    "PLAN": ("Organises: sets a plan, tracks objectives or resources, reminds people of tasks.", "Single callouts.", [("C", 1)]),
    "FOLLOW_THROUGH": ("Does what they said they would, or reports finishing a task they took on.", "Things that just happen to them.", [("C", 1)]),
    "CARELESS": ("Forgets, loses track, drops a task, or shrugs off doing it properly.", "Mistakes in play under pressure.", [("C", -1)]),
    "INITIATE": ("Starts a new topic, story or joke for the group; energetic social chatter.", "Callouts and replies.", [("E", 1)]),
    "WITHDRAWN": ("Opts out of the group talk: says they want to be left alone, to go quiet, or not to talk.", "Being busy or away; short answers to tactical questions.", [("E", -1)]),
    "COOPERATE": ("Goes along with others' plans, concedes, compromises, or defers politely.", "Silent compliance (not in lines).", [("A", 1)]),
    "ARGUE": ("Refuses, contradicts stubbornly, or argues heatedly, in earnest.", "A calm disagreement with a reason; mock arguing in fun (code BANTER).", [("A", -1)]),
    "CALM": ("Stays calm or steadies others when things go wrong.", "Plain neutral talk.", [("S", 1)]),
    "LAUGH_OFF": ("Laughs off or shrugs off a setback (dying, losing, a mistake) without getting upset.", "Laughing at someone else.", [("S", 1)]),
    "GARBLED": ("The line is too garbled by the transcription to tell what was meant.", "Short lines that are clear.", []),
    "UPSET": ("Sounds genuinely anxious, distressed or sulky about how things are going for them or the group, or keeps complaining after others have moved on (not an outburst).",
              "Joking complaints; griping in passing about the game, gear, lag, enemies or the map; a one-line reaction to dying, losing or a bad moment; swearing at the game.", [("S", -1)]),
}
SIGNAL_KEYS = ["self-focus", "antagonism", "manipulation", "impulsiveness", "warmth"]
# per-100-line rates for scores 1, 2, 3 (warmth is common in team games, so it needs more)
SIGNAL_CUTS = {"self-focus": (0.5, 2, 5), "antagonism": (0.5, 2, 5), "manipulation": (0.3, 1, 3),
               "impulsiveness": (0.5, 2, 5), "warmth": (1, 3, 6)}   # rates of tags both coders agreed on
SIGNAL_MIN = {1: 1, 2: 2, 3: 3}                # agreed lines needed for each score, whatever the rate (higher floors held back people who talk less)
SIGNAL_MIN_TURNS = 100                         # fewer counted turns than this: signals are "not rated" (no evidence isn't evidence of none)
BIG5_CUTS = (-6, -2, 2, 6)                     # net per 100 lines: below -6 is 1, ... at or above 6 is 5
BIG5_MIN_EVIDENCE, BIG5_EXTREME_EVIDENCE = 3, 8


def codebook_text() -> str:
    out = []
    for code, (yes, no, _) in CODEBOOK.items():
        out.append(f"- {code}: {yes} Not: {no}")
    return "\n".join(out)


PERSONA_SYSTEM_CODEBOOK = """You code transcripts of voice calls among friends who mostly play games together, for a study of how each person comes across. You don't rate anyone; you tag lines, and fixed rules turn the tags into scores.

You get excerpts from one person's calls, oldest first. Names are replaced so you judge only what is said: the person is P, and everyone else is a letter (A, B, C...). P's lines are numbered: ">> [12] text". Lines marked "  ·" are other people speaking just before or just after, for context only: never code them. Use them to read the numbered lines correctly: who is being answered, and whether something is a joke, banter or sarcasm.

The codebook:
{codebook}

Rules:
1. Tag a numbered line with a code only when the line clearly fits the definition, read with its context. When unsure, leave it untagged. Most lines get no code: callouts, small talk and filler stay untagged.
2. A line can have more than one code if it clearly fits each.
3. Swearing alone is not a code. Friends' trash-talk that both sides enjoy is BANTER only, never PUTDOWN, DISMISS, BLAME or ARGUE. Reacting to the game itself (dying, lag, a bad round) is not UPSET or OUTBURST unless it is aimed at people or goes on and on.
4. Transcripts have errors: tag a line GARBLED when you can't tell what was meant, and give it no other code. Judge everyone by the same standard, however they speak or however well the transcript caught them.
5. Every number you list must be one of the numbered lines.

Reply with the codes only: for each code, the numbers of the lines that carry it (an empty list if none)."""

PERSONA_SUMMARY_SYSTEM = """You write one plain sentence, at most 25 words, on how a person comes across in voice calls with friends who play games together. Base it only on the scores and tagged examples you are given; don't add traits they don't show, and don't guess at who they are (age, gender, background). The person is called P: start the sentence with "P". Refer to P only as P or "they", never he or she. This is an impression of their style, not a diagnosis."""


CODE_CHUNK = 120          # numbered lines per tagging call: a long transcript gets the same care per line as a short one


def _codebook_schema() -> dict:
    codes = {c: {"type": "array", "items": {"type": "integer"}} for c in CODEBOOK}
    return {"type": "object", "properties": {"codes": {"type": "object", "properties": codes, "required": list(codes), "additionalProperties": False}},
            "required": ["codes"], "additionalProperties": False}


def excerpt_chunks(text: str, size: int = CODE_CHUNK) -> list[tuple[str, int, int]]:
    """Split a numbered excerpt into pieces of about size numbered lines, each with
    its call header and the context lines that lead into it. Returns (text, first, last)."""
    chunks, cur, header, first, last, tail, full = [], [], None, None, None, [], False
    for line in text.splitlines():
        m = re.match(r">> \[(\d+)\]", line)
        if full and (m or line.startswith("---")):    # close the full piece; the context after its last line goes in both pieces
            chunks.append(("\n".join(cur), first, last))
            cur, full = ([] if line.startswith("---") else ([header] if header else []) + tail), False
        if line.startswith("---"):
            header, tail = line, []
            cur.append(line)
            continue
        if not m:
            cur.append(line)
            tail.append(line)
            continue
        k = int(m.group(1))
        if first is None or not any(re.match(r">> \[", x) for x in cur):
            first = k
        cur.append(line)
        last, tail = k, []
        if k - first + 1 >= size:
            full = True
    if first is not None and any(re.match(r">> \[", x) for x in cur):
        chunks.append(("\n".join(cur), first, last))
    return chunks


SHRINK = 100   # rates are taken over (lines + SHRINK): thin evidence leans toward neutral instead of swinging to extremes


def score_codes(codes: dict, n: int, talk_ratio: float | None = None, denom: int | None = None) -> dict:
    """Fixed rules: tagged line numbers (1..n) -> counts, rates and scores, over denom
    lines that count (default n). Returns {"signals": {key: (score|None, note)},
    "big5": {...}, "counts", "rates", "n", "confidence"}. talk_ratio is only reported."""
    d_ = denom or n
    clean = {}
    for c in CODEBOOK:
        clean[c] = sorted({int(x) for x in (codes.get(c) or []) if isinstance(x, (int, float)) and 1 <= int(x) <= n})
    banter = set(clean["BANTER"])
    for c in ("PUTDOWN", "DISMISS", "BLAME", "ARGUE"):       # tagged as banter too: give the benefit of the doubt
        clean[c] = [x for x in clean[c] if x not in banter]
    counts = {c: len(v) for c, v in clean.items()}
    per = lambda k: 100 * k / (d_ + SHRINK) if d_ else 0.0
    # evidence per trait as sets of lines: a line with two codes for one trait counts once
    pos_l, neg_l = {}, {}
    for c, (_, _, effects) in CODEBOOK.items():
        for trait, sign in effects:
            (pos_l if sign > 0 else neg_l).setdefault(trait, set()).update(clean[c])
    pos = {k: len(v) for k, v in pos_l.items()}
    neg = {k: len(v) for k, v in neg_l.items()}
    signals = {}
    for k in SIGNAL_KEYS:
        cnt = pos.get(k, 0)
        # Signals run from 0 (none), so leaning toward "neutral" would mean leaning toward none:
        # people with fewer lines would look less warm. Plain rates, and no score at all below SIGNAL_MIN_TURNS.
        rate = 100 * cnt / d_ if d_ else 0.0
        if d_ < SIGNAL_MIN_TURNS:
            score = None
        else:
            score = sum(rate >= cut for cut in SIGNAL_CUTS[k])
            while score and cnt < SIGNAL_MIN[score]:      # not enough lines for that score
                score -= 1
        signals[k] = (score, f"{cnt} of {d_} lines")
    big5 = {}
    for k in "OCEAS":
        p, q = pos.get(k, 0), neg.get(k, 0)
        ev = len(pos_l.get(k, set()) | neg_l.get(k, set()))
        net = per(p - q)
        if ev < BIG5_MIN_EVIDENCE:
            score = None
        else:
            score = 1 + sum(net >= cut for cut in BIG5_CUTS)
            if ev < BIG5_EXTREME_EVIDENCE:
                score = min(4, max(2, score))         # 1 or 5 needs more evidence
        # How much someone talks is shown, never scored: it measured talk volume more than Extraversion.
        big5[k] = (score, f"+{p} / -{q} of {d_} lines" + (f", talks {talk_ratio:.1f}x an even share" if k == "E" and talk_ratio is not None else ""))
    conf = "low" if d_ < 100 else "medium" if d_ < 300 else "high"
    return {"signals": signals, "big5": big5, "counts": counts, "rates": {c: round(100 * v / d_, 2) if d_ else 0.0 for c, v in counts.items()},
            "n": d_, "confidence": conf, "lines": clean}


def check_claude_key(key: str) -> str | None:
    """None if Anthropic accepts the key, else why not."""
    import anthropic
    try:
        anthropic.Anthropic(api_key=key, timeout=20, max_retries=1).models.retrieve(CLAUDE_MODEL)
        return None
    except anthropic.AuthenticationError:
        return "Anthropic refused this key."
    except anthropic.PermissionDeniedError:
        return "This key can't use " + CLAUDE_NAME + "."
    except anthropic.NotFoundError:
        return "This key can't see " + CLAUDE_NAME + "."
    except anthropic.APIConnectionError:
        return "Couldn't reach Anthropic to check the key."
    except anthropic.APIStatusError as e:
        return f"Anthropic error {e.status_code}."


def name_finder(hub=None):
    """A regex for every known name (usernames, display names, nicknames, speaker
    names), with who each belongs to: names in the lines can be swapped for labels."""
    owner: dict[str, str] = {}
    pdir = (hub.people_dir if hub else {}) or {}
    skip = voice_only_ids(hub) if hub else set()
    for uid, p in list(pdir.items()):          # list(): voice lists add people from the event loop meanwhile
        if uid in skip:
            continue                  # only seen in a voice channel list: kept out of personality reads
        for nm in [p.get("username")] + list(p.get("usernames") or []) + list(p.get("names") or []) + list(p.get("nicks") or []):
            if nm and len(nm.strip()) >= 3:
                owner.setdefault(nm.strip().lower(), uid)
    for d in all_days():
        for r in day_data(d)[0]:
            sp = (r.get("speaker") or "").strip()
            if len(sp) >= 3 and r.get("user") and not re.fullmatch(r"user-\d{4}", sp):
                owner.setdefault(sp.lower(), r["user"])
    if not owner:
        return None, owner
    pat = re.compile(r"(?<![\w@])@?(" + "|".join(re.escape(n) for n in sorted(owner, key=len, reverse=True)) + r")(?!\w)", re.I)
    return pat, owner


def person_excerpt(uid: str, max_words: int, context: bool, info: dict | None = None, anonymous: bool = False) -> tuple[str, int, int]:
    """Their most recent lines (newest kept first when cutting to max_words), grouped by
    call, oldest first. With context, up to two lines others said just before each of
    theirs, and up to two said just after (how people reacted). Returns (text, their
    lines used, words); info["since"] gets the time of the oldest line used."""
    blocks, used, words = [], 0, 0
    times: list = []                            # time of each of their lines, oldest first, to find where the cut lands
    # Anonymous: the person is P, everyone else a letter, in the speaker labels and inside what was said
    labels: dict = {}
    pat, owner = name_finder(PERSONA_BOOK.hub if PERSONA_BOOK else None) if anonymous else (None, {})
    _ALPH = "ABCDEFGHIJKLMNOQRSTUVWXYZ"
    def label(key: str) -> str:
        if key == uid:
            return "P"
        if key not in labels:
            k = len(labels)
            labels[key] = _ALPH[k % 25] + (str(k // 25 + 1) if k >= 25 else "")
        return labels[key]
    def scrub(text: str) -> str:
        return pat.sub(lambda m: label(owner.get(m.group(1).lower(), m.group(1).lower())), text) if pat else text
    def who(o) -> str:
        return label(o.get("user") or (o.get("speaker") or "someone")) if anonymous else (o.get("speaker") or "someone")
    for d in sorted(all_days(), reverse=True):
        stamps: dict = {}
        recs, calls = day_data(d)
        recs = [r for r in recs if r.get("text") and not r.get("bg")]
        recs.sort(key=lambda r: r["t"])
        idx = [i for i, r in enumerate(recs) if r.get("user") == uid]
        if not idx:
            continue
        day_blocks, cur_call, cur = [], object(), []
        same_ch = lambda a, b: not a.get("ch") or not b.get("ch") or a["ch"] == b["ch"]
        # A run of lines they said back to back (under 1.5 s apart, nobody in between) is one turn,
        # so people whose speech gets cut into many short lines don't count more often than others.
        groups: list[list[int]] = []
        for i in idx:
            r = recs[i]
            if groups:
                g = groups[-1]; last = recs[g[-1]]
                between = any(recs[j].get("user") != uid and same_ch(r, recs[j]) for j in range(g[-1] + 1, i))
                w = sum(len(recs[j]["text"].split()) for j in g) + len(r["text"].split())
                if not between and same_ch(r, last) and r["t"] - last.get("end", last["t"]) < 1500 and w <= 60 and r["t"] - recs[g[0]]["t"] <= 30000:
                    g.append(i)
                    continue
            groups.append([i])
        for g in groups:
            i = g[0]
            r = recs[i]
            r_last = recs[g[-1]]
            turn_text = " ".join(recs[j]["text"].strip() for j in g)
            call = next((c for c in calls if c["start"] <= r["t"] <= c["end"] and same_ch(r, c)), None)
            cid = call and call.get("id")
            if cid != cur_call:
                if cur:
                    day_blocks.append(cur)
                where = " · ".join(x for x in ((call or {}).get("chName"), (call or {}).get("guildName")) if x)
                cur, cur_call = [f"--- call on {d}" + (f" in {where}" if where and not anonymous else "") + " ---"], cid
            if context:
                before = [recs[j] for j in range(max(0, i - 40), i) if recs[j].get("user") != uid and same_ch(r, recs[j])
                          and r["t"] - recs[j].get("end", recs[j]["t"]) < 20000][-2:]
                for o in before:
                    if not any(scrub(o["text"].strip()) in line for line in cur[-3:]):
                        cur.append(f"  · {who(o)}: {scrub(o['text'].strip())}")
            cur.append(">> " + scrub(turn_text))
            stamps[len(cur) - 1 + sum(len(b) for b in day_blocks), d] = r["t"]
            used += 1
            words += len(turn_text.split())
            if context:
                after = []
                for j in range(g[-1] + 1, min(len(recs), g[-1] + 40)):
                    o = recs[j]
                    if o.get("user") == uid or o["t"] - r_last.get("end", r_last["t"]) > 15000 or len(after) == 2:
                        break
                    if same_ch(r_last, o):
                        after.append(o)
                for o in after:
                    cur.append(f"  · {who(o)}: {scrub(o['text'].strip())}")
        if cur:
            day_blocks.append(cur)
        blocks = day_blocks + blocks            # this day goes before the later ones already gathered
        times = [t for _, t in sorted(stamps.items())] + times
        if words >= max_words:
            break
    flat = [line for b in blocks for line in b]
    # cut from the oldest end to the word budget
    total, keep = 0, []
    for line in reversed(flat):
        total += len(line.split())
        if total > max_words * (2 if context else 1):
            break
        keep.append(line)
    keep.reverse()
    while keep and not keep[0].startswith(("---", ">>")):
        keep.pop(0)
    mine = [line for line in keep if line.startswith(">> ")]
    if info is not None and mine:
        info["since"] = times[len(times) - len(mine)] if len(times) >= len(mine) else 0
    return "\n".join(keep), len(mine), sum(len(line.split()) - 1 for line in mine)


def study_path() -> Path:
    return TRANSCRIPTS.parent / "study.json"


def load_study() -> dict:
    d = read_saved(study_path())
    if study_path() in HELD:                         # (sync would tell the other computer every score was removed)
        raise held(study_path())
    return d


def study_data(hub, book) -> dict:
    """For the Study view: everyone with a read, their scores per read, and any test scores entered."""
    people = {p["id"]: p for p in people_summary(hub)}
    out = []
    items = []
    if book:
        with book.lock:
            items = [(u, {"reads": list(v.get("reads", []))}) for u, v in book.data.items()]
    for uid, v in items:
        p = people.get(uid) or {}
        reads = []
        for r in v.get("reads", []):
            d = r.get("data") or {}
            reads.append({"at": r["at"], "lines": r.get("lines"), "used": r.get("used"), "model": r.get("model"),
                          "method": r.get("method") or d.get("method") or "freeform", "confidence": d.get("confidence"), "agreement": d.get("agreement"),
                          "n": d.get("n"), "garbled": d.get("garbled"), "short": d.get("short"),
                          "big5": {x["key"]: x["score"] for x in d.get("big5", [])},
                          "signals": {x["key"]: x["score"] for x in d.get("signals", [])}})
        if reads:
            out.append({"id": uid, "name": p.get("name") or reads and v["reads"][-1].get("name") or uid,
                        "lines": p.get("lines", 0), "words": p.get("words", 0), "reads": reads})
    out.sort(key=lambda x: -x["lines"])
    pooled: dict = {}                              # per code, over everyone's latest current read: [tags both passes gave, tags either gave]
    for uid, v in items:
        cur = [r for r in v["reads"] if (r.get("method") or (r.get("data") or {}).get("method")) == READ_METHOD]
        for c, (b, a) in ((cur[-1].get("data") or {}).get("agreementByCode") or {}).items() if cur else []:
            pooled.setdefault(c, [0, 0]); pooled[c][0] += b; pooled[c][1] += a
    tests_err = None
    try:
        tests = load_study().get("tests", {})
    except OSError as e:
        tests, tests_err = {}, str(e)
    return {"people": out, "tests": tests, **({"testsError": tests_err} if tests_err else {}), "method": READ_METHOD, "agreeByCode": pooled,
            "codebook": {k: {"yes": y, "no": n, "effects": e} for k, (y, n, e) in CODEBOOK.items()},
            "rules": {"chunk": CODE_CHUNK, "coders": CODERS, "first": PERSONA_FIRST, "every": PERSONA_EVERY}}


STUDY_LOCK = threading.Lock()         # a sync puts the test scores together on another thread


@in_changing
def save_test(uid: str, params: dict) -> dict:
    with STUDY_LOCK:
        return _save_test(uid, params)


def _save_test(uid: str, params: dict) -> dict:
    st = load_study()
    tests = st.setdefault("tests", {})
    cleared = st.setdefault("cleared", {})               # for sync: a clear beats an older entry from the other machine
    if params.get("clear") == "1":
        tests.pop(uid, None)
        cleared[uid] = int(time.time() * 1000)
    else:
        cleared.pop(uid, None)
        t = {}
        for k in "OCEAS":
            try:
                x = float(params.get(k, ""))
            except ValueError:
                return {"error": "Enter a score from 1 to 5 for each trait."}
            if not 1 <= x <= 5:
                return {"error": "Scores go from 1 to 5."}
            t[k] = round(x, 2)
        t["instrument"] = params.get("instrument", "")[:40]
        t["at"] = int(time.time() * 1000)
        tests[uid] = t
    tmp = study_path().with_suffix(".json.tmp")
    tmp.write_text(json.dumps(st, indent=1), encoding="utf-8")
    swap_in(tmp, study_path())
    return {"ok": True, "tests": tests}


# ---------------------------------------------------------------- insights (Study: patterns in what was said)
STOPWORDS = set("""a about above after again against all am an and any are aren't as at be because been before being below between both
but by can can't cannot could couldn't did didn't do does doesn't doing don't down during each few for from further had hadn't has hasn't
have haven't having he he'd he'll he's her here here's hers herself him himself his how how's i i'd i'll i'm i've if in into is isn't it
it's its itself let's me more most mustn't my myself no nor not of off on once only or other ought our ours ourselves out over own same
shan't she she'd she'll she's should shouldn't so some such than that that's the their theirs them themselves then there there's these
they they'd they'll they're they've this those through to too under until up very was wasn't we we'd we'll we're we've were weren't what
what's when when's where where's which while who who's whom why why's with won't would wouldn't you you'd you'll you're you've your yours
yourself yourselves oh yeah yes yep yup nah okay ok like just um uh uhh hmm mm so well right gonna gotta wanna got get go going really
know think mean thing things one two also even still now then there's thats im dont its cant wont didnt doesnt isnt ive youre theyre
whats lets that'd ain't kinda sorta actually literally maybe let see say said come came back way thank thanks hey hi hello bye
will can't i'ma y'all""".split())
SWEARS = re.compile(r"^(fuck\w*|motherfuck\w*|shit\w*|bullshit|damn\w*|goddamn\w*|bitch\w*|ass|asshole\w*|dumbass|crap|dick\w*|bastard\w*|cunt\w*|piss\w*|wtf|bruh)$")
WORD_RE = re.compile(r"[a-z0-9]+(?:'[a-z]+)?")
SELF_WORDS = {"i", "i'm", "i've", "i'll", "i'd", "me", "my", "mine", "myself"}
GROUP_WORDS = {"we", "we're", "we've", "we'll", "we'd", "us", "our", "ours", "ourselves", "let's"}
REPLY_GAP_MS = 3000          # a line within 3 s of someone else's counts as a reply to them
TURN_GAP_MS = 2500           # lines by the same person this close together are one turn
_insights_cache: dict = {}


def _words(text: str) -> list[str]:
    return WORD_RE.findall(text.lower().replace("’", "'"))


def _mattr(tokens: list[str], w: int = 100) -> float | None:
    """Word variety: the share of different words in each run of 100, averaged (fair across people who say more or less)."""
    if len(tokens) < 500:
        return None
    vals = [len(set(tokens[i:i + w])) / w for i in range(0, len(tokens) - w + 1, 50)]
    return round(100 * sum(vals) / len(vals), 1)


def _log_odds(a: dict, b: dict, prior: dict, a0: float = 1000.0, min_a: int = 5, top: int = 8) -> list:
    """Words one person says far more than everyone else (weighted log-odds with a prior from all talk)."""
    import math
    A, B, N = sum(a.values()), sum(b.values()), sum(prior.values()) or 1
    out = []
    for w, x in a.items():
        if x < min_a or w in STOPWORDS or len(w) < 3 or w.isdigit():
            continue
        al = a0 * prior.get(w, 0) / N + 0.01
        y = b.get(w, 0)
        denom_a, denom_b = A + a0 - x - al, B + a0 - y - al
        if denom_a <= 0 or denom_b <= 0:
            continue
        d = math.log((x + al) / denom_a) - math.log((y + al) / denom_b)
        z = d / math.sqrt(1 / (x + al) + 1 / (y + al))
        if z > 2:
            out.append((w, round(z, 1), x))
    out.sort(key=lambda t: -t[1])
    return [{"w": w, "z": z, "n": n} for w, z, n in out[:top]]


def insights(hub, srv: str = "", period: str = "all") -> dict:
    """Patterns over every transcript (or one server, or a recent stretch): when people talk, what they say,
    who answers whom. Worked out from the lines alone; no model is involved."""
    import math
    days = sorted(all_days())
    stamp = (tuple((d, len(day_data(d)[0])) for d in days), srv, period)
    hit = _insights_cache.get("k")
    if hit and hit[0] == stamp and time.time() - hit[1] < 120:
        return hit[2]
    now_ms = int(time.time() * 1000)
    since = {"7d": now_ms - 7 * 86_400_000, "24h": now_ms - 86_400_000}.get(period, 0)
    servers: dict = {}
    recs_all = []                                  # (rec, call) in scope, oldest first
    qa: dict = {}
    for d in days:
        recs, calls = day_data(d)
        if recs and recs[-1]["t"] < since:
            continue
        try:
            qa.update(json.loads((TRANSCRIPTS / f"{d}.qa.json").read_text(encoding="utf-8")))
        except Exception:
            pass
        for r in recs:
            if r.get("bg") or not r.get("text") or r["t"] < since:
                continue
            call = next((c for c in calls if c["start"] <= r["t"] <= c["end"] and (not r.get("ch") or not c.get("ch") or r["ch"] == c["ch"])), None)
            sk = srv_key(r if r.get("guild") or r.get("guildName") else (call or {}))
            servers.setdefault(sk, r.get("guildName") or (call or {}).get("guildName") or ("Private calls" if sk == "dm" else "Unknown server"))
            if srv and sk != srv:
                continue
            recs_all.append((r, call))
    by_id = {r.get("id"): r for r, _ in recs_all if r.get("id")}
    who = lambda r: r.get("user") or ("n:" + r.get("speaker", "?"))

    P: dict = {}                                   # per person
    words_all: dict = {}
    grams_all: dict = {}
    gram_people: dict = {}
    hours = [0] * 24
    heat: dict = {}                                # day -> [24] lines
    per_day: dict = {}
    chans: dict = {}
    pairs: dict = {}
    last_by_ch: dict = {}
    turn_by_ch: dict = {}
    longest = None
    minute: dict = {}
    call_ids = set()
    first_t = recs_all[0][0]["t"] if recs_all else None
    last_t = recs_all[-1][0]["t"] if recs_all else None
    split_t = now_ms - 86_400_000 if last_t and last_t >= now_ms - 86_400_000 and period != "24h" else None   # 'new' means the real last 24 hours
    recent_words: dict = {}
    early_words: dict = {}

    def person(r):
        k = who(r)
        p = P.get(k)
        if not p:
            p = P[k] = {"id": k, "name": r.get("speaker") or k, "lines": 0, "words": 0, "secs": 0.0, "q": 0, "swears": 0, "self": 0, "group": 0,
                        "hours": [0] * 24, "tok": [], "counts": {}, "grams": {}, "over": 0, "overBy": 0, "replyTo": {}, "asked": 0, "askedAnswered": 0,
                        "answered": 0, "calls": set(), "turns": 0}
        p["name"] = r.get("speaker") or p["name"]
        return p

    for r, call in recs_all:
        toks = _words(r["text"])
        if len(toks) >= 30 and len(set(toks)) < 0.25 * len(toks):   # the transcriber stuck in a loop ("I was in a… I was in a…"): not real talk
            continue
        p = person(r)
        tl = dt.datetime.fromtimestamp(r["t"] / 1000)
        day = tl.date().isoformat()
        p["lines"] += 1; p["words"] += len(toks); p["secs"] += max(0, r.get("end", r["t"]) - r["t"]) / 1000
        p["hours"][tl.hour] += 1; hours[tl.hour] += 1
        heat.setdefault(day, [0] * 24)[tl.hour] += 1
        pd = per_day.setdefault(day, {"lines": 0, "words": 0, "people": set()})
        pd["lines"] += 1; pd["words"] += len(toks); pd["people"].add(who(r))
        if r["text"].rstrip().endswith("?"):
            p["q"] += 1
        for t in toks:
            if SWEARS.match(t):
                p["swears"] += 1
            if t in SELF_WORDS:
                p["self"] += 1
            elif t in GROUP_WORDS:
                p["group"] += 1
            words_all[t] = words_all.get(t, 0) + 1
            p["counts"][t] = p["counts"].get(t, 0) + 1
            if split_t is not None:
                bucket = recent_words if r["t"] >= split_t else early_words
                bucket[t] = bucket.get(t, 0) + 1
        p["tok"].extend(toks)
        for n in (2, 3):
            for i in range(len(toks) - n + 1):
                g = toks[i:i + n]
                if all(x in STOPWORDS for x in g) or len(set(g)) < n or (n == 3 and g[0] == g[2]):
                    continue
                g = " ".join(g)
                grams_all[g] = grams_all.get(g, 0) + 1
                p["grams"][g] = p["grams"].get(g, 0) + 1
        mk = r["t"] // 60000
        minute[mk] = minute.get(mk, 0) + 1
        chk = ch_key(r if r.get("ch") else (call or {}))
        c = chans.setdefault(chk, {"name": r.get("chName") or (call or {}).get("chName") or "?", "server": r.get("guildName") or (call or {}).get("guildName") or "",
                                   "lines": 0, "words": 0, "people": {}, "calls": set(), "hours": [0] * 24})
        c["lines"] += 1; c["words"] += len(toks); c["people"][who(r)] = c["people"].get(who(r), 0) + 1; c["hours"][tl.hour] += 1
        if call:
            c["calls"].add(call["id"]); p["calls"].add(call["id"]); call_ids.add(call["id"])
        # replies and talking over: the line before this one in the same channel
        prev = last_by_ch.get(chk)
        if prev and who(prev) != who(r):
            if r["t"] - prev.get("end", prev["t"]) < REPLY_GAP_MS:
                kk = (who(prev), who(r))
                pairs[kk] = pairs.get(kk, 0) + 1
                p["replyTo"][who(prev)] = p["replyTo"].get(who(prev), 0) + 1
            if r["t"] < prev.get("end", prev["t"]) - 1500 and r["t"] - prev["t"] > 1000:   # started well before they'd finished
                p["over"] += 1; person(prev)["overBy"] += 1
        if not prev or prev.get("end", prev["t"]) <= r.get("end", r["t"]):
            last_by_ch[chk] = r
        # turns: back-to-back lines by one person
        tu = turn_by_ch.get(chk)
        if tu and tu["who"] == who(r) and r["t"] - tu["end"] < TURN_GAP_MS:
            tu["words"] += len(toks); tu["end"] = r.get("end", r["t"]); tu["lines"] += 1
            tu["text"] = (tu["text"] + " " + r["text"])[:600]
        else:
            if tu and (not longest or tu["words"] > longest["words"]):
                longest = dict(tu)
            turn_by_ch[chk] = tu = {"who": who(r), "name": r.get("speaker"), "words": len(toks), "t": r["t"], "end": r.get("end", r["t"]), "lines": 1,
                                    "text": r["text"], "call": call and call["id"], "ch": chk}
            p["turns"] += 1
    for tu in turn_by_ch.values():
        if not longest or tu["words"] > longest["words"]:
            longest = dict(tu)

    # questions: the answer finder's verdicts (real question? which line answered it?)
    q_total = q_answered = 0
    waits = []
    for r, _ in recs_all:
        v = qa.get(r.get("id") or "")
        if not v or not v.get("real"):
            continue
        p = P.get(who(r))
        if p is None:                              # a line left out above (the transcriber looping)
            continue
        p["asked"] += 1; q_total += 1
        a = by_id.get(v.get("answer"))
        if a:
            q_answered += 1; p["askedAnswered"] += 1
            if who(a) in P:
                P[who(a)]["answered"] += 1
            waits.append(max(0, a["t"] - r.get("end", r["t"])) / 1000)
    waits.sort()

    ranked = sorted(P.values(), key=lambda p: -p["lines"])
    tot_secs = sum(p["secs"] for p in ranked) or 1
    people_out = []
    for p in ranked[:40]:
        if p["lines"] < 30:
            continue
        rest = {w: words_all[w] - p["counts"].get(w, 0) for w in p["counts"]}
        rest_full = dict(words_all); rest_full.update(rest)
        sig = _log_odds(p["counts"], rest_full, words_all)
        own = [(g, n) for g, n in p["grams"].items() if n >= 4 and n >= 0.5 * grams_all[g]]
        own.sort(key=lambda t: -t[1])
        top_reply = max(p["replyTo"].items(), key=lambda kv: kv[1]) if p["replyTo"] else None
        people_out.append({"id": p["id"], "name": p["name"], "lines": p["lines"], "words": p["words"], "secs": round(p["secs"]),
                           "share": round(100 * p["secs"] / tot_secs, 1), "wpl": round(p["words"] / p["lines"], 1),
                           "wordsPerTurn": round(p["words"] / max(1, p["turns"]), 1),
                           "qRate": round(100 * p["q"] / p["lines"], 1), "swearRate": round(100 * p["swears"] / p["lines"], 1),
                           "selfShare": round(100 * p["self"] / (p["self"] + p["group"]), 0) if p["self"] + p["group"] >= 20 else None,
                           "variety": _mattr(p["tok"]), "peakHour": max(range(24), key=lambda h: p["hours"][h]), "hours": p["hours"],
                           "over": p["over"], "overRate": round(100 * p["over"] / p["lines"], 1), "overBy": p["overBy"],
                           "asked": p["asked"], "askedAnswered": p["askedAnswered"], "answered": p["answered"], "calls": len(p["calls"]),
                           "signature": sig, "phrases": [{"g": g, "n": n} for g, n in own[:5]],
                           "topReply": top_reply and {"id": top_reply[0], "name": P[top_reply[0]]["name"], "n": top_reply[1]}})

    def top_counts(d, n, ok=lambda w: True):
        return [{"w": w, "n": c} for w, c in sorted(d.items(), key=lambda kv: -kv[1]) if ok(w)][:n]
    content = lambda w: w not in STOPWORDS and len(w) > 2 and not w.isdigit()
    rising = []
    if split_t is not None and early_words and recent_words:
        R, E = sum(recent_words.values()) or 1, sum(early_words.values()) or 1
        for w, x in recent_words.items():
            if x < 12 or not content(w):
                continue
            y = early_words.get(w, 0)
            ratio = (x / R) / ((y + 1) / E)
            if ratio >= 3:
                rising.append({"w": w, "now": x, "before": y, "x": round(ratio, 1)})
        rising.sort(key=lambda t: -t["x"] * math.log(t["now"]))
    pair_out = []
    seen = set()
    for (a, b), n in sorted(pairs.items(), key=lambda kv: -(kv[1] + pairs.get((kv[0][1], kv[0][0]), 0))):
        if (b, a) in seen or a not in P or b not in P:
            continue
        seen.add((a, b))
        pair_out.append({"a": a, "aName": P[a]["name"], "b": b, "bName": P[b]["name"], "ab": n, "ba": pairs.get((b, a), 0)})
        if len(pair_out) >= 15:
            break
    chan_out = sorted(({"key": k, "name": c["name"], "server": c["server"], "lines": c["lines"], "words": c["words"], "calls": len(c["calls"]),
                        "people": len(c["people"]), "peakHour": max(range(24), key=lambda h: c["hours"][h]),
                        "top": [{"id": w, "name": P[w]["name"], "share": round(100 * n / c["lines"])} for w, n in sorted(c["people"].items(), key=lambda kv: -kv[1])[:3]]}
                       for k, c in chans.items()), key=lambda c: -c["lines"])
    busiest = max(minute.items(), key=lambda kv: kv[1]) if minute else None
    vocab = sum(1 for w, c in words_all.items() if not w.isdigit())
    out = {
        "period": period, "srv": srv, "servers": [{"key": k, "name": v} for k, v in sorted(servers.items(), key=lambda kv: kv[1].lower())],
        "from": first_t, "to": last_t, "split": split_t,
        "totals": {"lines": sum(p["lines"] for p in P.values()), "words": sum(words_all.values()), "people": len(P), "calls": len(call_ids), "channels": len(chans),
                   "hours": round(tot_secs / 3600, 1), "vocab": vocab, "swears": sum(p["swears"] for p in P.values()),
                   "questions": q_total, "answered": q_answered, "waitMedian": waits[len(waits) // 2] if waits else None},
        "hours": hours, "heat": [{"day": d, "h": v} for d, v in sorted(heat.items())],
        "days": [{"day": d, "lines": v["lines"], "words": v["words"], "people": len(v["people"])} for d, v in sorted(per_day.items())],
        "words": top_counts(words_all, 60, content),
        "phrases": top_counts({g: n for g, n in grams_all.items() if len(g.split()) == 2}, 30, lambda g: grams_all[g] >= 5),
        "phrases3": top_counts({g: n for g, n in grams_all.items() if len(g.split()) == 3}, 30, lambda g: grams_all[g] >= 4),
        "swearWords": top_counts({w: c for w, c in words_all.items() if SWEARS.match(w)}, 8),
        "rising": rising[:20], "people": people_out, "pairs": pair_out, "channels": chan_out[:20],
        "longest": longest and {k: longest[k] for k in ("who", "name", "words", "t", "end", "lines", "text", "call")},
        "busiest": busiest and {"t": busiest[0] * 60000, "lines": busiest[1]},
    }
    _insights_cache["k"] = (stamp, time.time(), out)
    return out


STATUS_LOG_MAX = 50 * 1024 * 1024     # status.log is moved to status.log.1 past this
STATUS_LOG_EVERY = 60                 # an unchanged status is written at most this often (seconds) per account
STATUS_LOG_SKIP = {"lobby", "names", "nameVia", "accounts", "unnamedRows"}   # big and repeated every 5 s: kept in memory, not on disk


def log_status(conn: dict, s: dict, paused) -> None:
    """Append a hook status to status.log (diagnostics only; nothing reads it back). Only what changed,
    or once a minute, without the name maps, and rotated, so it stays a few MB instead of GBs a day."""
    rec = {k: v for k, v in s.items() if k not in STATUS_LOG_SKIP}
    rec["paused"] = paused
    if isinstance(s.get("names"), dict):
        rec["nNames"] = len(s["names"])
    lob = s.get("lobby")
    if isinstance(lob, dict):
        g = lob.get("guilds")
        rec["lobby"] = {"guilds": len(g) if isinstance(g, (list, dict)) else g, "ms": lob.get("ms"), "dropped": lob.get("dropped"), "capped": lob.get("capped")}
    sig = json.dumps({k: v for k, v in rec.items() if k not in ("t", "ms", "frames", "chunks", "audioSec", "silent", "heardAgo", "loudMax", "dupDropped", "lobby")}, sort_keys=True, default=str)
    now = time.time()
    if sig == conn.get("logSig") and now - conn.get("logAt", 0) < STATUS_LOG_EVERY:
        return
    conn["logSig"], conn["logAt"] = sig, now
    path = TRANSCRIPTS.parent / "status.log"
    try:                                      # rotating can fail on Windows while something has the file open: log anyway
        if path.exists() and path.stat().st_size > STATUS_LOG_MAX:
            os.replace(path, path.with_name("status.log.1"))
    except OSError:
        pass
    try:
        with path.open("a", encoding="utf-8") as f:
            f.write(json.dumps({"t": dt.datetime.now().isoformat(timespec="seconds"), **rec}, default=str) + "\n")
    except OSError as e:
        print("status.log:", e, flush=True)


def number_excerpt(text: str) -> tuple[str, int]:
    """'>> text' -> '>> [1] text', counting up; returns (text, numbered lines)."""
    n, out = 0, []
    for line in text.splitlines():
        if line.startswith(">> "):
            n += 1
            line = f">> [{n}] " + line[3:]
        out.append(line)
    return "\n".join(out), n


def talk_ratio(uid: str, since: int = 0) -> float | None:
    """Their words in the calls they spoke in (from since on), against an even share
    (all words / speakers). Calls where they said nothing can't count: there is no record of who was there."""
    mine = even = 0.0
    since_day = dt.datetime.fromtimestamp(since / 1000).strftime("%Y-%m-%d") if since else ""
    for d in all_days():
        if d < since_day:
            continue
        recs, calls = day_data(d)
        recs = [r for r in recs if r.get("text") and not r.get("bg")]
        for c in calls:
            if c["end"] < since:
                continue
            inn = [r for r in recs if c["start"] <= r["t"] <= c["end"] and (not r.get("ch") or not c.get("ch") or r["ch"] == c["ch"])]
            who = {r.get("user") or r.get("speaker") for r in inn}
            w = lambda r: len(r["text"].split())
            k = sum(w(r) for r in inn if r.get("user") == uid)
            if k and len(who) >= 2:
                mine += k
                even += sum(w(r) for r in inn) / len(who)
    return mine / even if even else None


PERSONA_BOOK: "PersonaBook | None" = None


class PersonaBook:
    def __init__(self, hub, reader: "PersonalityReader"):
        self.hub, self.reader = hub, reader
        self.file = TRANSCRIPTS.parent / "personas.json"
        self.lock = threading.Lock()
        self.data: dict = {}
        def join(d):
            forgets = [f for e in sync_deletions() for f in e.get("forgets") or []]        # (lines deleted meanwhile: not the reads made from them)
            for u, b in d.items():
                try:
                    b = sync.merge_personas({}, {u: b}, forgets)[0][u]
                    here = self.data.setdefault(u, b)
                    if here is not b:                      # (added to in place: a read can be going on)
                        ats = {r.get("at") for r in here.setdefault("reads", [])}
                        here["reads"][:0] = [r for r in b["reads"] if r.get("at") not in ats]
                except (TypeError, ValueError, AttributeError, KeyError):
                    pass
        self.data.update({u: b for u, b in read_kept(self.file, join, self._save_held).items() if isinstance(b, dict)})
        if self._rescore():
            self._save()
        self.queue: list[str] = []            # asked for now (opened with no read yet, or Read again)
        self.status: dict[str, dict] = {}     # uid -> {"state": "queued"|"reading", "model", "since"}
        self.errors: dict[str, dict] = {}     # uid -> {"at", "msg", "retry", "n", "lines"}
        self.wake = threading.Event()
        threading.Thread(target=self._loop, daemon=True).start()

    def _rescore(self) -> int:
        """Reads tagged the current way but scored by older rules get scored again from
        their stored tags (no new calls; the summary sentence is kept)."""
        n_done = 0
        for book in self.data.values():
            for rec in book.get("reads", []):
                if rec.get("method") not in RESCORE_FROM or not rec.get("tagged"):
                    continue
                d = rec.get("data") or {}
                sc = score_codes(rec["tagged"], rec.get("used") or 0, d.get("talkRatio"), denom=d.get("n"))
                built = persona_from_fields(d.get("summary") or "", sc["big5"], sc["signals"], [])
                if not built.get("data"):
                    continue
                keep = {k: v for k, v in d.items() if k not in built["data"]}
                rec["data"] = {**keep, **built["data"], "counts": sc["counts"], "rates": sc["rates"],
                               "confidence": sc["confidence"], "method": READ_METHOD, "rescoredFrom": rec["method"]}
                rec["text"], rec["method"] = built["text"], READ_METHOD
                n_done += 1
        if n_done:
            print(f"Personality reads: {n_done} scored again with the {READ_METHOD} rules", flush=True)
        return n_done

    def _save_held(self):
        with self.lock:
            self._save()

    def _save(self):
        settle(self.file)
        tmp = self.file.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(self.data, ensure_ascii=False), encoding="utf-8")
        swap_in(tmp, self.file)

    def _person(self, uid: str) -> dict | None:
        return next((p for p in people_summary(self.hub) if p["id"] == uid), None)

    def view(self, uid: str) -> dict:
        p = self._person(uid) or {}
        with self.lock:
            reads = list((self.data.get(uid) or {}).get("reads", []))
            st = dict(self.status[uid]) if uid in self.status else None
            err = self.errors.get(uid)
            err = err and (err["at"], err["msg"])
        lines = p.get("lines", 0)
        nxt = (reads[-1]["lines"] + PERSONA_EVERY) if reads else PERSONA_FIRST
        return {"user": uid, "name": p.get("name"), "lines": lines, "next": nxt, "first": PERSONA_FIRST, "every": PERSONA_EVERY,
                "state": st and st["state"], "working_model": st and st.get("model"),
                "error": err[1] if err and (not reads or err[0] > reads[-1]["at"] / 1000) else None,
                "engine": persona_engine(), "reads": reads}

    def ask(self, uid: str, force: bool = False) -> dict:
        """Opened in the dashboard: queue a read if there is none yet (or Read again)."""
        if not current_settings()["personality"]:
            return {"error": "Personality reads are turned off in Settings."}
        p = self._person(uid)
        if not p:
            return {"error": "Nothing recorded for this person yet."}
        if force and p["lines"] < 4:
            return {"error": "Not enough to go on yet."}
        with self.lock:
            reads = (self.data.get(uid) or {}).get("reads", [])
            due = (not reads and p["lines"] >= PERSONA_FIRST) or (reads and p["lines"] - reads[-1]["lines"] >= PERSONA_EVERY)
            if due and not force and self._held(uid, p["lines"]):
                due = False                           # failed recently: the loop tries again when the wait is over
            if (force or due) and uid not in self.status:
                self.errors.pop(uid, None)
                self.queue.append(uid)
                self.status[uid] = {"state": "queued", "since": time.time()}
                self.wake.set()
        return self.view(uid)

    def _due(self) -> str | None:
        recent = (time.time() - PERSONA_RECENT_DAYS * 86400) * 1000
        summary = people_summary(self.hub)
        with self.lock:
            best = None
            for p in summary:
                uid = p["id"]
                if p["last"] < recent or uid in self.status:
                    continue
                if self._held(uid, p["lines"]):
                    continue
                reads = (self.data.get(uid) or {}).get("reads", [])
                if (not reads and p["lines"] >= PERSONA_FIRST) or (reads and p["lines"] - reads[-1]["lines"] >= PERSONA_EVERY):
                    if not best or p["last"] > best["last"]:
                        best = p
            return best and best["id"]

    def _held(self, uid: str, lines: int) -> bool:
        """After a failure: a network-type error waits 30 min, doubling each time (at most
        8 h); a refusal or bad answer waits for 100 more lines (or Read again)."""
        err = self.errors.get(uid)
        if not err:
            return False
        if err["retry"]:
            return time.time() - err["at"] < min(1800 * 2 ** (err["n"] - 1), 8 * 3600)
        return lines - err["lines"] < 100

    def _fail(self, uid: str, msg: str, retry: bool):
        p = self._person(uid) or {}
        with self.lock:
            old = self.errors.get(uid) or {}
            self.errors[uid] = {"at": time.time(), "msg": msg, "retry": retry, "n": old.get("n", 0) + 1, "lines": p.get("lines", 0)}

    def forget_windows(self, wins: dict):
        """{uid: [(from ms, until ms)]}: drop reads made inside those spans (a deletion on the other computer)."""
        with self.lock:
            changed = False
            fa = self.__dict__.setdefault("forgot_at", {})
            for uid in wins:
                fa[uid] = time.time()
            for uid, spans in wins.items():
                book = self.data.get(uid)
                if not book:
                    continue
                keep = [r for r in book["reads"] if not any(a <= r["at"] <= b for a, b in spans)]
                if len(keep) != len(book["reads"]):
                    book["reads"] = keep; changed = True
                if not keep:
                    self.data.pop(uid, None)
            if changed:
                self._save()

    def forget(self, touched: dict):
        """Lines were deleted: drop reads that may have used them ({uid: earliest deleted t})."""
        with self.lock:
            changed = False
            fa = self.__dict__.setdefault("forgot_at", {})
            for uid in touched:
                fa[uid] = time.time()           # a read still running from before now used them too
            for uid, t in touched.items():
                book = self.data.get(uid)
                if not book:
                    continue
                keep = [r for r in book["reads"] if r["at"] < t]
                if len(keep) != len(book["reads"]):
                    book["reads"] = keep; changed = True
                if not keep:
                    self.data.pop(uid, None)
            if changed:
                self._save()

    def _loop(self):
        time.sleep(20)
        while True:
            self.wake.wait(60)
            self.wake.clear()
            try:
                self._work()
            except Exception as e:               # (a day file that can't be read now, say) not the end of all reads
                print("personality reads:", type(e).__name__, e, flush=True)
                time.sleep(5)

    def _work(self):
        with self.lock:
            settle(self.file)                              # (nobody seems to have a read while it can't be opened)
        while current_settings()["personality"]:
            uid = None
            with self.lock:
                if self.queue:
                    uid = self.queue.pop(0)
                    self.status[uid] = {"state": "reading", "since": time.time()}
            if not uid:
                cand = self._due()
                if not cand:
                    break
                with self.lock:
                    if cand in self.status:
                        continue
                    uid = cand
                    self.status[uid] = {"state": "reading", "since": time.time()}
            eng = ""
            try:
                eng = persona_engine()
                self._read(uid)
            except PersonaError as e:
                self._fail(uid, str(e), e.retry)
            except Exception as e:
                self._fail(uid, f"{type(e).__name__}: {e}"[:300] if eng == "claude" else load_problem(LLM_NAME, e, what=READS_MODEL), True)
            finally:
                with self.lock:
                    if self.status.get(uid, {}).get("state") == "reading":
                        self.status.pop(uid, None)

    def _read(self, uid: str):
        with self.lock:
            self.status.setdefault(uid, {"state": "reading", "since": time.time()})["state"] = "reading"
        try:
            self._read_now(uid)
        finally:
            with self.lock:
                self.status.pop(uid, None)

    def _read_now(self, uid: str):
        p = self._person(uid)
        if not p:
            raise PersonaError("Nothing recorded for this person.")
        name = p.get("name") or uid
        eng = persona_engine()
        t0 = time.time()
        if eng == "claude":
            with self.lock:
                if uid in self.status:
                    self.status[uid]["model"] = CLAUDE_NAME
            span: dict = {}
            excerpt, used, words = person_excerpt(uid, 20000, context=True, info=span, anonymous=True)
            excerpt, used = number_excerpt(excerpt)
            if used == 0:
                raise PersonaError("Not enough lines to read.")
            print(f"Personality read: {name} with {CLAUDE_NAME} ({used} lines)", flush=True)
            built, model = claude_persona(name, excerpt, claude_key(), used, talk_ratio(uid, span.get("since", 0)))
            model_name = CLAUDE_NAME if model.startswith(CLAUDE_MODEL) else model
        else:
            with self.lock:
                if uid in self.status:
                    self.status[uid]["model"] = LLM_NAME
            excerpt, used, words = person_excerpt(uid, 2500, context=False)
            said = [line[3:] for line in excerpt.splitlines() if line.startswith(">> ")]
            if not used or not said:
                raise PersonaError("Not enough lines to read.")
            built = self.reader.read_lines(name, said)
            model_name = LLM_NAME
        if not built.get("data"):
            raise PersonaError("The model's answer couldn't be read.")
        rec = {"at": int(time.time() * 1000), "lines": p["lines"], "used": used, "words": words, "model": model_name,
               "seconds": round(time.time() - t0, 1), "name": name, "data": built["data"], "text": built["text"],
               "method": built["data"].get("method", "freeform")}
        if built.get("tagged"):
            rec["tagged"] = built["tagged"]          # the line numbers behind each code (kept for checking, not shown)
        with self.lock:
            if self.__dict__.get("forgot_at", {}).get(uid, 0) >= t0:
                # Lines it read were deleted while it ran: this read is built on them, so it goes too.
                print(f"Personality read: {name} dropped (lines it used were deleted meanwhile)", flush=True)
                return
            self.data.setdefault(uid, {"reads": []})["reads"].append(rec)
            self._save()
        print(f"Personality read: {name} done in {rec['seconds']}s", flush=True)


# ---------------------------------------------------------------- questions and answers
# Which lines are real questions, and which later line (if any) answers each
# one, judged from what was said around it by the same small local model as
# personality reads (LFM3 1.7B), thinking it through before it answers. Results
# are kept per day in transcripts/<day>.qa.json as line id -> {"real", "answer"}.
QA_SYSTEM = """You read part of a voice-chat transcript between friends playing a game together. You get what was said before, one QUESTION line, and the numbered lines said after it.
1. Is the QUESTION a real question: the speaker asks someone else something and expects a reply? NOT real questions: rhetorical questions, jokes, exclamations, quoted speech, filler ("right?", "huh?"), and questions the speaker answers themselves.
2. If it is real, which numbered later line, said by a DIFFERENT person, answers it? It must respond to what was asked (a yes or no, a choice, the information asked for). Most later lines are not answers. If none answers it, the answer is null.
Think about what is being asked and who replies to it, then reply with JSON only: {"answer": number of the later line, or null}"""
QA_REAL = """You read a moment from a voice chat between friends playing a game. Is the QUESTION line a real question, where the speaker wants someone else to reply with an answer?
Real questions (answer yes) ask the others for information, a choice, help, or a yes or no, even when short or rough: "which fob are you in?", "can you hear me?", "who needs a hammer?", "what accent is that?", "is the grenade launcher support XP?".
Not real questions (answer no): exclamations and swearing ("what the hell?", "bro, what the fuck?"), rhetorical questions, jokes and teasing, quoted speech, filler ("right?", "huh?", "you know what?"), and questions the speaker answers themselves.
Think it through, then reply with one word: yes or no."""
QA_VERIFY = """You read two lines from a voice chat. Q is a question. Does line A answer Q: does it respond to what Q asked? A line that only follows Q, changes the subject, or answers something else does not.
Think it through, then reply with one word: yes or no."""
QA_AFTER = 10           # an answer is looked for in the next 10 lines; none of them answers it: "no answer"
QA_WAIT_S = 45          # or, in a quiet stretch, once 45 s have passed


def is_question_text(text: str) -> bool:
    t = (text or "").strip().rstrip("\"')]” ").strip()
    return bool(re.search(r"\?[!?]*$", t)) and len(t.split()) >= 2     # "?", "??", "?!" like the dashboard


class QAJudge:
    def __init__(self, reader: "PersonalityReader"):
        self.reader = reader                          # shares its model, lock and idle unloading
        self.todo: list[tuple[str, str]] = []         # (day, line id), newest first
        self.pending: set[tuple[str, str]] = set()
        self.res: dict[str, dict] = {}                # day -> {line id: {"real", "answer"}}
        self.cv = threading.Condition()
        self.error = None
        self.fails = 0                                # model errors in a row
        self.off_until = 0.0                          # after repeated errors, rest a while
        self.tries: dict[tuple[str, str], int] = {}   # unclear replies per question
        self.wanted: dict[tuple[str, str], float] = {}   # when the dashboard last asked about it
        self.save_lock = threading.Lock()             # a judgement and a sync merge don't save over each other
        threading.Thread(target=self._worker, daemon=True).start()

    def available(self) -> bool:
        return (current_settings().get("qaLinks", True) and self.reader.engine_installed()[0] is not None
                and time.time() >= self.off_until)

    def _path(self, day: str) -> Path:
        return TRANSCRIPTS / f"{day}.qa.json"

    def day_results(self, day: str) -> dict:
        if day not in self.res:
            p = self._path(day)
            if not p.exists():
                return {}
            got = read_saved(p)
            if p in HELD:
                return {}
            self.res[day] = got if isinstance(got, dict) else {}
        return self.res[day]

    @in_changing
    def save_day(self, day: str):
        p = self._path(day)
        read_saved(p)                                     # (held: OSError, before anything is written)
        tmp = p.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(self.res.get(day, {})), encoding="utf-8")
        swap_in(tmp, p)

    def request(self, days: list[str], t0: int, t1: int, ch: str, parts: list | None = None) -> dict:
        """What is known for the questions in this stretch; queues the rest."""
        judged, waiting, now = {}, 0, time.time() * 1000
        ok = self.available()
        spans = parts or [(d, t0, t1, ch) for d in days]
        with self.save_lock:                      # (the worker saves these results from its own thread)
            return self._request(spans, judged, waiting, now, ok)

    def _request(self, spans, judged, waiting, now, ok) -> dict:
        for d in {sp[0] for sp in spans}:
            got = self.day_results(d)
            recs = day_data(d)[0]
            ids = {r.get("id") for r in recs}
            for i, r in enumerate(recs):
                if r.get("bg") or not r.get("id") or not is_question_text(r.get("text", "")):
                    continue
                if not any(sd == d and a <= r["t"] <= b and (not c or not r.get("ch") or r["ch"] == c) for sd, a, b, c in spans):
                    continue
                res = got.get(r["id"])
                if res and res.get("answer") and res["answer"] not in ids:
                    got.pop(r["id"], None); res = None           # its answer was rewritten since: judge again
                if res:
                    judged[r["id"]] = res
                elif ok:
                    waiting += 1
                    key = (d, r["id"])
                    self.wanted[key] = time.time()
                    if key in self.pending or len(self.todo) >= 400:
                        continue
                    if now - r["end"] > QA_WAIT_S * 1000 or self._followed(recs, i):
                        with self.cv:
                            if key not in self.pending and len(self.todo) < 400:
                                self.pending.add(key)
                                self.todo.insert(0, key)
                                self.cv.notify()
        return {"available": ok, "model": LLM_NAME, "judged": judged, "waiting": waiting, "error": self.error}

    @staticmethod
    def _followed(recs: list, i: int) -> bool:
        """Enough lines after line i to look for an answer in. (recs are in time order: only as far as needed)"""
        r, later = recs[i], 0
        for x in itertools.islice(recs, i + 1, None):
            if x["t"] > r["t"] and not x.get("bg") and (not r.get("ch") or not x.get("ch") or x["ch"] == r["ch"]):
                later += 1
                if later >= QA_AFTER:
                    return True
        return False

    def _think(self, system: str, user: str, prefix: str = "Answer (yes or no):") -> str:
        """The model's answer after a short, capped stretch of thinking (the thinking is dropped)."""
        return self.reader.think_then_answer([{"role": "system", "content": system}, {"role": "user", "content": user}], prefix)

    def _yes_no(self, system: str, user: str) -> list[str]:
        p = "Answer (yes or no):"
        v = self._think(system, user, prefix=p)
        if v.lower().startswith(p.lower()):
            v = v[len(p):]
        return re.findall(r"\b(yes|no)\b", v.lower())

    def judge(self, day: str, qid: str) -> dict | None:
        recs = [r for r in day_data(day)[0] if not r.get("bg") and r.get("text")]
        qi = next((i for i, r in enumerate(recs) if r.get("id") == qid), None)
        if qi is None:
            return None
        q = recs[qi]
        same = lambda r: not q.get("ch") or not r.get("ch") or r["ch"] == q["ch"]
        before = [r for r in recs[max(0, qi - 30):qi] if same(r) and q["t"] - r["t"] < 60000][-6:]
        # what was said after it: the next 10 lines, including a reply that started a moment
        # before the question ended (people answer while the asker is still finishing)
        after = [r for r in recs[max(0, qi - 6):qi + 40] if r is not q and same(r) and r["t"] - q["t"] < 45000
                 and (r["t"] > q["t"] or (r["t"] >= q["t"] - 2000 and r["end"] > q["end"]))][:QA_AFTER]
        before = [r for r in before if r not in after]
        text = ("Said before:\n" + "\n".join(f"{r['speaker']}: {r['text']}" for r in before) + "\n\n" if before else "") \
            + f"QUESTION ({q['speaker']}): {q['text']}\n\nSaid after, numbered:\n" \
            + ("\n".join(f"{n}. {r['speaker']}: {r['text']}" for n, r in enumerate(after, 1)) or "(nothing)")
        # 1. a real question at all? Clear cases by rule, the rest by the model (its own
        #    step: easier for a small model than deciding everything at once)
        words = re.findall(r"[a-z']+", q["text"].lower())
        if len(words) <= 6 and re.search(r"\b(the (hell|fuck|heck)|wtf)\b", q["text"].lower()):
            return {"real": False, "answer": None}               # "what the hell?", "bro, what the fuck?"
        asks_others = bool(set(words) & {"you", "your", "you're", "y'all", "someone", "somebody", "anyone", "anybody",
                                          "everyone", "guys", "we", "we're", "us"})
        near = "\n".join(f"{r['speaker']}: {r['text']}" for r in before[-3:])
        soon = "\n".join(f"{r['speaker']}: {r['text']}" for r in after[:3])
        if not asks_others:
            yn = self._yes_no(QA_REAL, (f"Before:\n{near}\n\n" if near else "") + f"QUESTION ({q['speaker']}): {q['text']}"
                              + (f"\n\nAfter:\n{soon}" if soon else ""))
        if not asks_others and yn and yn[0] == "no":
            return {"real": False, "answer": None}
        # 2. which later line answers it
        out = self._think(QA_SYSTEM, text, prefix='{"answer":')
        m = re.match(r'\{"answer":\s*(\d+|null|none)', out, re.I)
        if not m:
            return {"unsure": True}                     # unclear reply: not saved, tried again
        j = {"answer": int(m.group(1)) if m.group(1).isdigit() else None}
        real = True                         # settled in step 1; this step only picks the answer
        ans = j.get("answer")
        a = after[ans - 1] if isinstance(ans, int) and 1 <= ans <= len(after) else None
        who = lambda r: r.get("user") or r.get("speaker")
        # an answer comes after the question, from someone else, and responds to it
        if a is not None and (a["end"] <= q["end"] or who(a) == who(q)):
            a = None
        if a is not None:
            first = self._yes_no(QA_VERIFY, f"Q ({q['speaker']}): {q['text']}\nA ({a['speaker']}): {a['text']}")
            if not first or first[0] != "yes":
                a = None
        return {"real": real, "answer": a["id"] if a is not None else None}

    def _worker(self):
        while True:
            with self.cv:
                while not self.todo:
                    self.cv.wait(timeout=30)
                day, qid = self.todo.pop(0)
            if time.time() - self.wanted.get((day, qid), 0) > 300:    # nobody is looking at that call any more
                with self.cv:
                    self.pending.discard((day, qid))
                continue
            try:
                eng, why = self.reader.engine_here()
                if not eng:
                    raise RuntimeError(why)
                with self.reader.lock:                 # one model, shared with personality reads
                    self.reader._load(eng)
                    res = self.judge(day, qid)
                    self.reader.last_used = time.time()
                self.error, self.fails = None, 0
                if res and res.get("unsure"):
                    n = self.tries[(day, qid)] = self.tries.get((day, qid), 0) + 1
                    res = {"real": True, "answer": None} if n >= 2 else None     # twice unclear: call it unanswered
                if res is not None:
                    with self.save_lock, changing():
                        got = self.day_results(day)
                        got[qid] = res
                        self.res[day] = got
                        self.save_day(day)
            except Exception as e:
                self.error = f"{type(e).__name__}: {e}"[:200]
                self.fails += 1
                print("Questions and answers:", self.error, flush=True)
                if self.fails >= 3:                        # keep failing: stop for 5 minutes, say so
                    self.off_until = time.time() + 300
                    with self.cv:
                        self.todo.clear(); self.pending.clear()
                    self.fails = 0
                time.sleep(5)
            finally:
                with self.cv:
                    self.pending.discard((day, qid))


def pick_engine(requested: str) -> str:
    if requested != "auto":
        return requested
    import platform
    if sys.platform == "darwin" and platform.machine() == "arm64":
        return "mlx"
    try:
        import importlib.util, torch
        if torch.cuda.is_available() and importlib.util.find_spec("transformers"):
            return "torch"
    except Exception:
        pass
    return "onnx"


# ---------------------------------------------------------------- timing
# One utterance can hold several sentences while someone else replies in
# between. Split it at sentence ends and pauses, and put each part at the time
# it was actually said, so the transcript interleaves who said what when.
ENGLISH_SYMBOLS = set("£€°’‘“”—–…")              # non-ASCII that English text still uses


def english_mask(tokenizer, size: int, symbols: bool = False, ban: set | None = None):
    """Tokens a model may emit when the call is in English: only ones made of
    plain ASCII, so it can't drift into another language's words or script.
    symbols=True also allows tokens that decode to ASCII plus ENGLISH_SYMBOLS
    (currency, degrees, curly quotes, dashes), for the 2B that writes them."""
    ok = np.zeros(size, dtype=bool)
    markers = str.maketrans("", "", "\u2581\u0120\u010a")      # SentencePiece / byte-BPE space and newline marks
    name = getattr(tokenizer, "convert_ids_to_tokens", None) or getattr(tokenizer, "id_to_token")
    for i in range(size):
        try:
            t = name(i)
        except Exception:
            t = None
        if t is None:
            continue
        raw = str(t)
        t = raw.translate(markers)
        ok[i] = all(ord(c) < 128 for c in t)
        if ban and ok[i]:
            # a whole foreign word: after a space mark, or capitalised (the first word of a line);
            # a lower-case piece with no space mark is the middle of a word ("chem|ist") and stays
            w = t.strip().lower()
            if w in ban and (raw[:1] in "\u2581\u0120" or t.strip().istitle()):
                ok[i] = False
                continue
        if symbols and not ok[i]:
            # byte-level BPE names these by their bytes ("Â£"): look at the decoded text
            # (a piece of a multi-byte character decodes to U+FFFD and stays forbidden)
            try:
                d = tokenizer.decode([i])
            except Exception:
                continue
            # (only tokens with a symbol in them: not tabs and control bytes, which the byte names forbid)
            ok[i] = any(c in ENGLISH_SYMBOLS for c in d) and all(32 <= ord(c) < 127 or c in ENGLISH_SYMBOLS for c in d)
            if ban and ok[i] and d.strip().lower() in ban:
                ok[i] = False
    return ok


def en_token_cap(audio_len: int) -> int:
    """Most tokens the 2B may write, English only, for this much audio. English
    speech is under 5 tokens a second (AMI meetings: at most 4.9); with the mask
    on, speech in another script can make the model repeat itself until it runs
    out of tokens (a minute on a 10 s clip), so stop well before that."""
    return int(10 * audio_len / SR) + 20


def looping(ids) -> bool:
    """True when the output ends in the same 1-4 tokens 8 times over ("3 3 3 ...")."""
    for p in range(1, 5):
        if len(ids) >= 8 * p and all(ids[-k] == ids[-k - p] for k in range(1, 7 * p + 1)):
            return True
    return False


# ---------------------------------------------------------------- words to listen for
# Settings > Words to listen for: names, slang and acronyms the models don't
# know ("hotzone", "CWIS", "nade"). Three things use the list:
#  1. Granite 470M decodes with a beam search that gives a bonus to paths
#     spelling a listed word (the bonus is taken back if the word isn't finished);
#  2. Granite 2B gets a push towards the rest of a listed word once it has
#     started writing one. (Its own "Keywords:" prompt finds more of them, but
#     then it writes no punctuation or capitals at all, which line splitting
#     and question links need, so it isn't used.);
#  3. every line is respelled: "hot zone", "E.U.", "Cwis" -> "hotzone", "EU", "CWIS".
# An entry can say how it sounds: "CWIS = sea whiz / see wiz".
# Boost strength: bonus in log-probability for a whole word.
BOOST = {"off": 0.0, "low": 3.0, "normal": 5.0, "high": 8.0}
VOCAB_MAX = 300


def vnorm(s: str) -> str:
    return re.sub(r"[^a-z0-9]", "", s.lower())


def parse_vocab(raw: str) -> list[tuple[str, list[str]]]:
    """'hotzone, CWIS = sea whiz / see wiz' -> [("hotzone", []), ("CWIS", ["sea whiz", "see wiz"])]"""
    out = []
    for entry in re.split(r"[,\n;]", raw or ""):
        word, _, sounds = entry.partition("=")
        word = re.sub(r"\s+", " ", word).strip()
        if not vnorm(word) or len(word) > 40:
            continue
        out.append((word, [s.strip() for s in sounds.split("/") if vnorm(s)][:5]))
        if len(out) >= VOCAB_MAX:
            break
    return out


class Vocab:
    def __init__(self, raw: str, boost: str):
        self.weight = BOOST.get(boost, BOOST["normal"])
        self.entries = parse_vocab(raw)
        self.keys = {}                                    # normalised spelling -> how to write it
        for word, sounds in self.entries:
            for k in [vnorm(word), *map(vnorm, sounds)]:
                if len(k) >= 2:
                    self.keys.setdefault(k, word)
                    self.keys.setdefault(k + "s", word + "s")      # plurals: "nades"
        self.minlen, self.maxlen = {}, {}                 # every prefix of a key -> shortest / longest key it starts
        for k in self.keys:
            for i in range(1, len(k) + 1):
                p = k[:i]
                self.minlen[p] = min(self.minlen.get(p, 99), len(k))
                self.maxlen[p] = max(self.maxlen.get(p, 0), len(k))
        # respelling. Ways a listed word gets written: as one word ("Cwis"), spelled
        # out ("C. W. I. S.", "E U"), split once into two parts of 3+ letters
        # ("hot zone"), or as its sounds ("sea whiz"). Never across short words,
        # so "as he" doesn't become "Ashe" and "a lot" doesn't become "Alot".
        self.rewrites = []
        for word, sounds in self.entries:
            k = vnorm(word)
            if len(k) < 2:
                continue
            alts = [re.escape(k)]
            if len(k) <= 6:
                alts.append(r"(?:\.\s?|[ \-])".join(map(re.escape, k)) + r"\.?")
            alts += [re.escape(k[:i]) + r"[ \-]" + re.escape(k[i:]) for i in range(3, len(k) - 2)]
            alts += [r"[ \-]?".join(re.escape(w) for w in snd.split()) for snd in sounds]
            alts.sort(key=len, reverse=True)
            self.rewrites.append((re.compile(r"(?<![A-Za-z0-9])(?P<w>" + "|".join(alts) + r")(?P<pl>s|'s)?(?![A-Za-z0-9])", re.I), word))
        self.bias_cache = {}                              # Granite 2B pushes, by tokenizer and partial word
        self.tables = {}                                  # per tokenizer: token text and boost token lists

    def __bool__(self):
        return bool(self.keys)

    def bonus(self, cand: str) -> float:
        return self.weight * len(cand) / self.minlen[cand]

    def advance(self, state, s: str):
        """state = (cand, committed bonus); s = the text a token adds. cand is the
        listed-word spelling being matched (spaces ignored, so "hot zone" spells
        hotzone), "" when between words, None in the middle of an unlisted word."""
        cand, done = state
        x = vnorm(s)
        start = s[:1].isspace() or cand == ""
        if cand:
            # on through a space only between two parts of 3+ letters ("hot zone"), as respell does
            if x and (cand + x) in self.minlen and (not s[:1].isspace() or (len(cand) >= 3 and self.maxlen[cand + x] - len(cand) >= 3)):
                return (cand + x, done)
            if cand in self.keys and (start or not x):    # the listed word ended: keep its bonus
                done += self.weight
            cand = ""
        if not x:
            return ("" if s.strip() or start else cand, done)   # punctuation ends a word
        if start and x in self.minlen:
            return (x, done)
        return ("" if s[-1:].isspace() else None, done)

    def score(self, state, final: bool = False) -> float:
        cand, done = state
        if cand:
            if final:
                return done + (self.weight if cand in self.keys else 0.0)
            return done + self.bonus(cand)
        return done

    def table(self, tok, size: int):
        """Per tokenizer: each token's text (spaces as " ") and which tokens can
        start or continue a listed word."""
        key = (id(tok), size)
        if key in self.tables:
            return self.tables[key]
        texts = token_texts(tok, size)
        norms = [vnorm(t) for t in texts]
        prefixes = set(self.minlen)
        starts = np.array([i for i, (t, x) in enumerate(zip(texts, norms)) if x and t[:1].isspace() and x in prefixes], dtype=np.int64)
        firsts = {}
        for i, x in enumerate(norms):
            if x:
                firsts.setdefault(x[0], []).append(i)
        cont = {}
        for p in prefixes:
            ids = [i for c in {k[len(p)] for k in self.minlen if k.startswith(p) and len(k) > len(p)}
                   for i in firsts.get(c, []) if (p + norms[i]) in prefixes]
            cont[p] = np.array(ids, dtype=np.int64)
        self.tables[key] = (texts, starts, cont)
        return self.tables[key]

    def respell(self, text: str) -> str:
        for rx, word in self.rewrites:
            def fix(m, word=word):
                pl, got = m.group("pl") or "", m.group("w")
                # "E.U." keeps its last stop when that ends the sentence (not before "servers" or ",")
                end = "." if got.endswith(".") and not re.match(r"\s*[a-z,]", m.string[m.end():]) else ""
                if word != word.lower():
                    return word + pl + end
                letters = re.sub(r"[^A-Za-z]", "", got)
                w = word.upper() if len(letters) > 1 and letters.isupper() else word[:1].upper() + word[1:] if got[:1].isupper() else word
                return w + pl + end
            text = rx.sub(fix, text)
        return text


_TOKEN_TEXTS: dict = {}


def token_texts(tok, size: int) -> list[str]:
    """Each token's text with its leading space mark as a real space."""
    key = (id(tok), size)
    if key not in _TOKEN_TEXTS:
        name = getattr(tok, "convert_ids_to_tokens", None) or getattr(tok, "id_to_token")
        special = set(getattr(tok, "all_special_ids", []) or [])
        out = []
        for i in range(size):
            try:
                t = name(i) if i not in special else None
            except Exception:
                t = None
            t = "" if t is None or (t.startswith("<") and t.endswith(">")) else str(t)
            out.append(t.replace("▁", " ").replace("Ġ", " ").replace("Ċ", "\n"))
        _TOKEN_TEXTS[key] = out
    return _TOKEN_TEXTS[key]


_VOCAB = {"key": None, "v": None}


def vocab_now() -> Vocab | None:
    st = current_settings()
    key = (st.get("vocabulary") or "", st.get("boost") or "normal")
    if key != _VOCAB["key"]:
        _VOCAB["key"], _VOCAB["v"] = key, Vocab(*key)
    return _VOCAB["v"] if _VOCAB["v"] else None


def ctc_boosted(logp: np.ndarray, blank: int, v: Vocab, texts: list[str], starts, cont, beam: int = 10, top: int = 6) -> np.ndarray:
    """CTC prefix beam search with listed words boosted. logp: [frames, tokens]
    log-probabilities. Returns per-frame token ids (blank between tokens) for
    ctc_pieces, so word timing works as with the greedy decode."""
    T = logp.shape[0]
    W = v.weight
    nb = logp.copy(); nb[:, blank] = -np.inf
    best_nb = nb.max(axis=1)
    topk = np.argpartition(-nb, top, axis=1)[:, :top] if nb.shape[1] > top else np.tile(np.arange(nb.shape[1]), (T, 1))
    # beams: prefix (tuple of token ids) -> [pb, pnb, state, align_b, align_nb]: the best path
    # ending in blank and the best ending in its last token (aligns: tuples of (token, first frame, last frame))
    beams = {(): [0.0, -np.inf, ("", 0.0), (), ()]}
    la = np.logaddexp
    for t in range(T):
        row = logp[t]
        nxt = {}
        def add(prefix, pb, pnb, state, align):
            e = nxt.get(prefix)
            if e is None:
                nxt[prefix] = [pb, pnb, state, align if pb > -np.inf else (), align if pnb > -np.inf else ()]
                return
            if pb > e[0]:
                e[3] = align
            if pnb > e[1]:
                e[4] = align
            e[0] = la(e[0], pb); e[1] = la(e[1], pnb)
        quiet = best_nb[t] < row[blank] - W - 3          # nothing could win here, even boosted
        floor = best_nb[t] - W - 3
        for prefix, (pb, pnb, state, al_b, al_nb) in beams.items():
            tot = la(pb, pnb)
            best_al = al_b if pb >= pnb else al_nb
            add(prefix, tot + row[blank], -np.inf, state, best_al)
            last = prefix[-1] if prefix else None
            if last is not None and pnb > -np.inf:      # the same token held over this frame
                tok_, f0, _ = al_nb[-1]
                add(prefix, -np.inf, pnb + row[last], state, al_nb[:-1] + ((tok_, f0, t),))
            if quiet:
                continue
            cands = set(topk[t].tolist())
            cand = state[0]
            if cand:
                extra = cont.get(cand)
                if extra is not None and len(extra):
                    cands.update(extra[row[extra] > floor].tolist())
            if cand is not None and len(starts):
                cands.update(starts[row[starts] > floor].tolist())
            for c in cands:
                if c == blank or row[c] == -np.inf:
                    continue
                if c == last:                            # a repeat needs a blank in between
                    p, al = pb + row[c], al_b
                else:
                    p, al = tot + row[c], best_al
                if p == -np.inf:
                    continue
                add(prefix + (c,), -np.inf, p, v.advance(state, texts[c]), al + ((c, t, t),))
        beams = dict(sorted(nxt.items(), key=lambda kv: la(kv[1][0], kv[1][1]) + v.score(kv[1][2]), reverse=True)[:beam])
    best = max(beams.values(), key=lambda e: la(e[0], e[1]) + v.score(e[2], final=True))
    best_align = best[3] if best[0] >= best[1] else best[4]
    ids = np.full(T, blank, dtype=np.int64)
    for c, f0, f1 in best_align:
        ids[f0:f1 + 1] = c
    return ids


_VOCAB_UNSET = object()


class VocabBias:
    """Granite 2B: once the text it has written so far is partway through a
    listed word, the tokens that continue that word get a push."""
    def __init__(self, tok):
        self.tok = tok

    def bias(self, out_ids: list[int], size: int, v=_VOCAB_UNSET):
        if v is _VOCAB_UNSET:
            v = vocab_now()
        if not v or v.weight <= 0:
            return None
        texts, starts, cont = v.table(self.tok, size)
        state = ("", 0.0)
        for i in out_ids:
            state = v.advance(state, texts[i] if i < len(texts) else "")
        cand = state[0]
        key = (id(self.tok), size, cand)
        cache = v.bias_cache
        if key not in cache:
            b = np.zeros(size, dtype=np.float32)
            # (not from one letter towards a two-letter word: "E" + push -> "EU" out of an "eh")
            if cand and (len(cand) >= 2 or v.minlen[cand] >= 3) and cand in cont and len(cont[cand]):
                b[cont[cand]] = v.weight * 0.7
            cache[key] = b if b.any() else None
        return cache[key]


def ctc_pieces(ids, audio_len: int, decode, blank: int) -> list[tuple[str, float, float]]:
    """Greedy CTC frames -> [(text added by this token, start s, end s)]."""
    n = len(ids)
    spf = audio_len / SR / max(1, n)                  # seconds per output frame
    toks, prev = [], None
    for i, t in enumerate(ids):
        t = int(t)
        if t != blank and t != prev:
            toks.append([t, i, i])
        elif t != blank and t == prev and toks:
            toks[-1][2] = i
        prev = t
    out, before = [], ""
    for k in range(len(toks)):
        now = decode([x[0] for x in toks[:k + 1]])
        out.append((now[len(before):] if now.startswith(before) else now[len(before):], toks[k][1] * spf, (toks[k][2] + 1) * spf))
        before = now
    return out


def split_timed(pieces: list[tuple[str, float, float]], pause_s: float = 0.6) -> list[tuple[str, float, float]]:
    """Group timed pieces into parts at sentence ends and pauses."""
    parts, buf, start, end = [], "", None, 0.0
    for i, (txt, a, b) in enumerate(pieces):
        nxt = pieces[i + 1] if i + 1 < len(pieces) else None
        if start is None and txt.strip():
            start = a
        buf += txt; end = b
        sentence_end = buf.rstrip().endswith((".", "?", "!")) and (nxt is None or nxt[0][:1].isspace())
        pause = nxt is not None and nxt[1] - b > pause_s and nxt[0][:1].isspace()
        if (sentence_end or pause or nxt is None) and buf.strip():
            parts.append([buf.strip(), start if start is not None else a, end]); buf, start = "", None
    merged = []                                       # don't leave one-word fragments on their own
    for p in parts:
        if merged and len(p[0].split()) < 2 and not p[0].endswith(("?", "!")):
            merged[-1][0] += " " + p[0]; merged[-1][2] = p[2]
        else:
            merged.append(p)
    return [tuple(p) for p in merged]


def split_by_text(text: str, audio_s: float) -> list[tuple[str, float, float]]:
    """No timing from the model: split at sentence ends, time by share of characters."""
    sents = [x for x in re.split(r"(?<=[.?!])\s+", text.strip()) if x]
    if len(sents) <= 1:
        return [(text.strip(), 0.0, audio_s)]
    total, pos, out = sum(len(x) for x in sents), 0, []
    for x in sents:
        a = audio_s * pos / total; pos += len(x)
        out.append((x, a, audio_s * pos / total))
    merged = []
    for p in out:
        if merged and len(p[0].split()) < 2:
            merged[-1] = (merged[-1][0] + " " + p[0], merged[-1][1], p[2])
        else:
            merged.append(p)
    return merged


def to_clock(marks: list[tuple[int, float]], sec: float) -> float:
    """Audio seconds within an utterance -> clock ms (skipped silence restored)."""
    if not marks:
        return 0.0
    pos = sec * SR
    best = marks[0]
    for m in marks:
        if m[0] <= pos:
            best = m
        else:
            break
    return best[1] + (pos - best[0]) / SR * 1000


# The token masks keep other scripts and accents out, but Spanish, French or
# German speech can still come out as unaccented words in that language. Those
# lines are dropped: a line counts as another language when its common short
# words are clearly that language's ("que", "la", "und", "die", "est"...) and
# not English's. Few such words, or as many English ones, and the line stays.
EN_COMMON = set("""the a an and or but to of in on at for with is are was were be been it its this that these those
i you he she we they me him her us them my your our their do does did not no yes so if then than there here what
who how why when where can could would should will just like about have has had get got go going know think yeah
okay ok right well oh uh um hey up out all one some any my as by from""".split())
FOREIGN_COMMON = set("""que la las los el lo una unos del al por para con como pero porque es esta este estoy estas
muy hay yo tu nosotros vamos todos bueno gracias hola si ahora tambien donde cuando
le les des du au aux une est sont avec pour pas mais je tu il elle nous vous ils sur dans tres bien merci bonjour oui
der die das und ist nicht ein eine einen mit auf fur ich du wir sie es sind auch aber noch nur wie was wenn dann
ja nein danke guten morgen bitte zu von dem den im
di il gli della che sono per non una questo ciao grazie
de het een en niet ik je wij zijn van voor met op dat ook
nao sim obrigado voce com uma para mas muito""".split()) - EN_COMMON


# Words Granite 2B is kept from writing as whole words (a strong push, not a
# guarantee: a word can still come out in pieces; not_english() catches the rest):
# common German, Spanish, French, Italian, Dutch and Portuguese words. With them
# blocked, speech the model half-hears as another language comes out as the
# English words it most likely was.
BAN_WORDS = set("""
nicht ist und ich wir sind auch aber noch wenn dann nein danke bitte heute wieder mein meine meinen dein deine seine ihre
unser unsere euch mich dich sich ihm ihn ihnen haben habe hast hatte hatten wird werden wurde wurden kann kannst können
konnte muss musst müssen soll sollen willst wollen mehr sehr schon jetzt hier dort immer oder weil dass doch nach über
zwischen gegen ohne durch für zum zur beim alles nichts etwas viel viele gute guten morgen abend nacht jahr leute machen
mache macht gemacht gehen gehe geht ging kommen komme kommt sehen sehe sieht sagen sage sagt gesagt wissen weiß weiss
glaube denke geben gibt nehmen bleiben warum wieso woher wohin welche welcher welches einem einer eines keine kein keinen
genau stimmt richtig wirklich vielleicht natürlich naturlich eigentlich bisschen ganz gerade erst schnell rechts oben
unten draußen draussen hallo scheiße scheisse verdammt geil komm achtung hilfe ach nee jawohl gesehen
está estás estoy están eso esto pero porque cuando donde dónde cómo muy también tambien ahora hola gracias bueno buena
vamos todos nada nosotros ellos ellas usted ustedes tengo tienes tiene hacer hace puedo puede quiero quieres sabes creo
mucho poco aquí aqui allí entonces siempre nunca hoy mañana manana noche verdad claro oye pues contigo conmigo qué quién
avec pour mais nous vous elle très bien merci bonjour oui sont voilà alors aussi encore toujours jamais maintenant demain
beaucoup rien chose quoi pourquoi comment parce faire avoir être suis sommes êtes peux veux
questo questa sono della grazie ciao perché anche molto adesso ancora sempre niente cosa allora andiamo dove quando
niet het een zijn voor ook maar nog wel heel goed dank waarom wanneer
não você obrigado obrigada muito então agora isso isto""".split())
# ...minus ones that are also English words, names or places, or the start of
# common English words in the model's vocabulary ("Mich|ael", "ach|e", "nach|os")
BAN_WORDS -= {"immer", "nach", "ach", "erst", "und", "muss", "mich", "nada", "mucho", "vamos", "bueno",
              "comment", "pour", "sage", "chose", "dove", "encore", "heel", "dank", "nee", "elle", "agora", "della",
              "poco", "morgen", "claro", "hoy", "nog", "seine", "ging", "het"}
FOREIGN_COMMON |= BAN_WORDS - EN_COMMON
# words that also turn up in English chat (gaming slang, names, loans) never count as foreign
ENGLISHY = {"op", "die", "per", "con", "met", "van", "al", "lo", "la", "sim", "het", "dat", "dem", "den", "so", "me", "mi",
            "yo", "si", "en", "de", "du", "des", "le", "il", "es", "tu", "ja", "na", "wo", "am", "ok", "nada", "ciao",
            "hola", "merci", "gracias", "mucho", "bueno", "amigo", "vamos", "pronto", "bien", "oui", "una", "el", "los"}
FOREIGN_COMMON -= ENGLISHY - {"ja", "oui", "bien"}       # still foreign on a line of their own (see SHORT_FOREIGN)


# one- or two-word lines ("Ja.", "Es ist...", "Oui") are dropped when every word is
# one of these; words that are also English slang or English words are left out
SHORT_FOREIGN = (FOREIGN_COMMON | {"ja", "oui", "bien"}) - (ENGLISHY - {"ja", "oui", "bien"}) - {"via", "mit"}


# How common each word is in English and six other languages (server/langwords.txt.gz,
# built by tools/build_langwords.py from wordfreq data). A line is in another
# language when its words, all together, fit that language clearly better than
# English: laughter and filler ("ha", "um", "no") count for nothing.
LANG_NEUTRAL = set("ha hah haha hahaha hahahaha he hehe heh hi ho hey oh ah aha uh um umm hm hmm mm mhm no nope yeah yep yup "
                   "yes ok okay bah ugh eh huh wow yo bro man sus gg lol lmao da ta la na o a i".split())
_langwords: dict | None = None


def langwords() -> dict:
    global _langwords
    if _langwords is None:
        _langwords = {}
        try:
            import gzip
            with gzip.open(Path(__file__).with_name("langwords.txt.gz"), "rt", encoding="utf-8") as f:
                for line in f:
                    if not line.startswith("#"):
                        w, *v = line.split()
                        _langwords[w] = [float(x) for x in v]
        except Exception as e:
            print("Language data missing, using the word lists only:", e, flush=True)
    return _langwords


def foreign_score(text: str) -> tuple[float, int]:
    """(how much better the best other language fits than English, known words)"""
    z = langwords()
    # each word once: a stutter ("de de") is one piece of evidence, not two
    ws = list(dict.fromkeys(w for w in re.findall(r"[^\W\d_]+(?:'[^\W\d_]+)?", text.lower()) if w not in LANG_NEUTRAL))
    tot, known = [0.0] * 7, 0
    for w in ws:
        v = z.get(w)
        if v:
            known += 1
            for i in range(7):
                tot[i] += max(v[i], 1.0)
    return (max(tot[1:]) - tot[0], known) if known else (0.0, 0)


def not_english(text: str) -> bool:
    if langwords():
        d, known = foreign_score(text)
        # Most of the line's words must be ones the table knows: game slang and names it lacks
        # ("Marooney spawn") leave too little to call a line foreign on one stray word.
        distinct = len({w for w in re.findall(r"[^\W\d_]+(?:'[^\W\d_]+)?", text.lower()) if w not in LANG_NEUTRAL})
        return d >= 2.5 and d >= 0.8 * known and known * 2 > distinct   # tuned on real calls: catches foreign lines, keeps English and filler
    words = re.findall(r"[a-z']+", text.lower())
    if len(words) < 3:
        return bool(words) and all(w in SHORT_FOREIGN for w in words)
    f = sum(w in FOREIGN_COMMON for w in words)
    e = sum(w in EN_COMMON for w in words)
    distinct = len({w for w in words if w in FOREIGN_COMMON})
    if distinct >= 3 and f >= 0.25 * len(words) and f > e:   # plenty of another language, even mixed with some English
        return True
    return distinct >= 2 and f > 2 * e and f >= 0.25 * len(words)


def load_engine(engine: str, repo: str, language: str | None):
    """Returns run(audio float32 16 kHz) -> text (or {"text", "pieces"}), English only."""
    run = _load_engine(engine, repo, language)
    def english_run(audio):
        out = run(audio)
        text = out["text"] if isinstance(out, dict) else out
        if text and not_english(text):
            print(f"Not English, dropped: {text[:60]!r}", flush=True)
            return {"text": "", "pieces": [], "foreign": text} if isinstance(out, dict) else ""
        return out
    return english_run


def _load_engine(engine: str, repo: str, language: str | None):
    if "granite" in repo.lower() or "parakeet" in repo.lower():
        language = "en"          # Earshot's models only ever write English
    if engine == "mlx" and "whisper" in repo.lower():      # Whisper: its own MLX package
        import mlx_whisper
        kw = {"language": language} if language else {}
        return lambda audio: mlx_whisper.transcribe(audio, path_or_hf_repo=repo, condition_on_previous_text=False, **kw)["text"]
    if engine == "mlx":
        import mlx.core as mx
        from mlx_audio.stt import load
        model = load(repo)
        kw = {"language": language} if language and ("whisper" in repo.lower() or "qwen" in repo.lower()) else {}
        if "granite-speech" in repo.lower() and "turboctc" not in repo.lower():      # Granite 2B
            kw = {"punctuate": True}      # (a language hint made 2B less accurate on English: 6.7% vs 5.3% words wrong)
        if "turboctc" in repo.lower():                   # Granite 470M (CTC): word timing from its frames
            feat = sys.modules[type(model).__module__].compute_features
            blank = model.config.pad_token_id
            tok = model._tokenizer
            mask = None
            def run_ctc(audio):
                nonlocal mask
                x = feat(model._load_audio(mx.array(audio)), num_mel_bins=model.config.encoder_config.num_mel_bins)[None]
                logits = model(x)[0]
                if language == "en":                     # English only: never pick another language's tokens
                    if mask is None:
                        m = english_mask(tok, logits.shape[-1]); m[blank] = True
                        mask = mx.array(np.where(m, 0.0, -1e9).astype(np.float32))
                    logits = logits + mask
                v = vocab_now()
                if v and v.weight > 0:                   # words to listen for: beam search with them boosted
                    lg = logits.astype(mx.float32)
                    lp = np.array(lg - mx.logsumexp(lg, axis=-1, keepdims=True))
                    ids = ctc_boosted(lp, blank, v, *v.table(tok, lp.shape[-1]))
                else:
                    ids = np.array(mx.argmax(logits, axis=-1))
                pieces = ctc_pieces(ids, len(audio), lambda t: tok.decode(t, skip_special_tokens=True), blank)
                return {"text": "".join(p[0] for p in pieces).strip(), "pieces": pieces}
            return run_ctc
        if "granite-speech" in repo.lower() and language == "en":      # Granite 2B, English only
            # model.generate takes no logits processors, so this runs its own
            # (non-streaming, greedy) decoding steps with a mask that forbids
            # tokens which aren't plain ASCII: no other scripts or accented
            # letters (Latin-script words of another language can still slip
            # through, just without accents). Same prompt as generate().
            # When the speech isn't English the mask can make it repeat itself
            # instead of ending: such output is dropped (returns ""), see en_token_cap.
            from mlx_audio.lm.generate import generate_step
            gs = sys.modules[type(model).__module__]
            tok = model._tokenizer
            ask = gs._resolve_prompt("asr", None, None, punctuate=True)
            system = gs.PLUS_SYSTEM_PROMPT if model.is_plus else None
            mask = None
            def only_english(tokens, logits):
                nonlocal mask
                if mask is None:
                    m = english_mask(tok, logits.shape[-1], symbols=True, ban=BAN_WORDS)
                    for i in [tok.eos_token_id, *getattr(tok, "all_special_ids", [])]:
                        if i is not None and i < len(m):
                            m[i] = True
                    mask = mx.array(np.where(m, 0.0, -np.inf).astype(np.float32))
                return logits.astype(mx.float32) + mask
            vb, plen, cur_v = VocabBias(tok), [0], [None]
            def listed_words(tokens, logits):            # words to listen for: a push towards them
                b = vb.bias(np.array(tokens).reshape(-1)[plen[0]:].tolist(), logits.shape[-1], cur_v[0])
                return logits if b is None else logits + mx.array(b)
            def run_en(audio):
                cur_v[0] = vocab_now()
                feats, n_audio = model._extract_features(model._load_audio(mx.array(audio)))
                audio_feats = model.get_audio_features(feats)
                ids = model._build_prompt(n_audio, ask, system_prompt=system)
                embeds = model._build_inputs_embeds(ids, audio_feats)
                plen[0] = int(ids.size)
                out, ended = [], False
                for t, _ in generate_step(prompt=ids, input_embeddings=embeds.squeeze(0), model=model,
                                          max_tokens=en_token_cap(len(audio)), logits_processors=[only_english, listed_words]):
                    if t == tok.eos_token_id:
                        ended = True
                        break
                    out.append(int(t))
                    if looping(out):
                        break
                return tok.decode(out, skip_special_tokens=True) if ended else ""
            return run_en
        def run(audio):
            out = model.generate(mx.array(audio), **kw)
            return out.text if hasattr(out, "text") else out if isinstance(out, str) else ""
        return run
    if engine == "torch":
        import torch
        from transformers import AutoProcessor
        dev = "cuda" if torch.cuda.is_available() else "cpu"
        half = torch.float16 if dev == "cuda" else torch.float32
        low = repo.lower()
        proc = AutoProcessor.from_pretrained(repo)
        def to_dev(inp, dtype):
            return {k: (v.to(dev, dtype=dtype) if v.is_floating_point() else v.to(dev)) if hasattr(v, "to") else v for k, v in inp.items()}
        if "turboctc" in low:                                # Granite 470M (CTC)
            from transformers import AutoModelForCTC
            model = AutoModelForCTC.from_pretrained(repo, dtype=half).to(dev).eval()
            blank = model.config.pad_token_id
            tk = getattr(proc, "tokenizer", proc)
            mask = None
            def run(audio):
                nonlocal mask
                with torch.inference_mode():
                    inp = to_dev(proc([audio], sampling_rate=SR), model.dtype)
                    logits = model(**inp).logits[0]
                    if language == "en":                 # English only: never pick another language's tokens
                        if mask is None:
                            m = english_mask(tk, logits.shape[-1]); m[blank] = True
                            mask = torch.tensor(np.where(m, 0.0, -1e4), dtype=logits.dtype, device=logits.device)
                        logits = logits + mask
                    v = vocab_now()
                    if v and v.weight > 0:               # words to listen for: beam search with them boosted
                        lp = logits.float().log_softmax(-1).cpu().numpy()
                        ids = ctc_boosted(lp, blank, v, *v.table(tk, lp.shape[-1]))
                    else:
                        ids = logits.argmax(-1).cpu().numpy()
                # (group_tokens=False: this tokenizer's CTC decode would merge "no no no" into "no";
                # ctc_pieces has already merged the frames that belong to one token)
                pieces = ctc_pieces(ids, len(audio), lambda t: tk.decode(t, skip_special_tokens=True, group_tokens=False), blank)
                return {"text": "".join(p[0] for p in pieces).strip(), "pieces": pieces}
            return run
        if "granite-speech" in low:                          # Granite 2B (speech LLM)
            from transformers import AutoModelForSpeechSeq2Seq
            model = AutoModelForSpeechSeq2Seq.from_pretrained(repo, dtype=torch.bfloat16 if dev == "cuda" else torch.float32).to(dev).eval()
            tok = proc.tokenizer
            ask = "<|audio|>transcribe the speech with proper punctuation and capitalization."
            prompt = tok.apply_chat_template([{"role": "user", "content": ask}],
                                             tokenize=False, add_generation_prompt=True)
            gen = {}
            if language == "en":                         # English only: forbid tokens that aren't plain ASCII
                from transformers import LogitsProcessor, LogitsProcessorList
                class OnlyEnglish(LogitsProcessor):
                    bad = None
                    def __call__(self, input_ids, scores):
                        if self.bad is None:
                            m = english_mask(tok, scores.shape[-1], symbols=True, ban=BAN_WORDS)
                            for i in [tok.eos_token_id, *tok.all_special_ids]:
                                if i is not None and i < len(m):
                                    m[i] = True
                            self.bad = torch.from_numpy(~m).to(scores.device)
                        return scores.masked_fill(self.bad, -float("inf"))
                class ListedWords(LogitsProcessor):          # words to listen for: a push towards them
                    vb, start, v = VocabBias(tok), 0, None
                    def __call__(self, input_ids, scores):
                        b = self.vb.bias(input_ids[0, self.start:].tolist(), scores.shape[-1], self.v)
                        return scores if b is None else scores + torch.from_numpy(b).to(scores.device, scores.dtype)
                listed = ListedWords()
                gen["logits_processor"] = LogitsProcessorList([OnlyEnglish(), listed])
            def run(audio):
                with torch.inference_mode():
                    inp = proc(prompt, torch.from_numpy(audio).unsqueeze(0), device=dev, return_tensors="pt").to(dev)
                    if gen:
                        gen["logits_processor"][1].start = inp["input_ids"].shape[-1]
                        gen["logits_processor"][1].v = vocab_now()
                    cap = min(200, en_token_cap(len(audio))) if gen else 200
                    out = model.generate(**inp, max_new_tokens=cap, do_sample=False, num_beams=1, **gen)
                    new = out[0, inp["input_ids"].shape[-1]:].tolist()
                    if gen and (looping([t for t in new if t != tok.pad_token_id]) or
                                (tok.eos_token_id not in new and len(new) >= cap)):
                        return ""                    # English only, but it looped: not English speech
                    return tok.decode(new, skip_special_tokens=True)
            return run
        if "qwen3-asr" in low:                               # Qwen3-ASR (52 languages)
            from transformers import AutoModelForMultimodalLM
            model = AutoModelForMultimodalLM.from_pretrained(repo, dtype=half).to(dev).eval()
            def run(audio):
                with torch.inference_mode():
                    inp = proc.apply_transcription_request(audio=audio, sampling_rate=SR).to(model.device, model.dtype)
                    out = model.generate(**inp, max_new_tokens=256)
                    return proc.decode(out[:, inp["input_ids"].shape[1]:], return_format="transcription_only")[0]
            return run
        if "whisper" in low:                                 # Whisper
            from transformers import pipeline
            pipe = pipeline("automatic-speech-recognition", model=repo, dtype=half, device=dev)
            kw = {"language": language} if language else {}
            return lambda audio: pipe({"raw": audio, "sampling_rate": SR}, generate_kwargs=kw)["text"]
        raise SystemExit(f"No torch loader for {repo}")
    if engine == "onnx":
        import onnx_asr
        model = onnx_asr.load_model(repo, quantization="int8")
        asr = getattr(model, "asr", None)
        if language == "en" and asr is not None and hasattr(asr, "_decode") and getattr(asr, "_vocab", None):
            # Parakeet (TDT): add the English mask to the token logits at every
            # decoding step, so it can only pick plain-ASCII pieces (or blank)
            vocab, blank = asr._vocab, asr._blank_idx
            ok = np.array([i == blank or all(ord(c) < 128 for c in vocab.get(i, "")) for i in range(asr._vocab_size)])
            mask = np.where(ok, 0.0, -1e9).astype(np.float32)
            dec = asr._decode
            def decode_en(prev_tokens, prev_state, encoder_out):
                logits, step, state = dec(prev_tokens, prev_state, encoder_out)
                return logits + mask[: logits.shape[-1]], step, state
            asr._decode = decode_en
        return lambda audio: model.recognize(audio, sample_rate=SR)
    raise SystemExit(f"Unknown engine {engine!r} (use mlx, torch, onnx or auto)")


QUEUE_MAX_S = 45 * 60               # seconds of speech that may wait (about 170 MB): more means it can't keep up


class AudioQueue(queue.Queue):
    """Speech waiting to be transcribed. With no working model, or one far behind, the oldest
    speech is dropped past a limit instead of filling the computer's memory."""
    def _init(self, maxsize):
        super()._init(maxsize)
        self.secs, self.dropped_s, self.told = 0.0, 0.0, 0.0

    def _put(self, item):
        super()._put(item)
        self.secs += len(item[1]) / SR
        while self.secs > QUEUE_MAX_S and len(self.queue) > 1:
            old = self.queue.popleft()
            self.secs -= len(old[1]) / SR
            self.dropped_s += len(old[1]) / SR
            if time.time() - self.told > 60:
                self.told = time.time()
                print(f"Transcription is too far behind: {self.dropped_s:.0f} s of the oldest speech dropped so far", flush=True)

    def _get(self):
        item = super()._get()
        self.secs = max(0.0, self.secs - len(item[1]) / SR)
        return item


class Waiting:
    """Speech a model failed on, or that only the rewrite model ("2b") can take while that isn't
    loaded. Each piece gets a second try with the model it needs, once that model was loaded
    again or did other work in between; one model's trouble doesn't use up the other's try.
    Bounded: two tries per model, a few minutes, ten minutes of audio."""
    READY_S = 300          # this long with the model there and nothing it worked on: too old to add
    TOTAL_S = 600          # and never older than this (loading a model again waits 5 minutes at most)
    AUDIO_S = 600

    def __init__(self, clock=None):
        self.clock, self.items = clock or (lambda: time.time()), []
        self.epoch = {"live": 0, "2b": 0}

    def worked(self, model: str):
        self.epoch[model] += 1

    def loaded(self, model: str):
        self.epoch[model] += 1
        for e in self.items:
            if e["need"] == model:
                e["at"] = self.clock()

    def _add(self, item, model, e):
        e = e or {"item": item, "born": self.clock(), "tries": {"live": 0, "2b": 0}}
        e.update(need=model, at=self.clock(), epoch=self.epoch[model])
        self.items.append(e)
        while len(self.items) > 1 and sum(len(x["item"][1]) for x in self.items) > self.AUDIO_S * SR:
            self._drop([self.items[0]], "too much is waiting")

    def failed(self, item, model: str, e: dict | None = None) -> bool:
        """`model` failed on it. True: that was its first failure on that model."""
        e = e or {"item": item, "born": self.clock(), "tries": {"live": 0, "2b": 0}}
        e["tries"][model] += 1
        if e["tries"][model] < 2:
            self._add(item, model, e)
            return True
        print(f"{len(item[1]) / SR:.1f} s of speech couldn't be transcribed and was left out", flush=True)
        return False

    def hold(self, item, e: dict | None = None):
        """For the rewrite model, which is being loaded."""
        self._add(item, "2b", e)

    def off(self, model: str):
        self._drop([e for e in self.items if e["need"] == model], "its model was turned off")

    def _drop(self, which, why):
        if which:
            self.items = [e for e in self.items if not any(e is x for x in which)]
            print(f"{sum(len(e['item'][1]) for e in which) / SR:.1f} s of speech was left out: {why}", flush=True)

    def next(self, ready) -> dict | None:
        """The oldest piece one of the `ready` models can try now."""
        now = self.clock()
        self._drop([e for e in self.items if now - e["born"] > self.TOTAL_S or (e["need"] in ready and now - e["at"] > self.READY_S)], "it waited too long")
        for e in self.items:
            if e["need"] in ready and self.epoch[e["need"]] > e["epoch"]:
                self.items = [x for x in self.items if x is not e]
                return e
        return None


def drain(q: queue.Queue, hub, limit: float) -> bool:
    """Give speech already heard a moment to be transcribed before the server stops."""
    end = time.time() + limit
    while time.time() < end:
        if not getattr(hub, "model_ready", False):
            return False                              # nothing would come of waiting
        if q.empty() and hub.busy_t0 is None:
            time.sleep(0.05)                          # (between taking one and marking it busy)
            if q.empty() and hub.busy_t0 is None:
                return True
        time.sleep(0.05)
    return False


def transcriber(q: queue.Queue, writer: Writer, hub: Hub, language: str | None, language_forced: bool = False):
    """Transcribes queued utterances. Switches models live when hub.want changes
    (utterances wait in the queue while the new model loads)."""
    import gc
    from concurrent.futures import ThreadPoolExecutor
    # Own-voice detection runs on the CPU next to transcription (on the GPU
    # with MLX/torch), so it adds no wait; one worker keeps it in order.
    try:
        from voiceprint import Voiceprints
        voices = Voiceprints()
    except Exception as e:               # missing file or onnxruntime: transcribe without it
        print("Own-voice detection off:", e, flush=True)
        voices = None
    voice_pool = ThreadPoolExecutor(1)
    current, model_run = None, None
    refine_cur, refine_run = None, None
    refine_lang = None                   # the language the rewrite model was loaded for (2B is English-only on "en", else the same)
    loader: dict = {}                    # background load of the rewrite model
    loader_lock = threading.Lock()
    waiting = hub.waiting = Waiting()    # speech a model failed on, for its second try
    bad = 0                              # failures of the live model in a row
    broke = 0                            # times in a row the model had to be loaded again
    broke_2b = 0                         # times in a row the rewrite model failed
    second = None                        # what waited and is tried now
    drop_2b = False                      # it was just let go of: its memory is still to be freed
    def rewrite_failed(e):
        """Three in a row: load it again. Three more: leave it off (live lines go on without it)."""
        nonlocal broke_2b, drop_2b, refine_run, refine_cur
        broke_2b += 1
        if broke_2b % 3:
            return
        refine_run, refine_cur, hub.refine_id, drop_2b = None, None, None, True
        hub.refine_q.clear()
        if broke_2b >= 6:
            broke_2b = 0
            waiting.off("2b")
            hub.model_error = f"The rewrite model stopped working ({str(e)[:120]}), so lines aren't being rewritten."
            hub.want_refine = None
    def free_memory(engine):
        gc.collect()
        try:
            if engine == "mlx":
                sys.modules["mlx.core"].clear_cache()
            elif engine == "torch":
                sys.modules["torch"].cuda.empty_cache()
        except Exception:
            pass
    def drop_loader():
        with loader_lock:
            old_run = loader.pop("run", None)
            old_tg = loader.get("target")
            seq = loader.get("seq", 0) + 1
            loader.clear(); loader["seq"] = seq
        hub.refine_loading = None
        if old_run is not None:
            del old_run
            free_memory(old_tg[1] if old_tg else hub.engine)
    while True:
        # One bad moment (a full disk, a model error, a bug) must not end this thread:
        # the server would keep taking audio and never write another line.
        try:
            lang = "en"      # English only (the --language flag still reaches Whisper/Qwen test models below)
            want = (*hub.want, lang)                          # (id, engine, repo, language)
            if want != current and refine_cur and want[:3] == refine_cur and refine_run \
                    and (refine_lang == "en") == (lang == "en"):
                # Both -> 2B only: the rewrite model is already loaded; make it the live one.
                model_run, refine_run, refine_cur, hub.refine_id = refine_run, None, None, None
                hub.refine_q.clear()
                current = want
                hub.model_id, hub.engine, hub.model = want[0], want[1], want[2]
                hub.model_ready, hub.loading, hub.model_error = True, None, None
                free_memory(hub.engine)
                print("Model ready (the 2B rewrite model is now live).", flush=True)
            if want != current:
                mid, engine, repo, lang = want
                language = None if lang == "auto" else lang
                with loader_lock:
                    l_target = loader.get("target")
                    l_lang = loader.get("lang")
                if l_target and (hub.want_refine is None or l_target != hub.want_refine or (l_lang == "en") != (language == "en")):
                    drop_loader()
                if refine_run is not None and (hub.want_refine is None or (refine_lang == "en") != (language == "en")):
                    # free the rewrite model first (also when English only was turned on or off:
                    # it reloads for that; 2B is the same for every other language)
                    refine_run, refine_cur, hub.refine_id = None, None, None
                    hub.refine_q.clear()
                    free_memory(engine)
                hub.model_ready, hub.loading = False, mid
                print(f"Loading {repo} on {engine} (first run downloads it)…", flush=True)
                try:
                    new_run = load_engine(engine, repo, language)
                    new_run(np.zeros(SR, dtype=np.float32))  # warm up
                except Exception as e:
                    print("model load failed:", e, flush=True)
                    hub.model_error = load_problem(mid, e, again=current is None)
                    if current is None:            # nothing loaded yet: try again in a while (a download can come back)
                        hub.loading = None
                        new_run = None
                        time.sleep(30)
                        continue
                    hub.want = current[:3]                    # fall back to the previous model
                    if hub.want_refine and hub.want_refine[0] == hub.want[0]:
                        hub.want_refine = None                # it is the live one again: not a second copy for rewriting
                    hub.model_ready, hub.loading = True, None
                    continue
                model_run, new_run = new_run, None   # (no second reference keeping the old model in memory)
                current = want
                hub.model_id, hub.engine, hub.model = mid, engine, repo
                hub.model_ready, hub.loading, hub.model_error = True, None, None
                bad = 0; waiting.loaded("live")
                hub.audio_s = hub.proc_s = 0.0; hub.latency.clear()
                gc.collect()
                try:
                    if engine == "mlx":
                        sys.modules["mlx.core"].clear_cache()
                    elif engine == "torch":
                        sys.modules["torch"].cuda.empty_cache()
                except Exception:
                    pass
                print("Model ready.", flush=True)
            # The 2B rewrite pass: loaded when both models are on, dropped when not.
            if drop_2b:
                drop_2b = False
                free_memory(hub.engine)
            target = hub.want_refine
            if target is None:
                waiting.off("2b")                # (also when it was turned off while loading)
            if target != refine_cur:
                with loader_lock:
                    l_target = loader.get("target")
                    l_done = loader.get("done")
                if target is None:
                    if l_target:
                        drop_loader()
                    if refine_run is not None or refine_cur is not None:
                        refine_run, refine_cur, hub.refine_id = None, None, None
                        hub.refine_q.clear()
                        free_memory(hub.engine)
                elif l_target != target:
                    # Load (and on first use download) 2B in the background: live lines keep coming.
                    if l_target:
                        drop_loader()
                    with loader_lock:
                        lid = loader.get("seq", 0) + 1
                        loader.clear(); loader.update(target=target, seq=lid, active=lid, lang=language)
                    hub.refine_loading = target[0]
                    def load_refine(tg=target, lg=language, my=lid):
                        try:
                            print(f"Loading {tg[2]} for the rewrite pass…", flush=True)
                            if tg[1] == "mlx":
                                # MLX ties a model to the thread that loads it: only download here
                                # (the slow part); the transcriber thread loads it, in seconds.
                                from huggingface_hub import snapshot_download
                                snapshot_download(tg[2])
                                with loader_lock:
                                    if loader.get("active") == my:
                                        loader.update(done=True, run=None, target=tg, lang=lg)
                            else:
                                loaded = load_engine(tg[1], tg[2], lg)
                                with loader_lock:
                                    if loader.get("active") == my:
                                        loader.update(done=True, run=loaded, target=tg, lang=lg)
                                        loaded = None
                                if loaded is not None:
                                    del loaded
                                    free_memory(tg[1])
                        except Exception as e:
                            with loader_lock:
                                if loader.get("active") == my:
                                    loader.update(done=True, error=load_problem(tg[0], e), target=tg)
                    threading.Thread(target=load_refine, daemon=True).start()
                elif l_done:
                    with loader_lock:
                        l_err = loader.get("error")
                        l_run = loader.pop("run", None)
                        l_lang = loader.get("lang")
                        seq = loader.get("seq", 0) + 1
                        loader.clear(); loader["seq"] = seq
                    hub.refine_loading = None
                    if l_err:
                        print("rewrite model failed:", l_err, flush=True)
                        hub.model_error = l_err
                        hub.want_refine = None
                    elif l_run is not None and (l_lang == "en") != (language == "en"):
                        del l_run
                        free_memory(target[1])                                 # English only changed while loading: load again
                    else:
                        run = None
                        try:
                            run = l_run or load_engine(target[1], target[2], language)
                            l_run = None
                            run(np.zeros(SR, dtype=np.float32))                # warm up here, on this thread
                            refine_run, refine_cur, hub.refine_id, refine_lang = run, target, target[0], language
                            run = None                                     # (else turning 2B off later can't free it)
                            waiting.loaded("2b")
                            if str(hub.model_error or "").startswith(("The rewrite model", target[0] + ":")):
                                hub.model_error = None                     # (it works again)
                            print("Rewrite pass ready.", flush=True)
                        except Exception as e:
                            if run is not None or l_run is not None:
                                run = l_run = None
                                free_memory(target[1])
                            hub.model_error = load_problem(target[0], e); hub.want_refine = None
            else:
                with loader_lock:
                    stale = bool(loader.get("target") and loader.get("target") != target)
                if stale:
                    drop_loader()      # turned off again while it was loading
            writer.flush_md()
            # Live lines first; the rewrite pass uses the time in between.
            if refine_run and hub.refine_q and q.empty():
                it = hub.refine_q.popleft()
                if time.time() - it["queued"] < 60:
                    try:
                        try:
                            res2 = refine_run(it["audio"]) or ""
                            broke_2b = 0
                            waiting.worked("2b")
                        except Exception as e:
                            rewrite_failed(e)
                            raise
                        text2 = tidy((res2["text"] if isinstance(res2, dict) else res2).strip())
                        old_text = " ".join(r["text"] for r in it["lines"])
                        if text2 and text2.lower() not in HALLUCINATIONS and text2 != old_text:
                            writer.replace(it["lines"], refined_parts(text2, it))
                            hub.refined += 1
                    except Exception as e:
                        print("rewrite error:", e, flush=True)
                writer.flush_md()
                continue
            try:
                # (taking turns: what was missed must not hold up what is being said now)
                second = None if second and not q.empty() else waiting.next({"live", "2b"} if refine_run else {"live"})
                item = second["item"] if second else q.get(timeout=0.5)
                t0, audio, who, uid, ch = item[:5]
                marks = item[5] if len(item) > 5 else [(0, t0)]
                vp_slice = getattr(marks, "vp_slice", None)
                if in_deleted_call(t0, (ch or {}).get("id")):
                    continue                     # its call was deleted before this had a line
                hub.busy_t0 = t0
            except queue.Empty:
                continue
            vp_audio = audio[vp_slice[0]:vp_slice[1]] if vp_slice else audio
            vp_secs = len(vp_audio) / SR
            voice = voice_pool.submit(voices.embed, vp_audio) if voices and len(vp_audio) >= int(SR * 0.52) else None
            try:
                started = time.time()
                res, used_2b = "", False
                for_2b = bool(second) and second["need"] == "2b"      # (the live model did its part before)
                if not for_2b:
                    res = model_run(audio) or ""
                    bad = broke = 0; waiting.worked("live")
                    for_2b = isinstance(res, dict) and bool(res.get("foreign"))
                if for_2b and refine_run:
                    # 470M heard another language: ask 2B, which can only write English, right away
                    try:
                        res = refine_run(audio) or ""
                        used_2b, broke_2b = True, 0
                        waiting.worked("2b")
                        if res:
                            print(f"  2B instead: {(res['text'] if isinstance(res, dict) else res)[:60]!r}", flush=True)
                    except Exception as e:        # 2B's trouble, not the live model's
                        print("rewrite error:", e, flush=True)
                        res = ""
                        if waiting.failed(item, "2b", second):       # (its second try says nothing new about the model)
                            rewrite_failed(e)
                elif for_2b and hub.want_refine:
                    res = ""; waiting.hold(item, second)             # it is being loaded
                text = (res["text"] if isinstance(res, dict) else res).strip()
                hub.proc_s += time.time() - started
                hub.audio_s += len(audio) / SR
                hub.latency.append(max(0.0, time.time() - to_clock(marks, len(audio) / SR) / 1000))   # (skipped silence counts)
            except Exception as e:  # keep running on one bad chunk
                print("transcribe error:", e, flush=True)
                hub.busy_t0 = None
                waiting.failed(item, "live", second)
                bad += 1
                if bad >= 3:
                    # Not one bad chunk: the model itself stopped working (a graphics card lost after
                    # sleep, say). Say so, load it again, and give it the speech it missed.
                    print("The speech model stopped working; loading it again.", flush=True)
                    model_run, current = None, None
                    hub.model_ready, hub.loading = False, want[0]
                    hub.model_error = f"{want[0]} stopped working ({str(e)[:120]}). Loading it again."
                    end = time.time() + (min(5 * 2 ** broke, 300) if broke else 0)
                    while time.time() < end and hub.want[:3] == want[:3]:       # (picking another model doesn't wait)
                        time.sleep(0.2)
                    broke += 1
                continue
            if not text or tidy(text).lower() in HALLUCINATIONS:
                hub.busy_t0 = None
                continue
            if not current_settings()["splitLines"]:
                parts = [(text, 0.0, len(audio) / SR)]
            else:
                parts = split_timed(res["pieces"]) if isinstance(res, dict) and res.get("pieces") else split_by_text(text, len(audio) / SR)
            keep = [(p, a, b) for p, a, b in ((tidy(p), a, b) for p, a, b in parts) if p and p.lower() not in HALLUCINATIONS]
            bg = False
            if voice and keep:              # only speech that became a line shapes the voices (not music or noise)
                try:
                    bg = voices.judge(uid or who, voice.result(timeout=10), vp_secs)
                except Exception as e:      # never lose a line over this
                    print("voiceprint error:", e, flush=True)
            written = []
            with JSONL_LOCK:                 # (a delete waits, or is done and seen here)
                if in_deleted_call(t0, (ch or {}).get("id")):
                    hub.busy_t0 = None
                    continue
                for part, a, b in keep:
                    start = to_clock(marks, a)
                    written.append(writer.write(start, max(0.3, (to_clock(marks, b) - start) / 1000), uid, who, part, ch, bg))
            if refine_run and written and not used_2b and not any(w.get("_dup") for w in written):   # (2B already wrote it; or the other computer did)
                while hub.refine_q and time.time() - hub.refine_q[0]["queued"] >= 60:
                    hub.refine_q.popleft()                 # too late to rewrite, and never reached while live lines queue up
                hub.refine_q.append({"t0": t0, "audio": audio, "marks": marks, "lines": written, "queued": time.time()})
            hub.busy_t0 = None
        except Exception as e:
            import traceback
            print("transcriber error (carrying on):", type(e).__name__, e, flush=True)
            traceback.print_exc()
            hub.busy_t0 = None
            time.sleep(0.5)


def refined_parts(text: str, it: dict) -> list[tuple[float, float, str]]:
    """Times for the rewritten text: if it splits into as many sentences as the
    live lines, keep each live line's timing; otherwise share the utterance's
    span by text length."""
    lines, audio_s = it["lines"], len(it["audio"]) / SR
    sents = split_by_text(text, audio_s) if current_settings()["splitLines"] else [(text, 0.0, audio_s)]
    if len(sents) == len(lines):
        return [(r["t"], r["end"], s[0]) for r, s in zip(lines, sents)]
    lo, hi = min(r["t"] for r in lines), max(r["end"] for r in lines)
    clamp = lambda x: min(max(x, lo), hi)
    return [(clamp(to_clock(it["marks"], a)), clamp(to_clock(it["marks"], b)), s) for s, a, b in sents]


# ---------------------------------------------------------------- websocket
# ---------------------------------------------------------------- sync (two installs, e.g. a Mac and a PC)
# The desktop app moves data between the machines (app/desktop/sync.js); the merge
# rules are in sync.py. Here: what this machine has (manifest, keys, records,
# snapshot), and taking in what the other machine sent (import), with every cache
# that depends on it put right.
QA_JUDGE = None
HUB = None


def sync_dir() -> Path:
    d = TRANSCRIPTS.parent / "sync"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _read_json(path: Path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return default
    except Exception:
        return None                                   # unreadable right now (mid-write): skip, never treat as empty


def _write_json(path: Path, obj, indent=None):
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=indent), encoding="utf-8")
    swap_in(tmp, path)


_DELETIONS_CACHE: tuple = (None, [])                 # ((mtime_ns, size), entries): the log only grows, read once per change


def sync_deletions() -> list[dict]:
    """Every deletion logged for sync. Read again only when the file has changed (it is
    asked for on every sync request, and grows with every delete). Entries are shared:
    read them, don't change them."""
    global _DELETIONS_CACHE
    f = sync_dir() / "deleted.jsonl"
    try:
        st = f.stat()
    except FileNotFoundError:
        return []
    stamp = (str(f), st.st_mtime_ns, st.st_size)
    if _DELETIONS_CACHE[0] == stamp:
        return list(_DELETIONS_CACHE[1])
    out = []
    for line in read_lines(f):
        try:
            e = json.loads(line)
        except ValueError:
            continue
        if isinstance(e, dict) and e.get("id"):
            out.append(e)
    _DELETIONS_CACHE = (stamp, out)
    return list(out)


def sync_log_deletion(kind, key, ranges, keys, touched, at=None):
    """Log a deletion so the other machine deletes the same lines. Call with JSONL_LOCK held."""
    at = at or int(time.time() * 1000)
    e = {"id": os.urandom(6).hex(), "at": at, "kind": kind, "key": key, "ranges": ranges, "keys": keys,
         "forgets": [[u, int(t), at] for u, t in (touched or {}).items()]}
    append_jsonl(sync_dir() / "deleted.jsonl", [e])      # (a line cut off by a crash mustn't swallow this one)
    _drop_aliases(ranges)
    return e


# Aliases: lines the other machine has that this one holds as its own copy (both
# heard the same speech), or that were already replaced there when they arrived.
# day -> {key: [t, channel, the local line's key or None]}. They count as present.
def _aliases() -> dict:
    a = _read_json(sync_dir() / "aliases.json", {})
    if not isinstance(a, dict):
        return {}
    return {d: (v if isinstance(v, dict) else {k: [None, None, None] for k in v}) for d, v in a.items() if isinstance(v, (dict, list))}


def _drop_aliases(ranges):
    if not ranges:
        return
    al = _aliases()
    changed = False
    for d, m in al.items():
        for k in [k for k, v in m.items() if isinstance(v, list) and v and isinstance(v[0], (int, float))
                  and sync.in_ranges({"t": v[0], "ch": v[1]}, ranges, slack=sync.DUP_MS)]:
            m.pop(k); changed = True
    if changed:
        _write_json(sync_dir() / "aliases.json", al)


def _raw_day(day: str) -> list[dict]:
    out = []
    jl = TRANSCRIPTS / f"{day}.jsonl"
    if jl.exists():
        for line in read_lines(jl):
            try:
                r = json.loads(line)
            except ValueError:
                continue
            if isinstance(r, dict) and isinstance(r.get("t"), (int, float)):
                out.append(r)
    return out


_sync_keys_cache: dict = {}


def sync_day_keys(day: str, aliases: dict | None = None) -> set:
    jl = TRANSCRIPTS / f"{day}.jsonl"
    try:
        st = jl.stat(); stamp = (st.st_mtime_ns, st.st_size)
    except OSError:
        stamp = None
    hit = _sync_keys_cache.get(day)
    if not hit or hit[0] != stamp:
        hit = (stamp, {sync.rec_key(r) for r in _raw_day(day)})
        _sync_keys_cache[day] = hit
    return hit[1] | set((aliases if aliases is not None else _aliases()).get(day, {}))


def jsonl_days() -> list[str]:
    return sorted(f.stem for f in TRANSCRIPTS.glob("*.jsonl") if DAY_NAME.fullmatch(f.stem))


def _prune_qa_day(d: str, gone_ids: list):
    """Drop deleted question ids from <day>.qa.json and in-memory QA cache so sync doesn't loop."""
    ids = {i for i in gone_ids if i}
    if not ids:
        return
    p = TRANSCRIPTS / f"{d}.qa.json"
    if not p.exists() and not (QA_JUDGE and d in QA_JUDGE.res):
        return
    try:
        lock = QA_JUDGE.save_lock if QA_JUDGE else None
        if lock:
            lock.acquire()
        try:
            got = QA_JUDGE.res.get(d) if QA_JUDGE and d in QA_JUDGE.res else _read_json(p, {})
            if not isinstance(got, dict) or not (ids & set(got)):
                return
            for q in ids:
                got.pop(q, None)
            if QA_JUDGE and d in QA_JUDGE.res:
                QA_JUDGE.res[d] = got
            if p.exists():
                tmp = p.with_suffix(".qa.tmp")
                tmp.write_text(json.dumps(got), encoding="utf-8")
                swap_in(tmp, p)
        finally:
            if lock:
                lock.release()
    except OSError:
        pass


def _qa_all() -> dict:
    gone = {k for e in sync_deletions() for k in e.get("keys") or []}
    out = {}
    for f in TRANSCRIPTS.glob("*.qa.json"):
        v = _read_json(f, {})
        if isinstance(v, dict) and v:
            clean = {q: r for q, r in v.items() if q not in gone} if gone else v
            if clean:
                out[f.name[:10]] = clean
    return out


def _study_sync() -> dict:
    st = load_study()
    return {"tests": st.get("tests", {}), "cleared": st.get("cleared", {})}


def _presence_own() -> list[dict]:
    pr = HUB.presence if HUB else None
    if not pr:
        return []
    with pr.lock:
        return [dict(r) for r in pr.closed]


SYNC_PARTS = ["people", "names", "qa", "merges", "archive", "personas", "study", "presence", "deleted"]


# What the other computer was handed in the round it is running: what it sends back was worked out
# from that, so that is what a change made here since is measured against.
_SERVED: dict[str, dict] = {}
_LISTS_LOCK = threading.RLock()       # one at a time: what hands out, takes in or settles the merged lists (taken before JSONL_LOCK)


def lists_turn(fn):
    @functools.wraps(fn)
    def turn(*a, **k):
        with _LISTS_LOCK:
            return fn(*a, **k)
    return turn


def _hub_sync_snap() -> tuple[dict, dict, list]:
    """Fast in-memory snapshot of event-loop-owned dicts (no disk I/O)."""
    if not HUB:
        return {}, {}, []
    people = {u: dict(v, usernames=list(v.get("usernames") or []), names=list(v.get("names") or []), nicks=list(v.get("nicks") or []))
              for u, v in HUB.people_dir.items() if isinstance(v, dict)}
    names = dict(HUB.names)
    peer = []
    if HUB.presence:
        with HUB.presence.lock:
            peer = HUB.presence._peer_stints()
    return people, names, peer


@lists_turn
def sync_serve_parts(names: list[str], peer: str, *, snap=None) -> dict:
    """sync_parts for the other computer."""
    with JSONL_LOCK:
        out, base = sync_parts(names, snap=snap), _read_json(_base_file(peer), {}) or {}
        # how many times each list has arrived here: if a round broke off right after they did, only this side knows
        out["pushes"] = base.get("pushes") or {}
        for k in base.get("reset", []):
            out.pop(k, None)                     # started over here: theirs comes in first (see keep_damaged)
        _SERVED[peer] = {k: out[k] for k in ("merges", "archive") if k in out}
    return out


def sync_parts(names: list[str] | None = None, *, snap=None) -> dict:
    want = set(names or SYNC_PARTS)
    out = {}
    if "people" in want and (snap is not None or HUB): out["people"] = snap[0] if snap is not None else HUB.people_dir
    if "names" in want and (snap is not None or HUB): out["names"] = snap[1] if snap is not None else HUB.names
    if "qa" in want: out["qa"] = _qa_all()
    # (an unreadable file is left out, not sent as empty: the other machine would take
    #  that as everything removed)
    if "merges" in want and not json_unreadable(merges_path(), "groups"): out["merges"] = merge_groups()
    if "archive" in want and not json_unreadable(archive_path(), "keys"): out["archive"] = sorted(archived_keys())
    if "personas" in want and PERSONA_BOOK:
        with PERSONA_BOOK.lock:
            out["personas"] = json.loads(json.dumps(PERSONA_BOOK.data))
    if "study" in want: out["study"] = _study_sync()
    if "presence" in want and (not (HUB and HUB.presence) or HUB.presence._ensure_loaded()): out["presence"] = _presence_own()
    if "deleted" in want: out["deleted"] = sync_deletions()
    return out


def sync_snapshot() -> dict:
    """Copies of the shared data, taken on the event loop (the thread that changes them),
    so hashing them on another thread never meets a dict that is being changed."""
    snap = _hub_sync_snap()
    p = sync_parts(snap=snap)
    if HUB and HUB.presence:
        p["_peer"] = snap[2]
    return p


def _part_hashes(p: dict) -> dict:
    """Hashes of what both machines end up sharing, so equal data means equal hashes
    (a name each machine keeps its own way, when a username was first seen, or each one's own voice stints, don't count)."""
    people = {u: {**{k: x for k, x in v.items() if k != "username_at"}, **{k: sorted(v.get(k) or []) for k in ("usernames", "names", "nicks")}} for u, v in (p.get("people") or {}).items() if isinstance(v, dict)}
    peer = p.get("_peer") or []
    return {
        "people": sync.canon_hash(people),
        "names": sync.canon_hash(sorted(p.get("names") or {})),
        "qa": sync.canon_hash({d: sorted(v) for d, v in (p.get("qa") or {}).items()}),
        "merges": sync.canon_hash(sorted(sorted(g) for g in p.get("merges") or [])),
        "archive": sync.canon_hash(p.get("archive") or []),
        "personas": sync.canon_hash(p.get("personas") or {}),
        "study": sync.canon_hash(p.get("study") or {}),
        "presence": sync.canon_hash([[r["u"], r["c"], r["s"], r["e"]] for r in sync.presence_union(p.get("presence") or [], peer)]),
        "deleted": sync.canon_hash(sorted(e["id"] for e in p.get("deleted") or [])),
    }


def sync_manifest(snap: dict) -> dict:
    al = _aliases()
    days = {d: sync.day_hash(sync_day_keys(d, al)) for d in jsonl_days()}
    inbox = sync_dir() / "inbox"; inbox.mkdir(exist_ok=True)
    return {"version": 1, "days": days, "parts": _part_hashes(snap), "inbox": str(inbox)}


def sync_records(day: str) -> list:
    return [[sync.rec_key(r), r] for r in _raw_day(day)]


def _md_cut(d: str, stretches: list, stamp: str, kept: set = frozenset()) -> int:
    """Take lines inside these (start, end, channel name or None) stretches out of a day's .md transcript."""
    md = TRANSCRIPTS / f"{d}.md"
    if not md.exists() or not stretches:
        return 0
    lines = read_lines(md)
    clock = md_clock(d, [m for m in map(MD_LINE.match, lines) if m], _raw_day(d))      # (the .jsonl still has what goes)
    out, gone, skip_blank = [], [], False
    for line in lines:
        m = MD_LINE.match(line)
        if m:
            if md_hit(clock(m), m, stretches, kept):     # .md has 1-second timestamps; same channel only
                gone.append(line); skip_blank = True; continue
        if skip_blank and line == "":
            skip_blank = False; continue
        skip_blank = False
        out.append(line)
    if gone:
        copy = to_trash(f"{d}-deleted-{stamp}.md", "\n\n".join(gone) + "\n")
        try:
            tmp = md.with_suffix(".md.tmp"); tmp.write_text("\n".join(out) + "\n", encoding="utf-8"); swap_in(tmp, md)
        except BaseException:
            copy.unlink(missing_ok=True)     # the .md is as it was
            raise
    return len(gone)


def _apply_deletion(e: dict, trash_tag: str) -> dict:
    touched: dict[str, int] = {}
    extra_keys: list[str] = []
    try:
        return _apply_deletion_days(e, trash_tag, touched, extra_keys)
    except BaseException:                         # it stopped halfway: the days that did go aren't seen again next time
        lines_went(touched)
        if extra_keys:
            try:
                sync_log_deletion("call", e.get("key"), [], extra_keys, {})
            except OSError:
                pass
        if touched and e.get("kind") != "forget":
            try:
                sync_log_deletion("forget", e.get("key"), [], [], touched)
            except OSError:
                pass
        raise


def _apply_deletion_days(e: dict, trash_tag: str, touched: dict, extra_keys: list) -> dict:
    """Delete here what a deletion on the other machine took away: its lines by key, its
    stretches, and this machine's own copy of the same call (or channel, or server), which
    can start a little earlier or end a little later than the other machine's.
    The widening stays on this machine (the logged entry keeps the sender's own stretches),
    so lines the sender kept are never refused when they arrive later."""
    keys = set(k for k in (e.get("keys") or []) if isinstance(k, str))
    num = lambda v: isinstance(v, (int, float)) and not isinstance(v, bool)
    ranges = [list(x) for x in e.get("ranges") or [] if isinstance(x, list) and len(x) == 3 and num(x[0]) and num(x[1])]
    kind, key, at = e.get("kind"), e.get("key"), e.get("at") or 0
    forgets = {}
    for f in e.get("forgets") or []:
        try:
            forgets.setdefault(str(f[0]), []).append((int(f[1]), int(f[2])))
        except (TypeError, ValueError, IndexError):
            pass
    if not keys and not ranges and kind not in ("channel", "server"):
        return {"lines": 0, "touched": {}, "lines_touched": {}, "forgets": forgets, "extra_keys": []}      # a forget: reads only
    EDGE = 5 * 60000                                  # how far past the sender's own stretch this machine's copy may reach
    sent_ranges = list(ranges)                        # the sender's own stretches, before widening
    if kind in ("channel", "server", "call"):
        parts = merged_id_of()
        extra = []
        for d in all_days():
            for c in day_data(d)[1]:
                if kind in ("channel", "server"):
                    if group_match(c, kind, key, parts) and c["start"] <= at:
                        extra.append([c["start"], min(c["end"], at), c["ch"]])
                else:
                    for rs, re_, rc in ranges:
                        if rc and c["ch"] and rc == c["ch"] and c["start"] - sync.DUP_MS <= re_ and rs <= c["end"] + sync.DUP_MS:
                            # (never past the moment it was deleted: what was said later is a new call)
                            if not at or c["start"] <= at:
                                extra.append([max(c["start"], rs - EDGE), min(c["end"], re_ + EDGE, at or re_ + EDGE), c["ch"]])
        ranges = ranges + [x for x in extra if x not in ranges]
    n = 0
    ch_names = {c["ch"]: c.get("chName") for d0 in all_days() for c in day_data(d0)[1] if c.get("ch")}   # channel id -> its name here
    stamp = trash_stamp("-" + trash_tag)
    for d in all_days():
        jl = TRANSCRIPTS / f"{d}.jsonl"
        day0 = dt.datetime.strptime(d, "%Y-%m-%d").timestamp() * 1000
        if not any(s <= day0 + 2 * 86400000 and en >= day0 - 86400000 for s, en, _ in ranges) and keys.isdisjoint(sync_day_keys(d, {})):
            continue                                  # nothing of it on this day: don't read the whole history for each deletion
        # (a channel this machine has no lines of has none in the .md either)
        stretches = [(s, en, ch_names.get(c) if c else None) for s, en, c in ranges if not c or ch_names.get(c)]
        kept: set = set()
        keep, gone, gone_ids, day_extra, who = [], [], [], [], {}
        if jl.exists() and (keys or ranges):
            def hit(r):
                return sync.rec_key(r) in keys or sync.in_ranges({**r, "t": line_start(r)}, ranges, slack=sync.DUP_MS if not r.get("tomb") else 0)
            stays = [r for r in _raw_day(d) if not hit(r)]
            kept_ids, kept = {r.get("id") for r in stays if not r.get("tomb")}, md_marks(stays)
            for line in read_lines(jl):
                try:
                    r = json.loads(line)
                except ValueError:
                    keep.append(line); continue
                if not good_rec(r):
                    keep.append(line); continue
                if hit(r) and not tomb_needed(r, kept_ids):
                    gone.append(line)
                    gone_ids.append(r.get("id"))
                    if not r.get("tomb") and sync.rec_key(r) not in keys and not sync.in_ranges(r, sent_ranges, slack=sync.DUP_MS):
                        day_extra.append(sync.rec_key(r))
                    if not r.get("tomb"):
                        stretches.append((r["t"], r.get("end", r["t"]), r.get("chName")))
                        if r.get("user"):
                            who[r["user"]] = min(who.get(r["user"], r["t"]), r["t"])
                else:
                    keep.append(line)
        copy = to_trash(f"{d}-deleted-{stamp}.jsonl", "\n".join(gone) + "\n") if gone else None
        n_md = cut_day(d, jl, keep, gone, gone_ids, stretches, stamp, kept, copy)      # as in _delete_group
        _prune_qa_day(d, gone_ids)
        extra_keys.extend(day_extra)
        for u, t in who.items():
            touched[u] = min(touched.get(u, t), t)
        n += len(gone) if jl.exists() else n_md
    _drop_aliases(ranges)
    return {"lines": n, "touched": touched, "lines_touched": dict(touched), "forgets": forgets, "extra_keys": extra_keys}


# Lines that came from the other machine in the last 15 minutes, per person: if this
# machine transcribes the same speech later (it was behind), it keeps one copy.
SYNC_RECENT: dict[str, list] = {}


def sync_recent_dup(rec: dict) -> dict | None:
    lst = SYNC_RECENT.get(rec.get("user") or "")
    if not lst:
        return None
    cutoff = time.time() * 1000 - 15 * 60000
    lst[:] = [x for x in lst if x["t"] >= cutoff and not x.get("_used")]
    for x in lst:
        if sync.same_speech(rec, x):
            x["_used"] = True
            return x
    return None


def sync_alias(day: str, key: str, t, ch, matched):
    al = _aliases()
    al.setdefault(day, {})[key] = [t, ch, matched]
    _write_json(sync_dir() / "aliases.json", al)


def clean_deletion(e: dict):
    """A deletion from the other machine with anything malformed left out (None: nothing
    usable), so one bad entry can't be saved here and then trip every later sync."""
    num = lambda v: isinstance(v, (int, float)) and not isinstance(v, bool)
    lst = lambda k: e.get(k) if isinstance(e.get(k), list) else []
    if not isinstance(e.get("id"), str) or not isinstance(e.get("kind"), (str, type(None))) or not isinstance(e.get("key"), (str, type(None))):
        return None
    return {**e, "at": e["at"] if num(e.get("at")) else 0, "keys": [k for k in lst("keys") if isinstance(k, str)],
            "ranges": [x for x in lst("ranges") if isinstance(x, list) and len(x) == 3 and num(x[0]) and num(x[1]) and isinstance(x[2], (str, type(None)))],
            "forgets": [x for x in lst("forgets") if isinstance(x, list) and len(x) == 3 and isinstance(x[0], str) and num(x[1]) and num(x[2])]}


def sync_clean_rec(r):
    """A record from the other machine, checked: a copy safe to store, or None to skip it.
    (A newer or older version, or a bug there, must not stop the whole import, and a
    record this machine can't read must not be written where it would break a day.)"""
    if not isinstance(r, dict):
        return None
    t = r.get("t")
    if not isinstance(t, (int, float)) or isinstance(t, bool) or not (946684800000 <= t <= 4102444800000):   # 2000..2100
        return None
    if r.get("tomb"):
        rep = r.get("replaces")
        if not isinstance(rep, list) or not all(isinstance(i, str) for i in rep):
            return None
        return r
    if not isinstance(r.get("text"), str):
        return None
    # (Stored as sent otherwise: its key depends on these fields, and load_day copes with a
    # missing end or speaker.)
    for k in ("user", "id", "ch", "chName", "guild", "guildName", "speaker", "username"):
        if r.get(k) is not None and not isinstance(r[k], str):
            return None
    return r


def sync_import_records(bundle: dict, peer: str) -> dict:
    """Deletions first, then the other machine's lines this one is missing. Runs off the event loop."""
    import bisect
    tag = re.sub(r"[^a-z0-9]", "", peer.lower())[:12] or "peer"
    res = {"deleted": 0, "added": 0, "dupes": 0, "days": set(), "users": set(), "touched": {}, "forgets": {}}
    with JSONL_LOCK:
        mine = {e["id"] for e in sync_deletions()}
        for e in bundle["deleted"] if isinstance(bundle.get("deleted"), list) else []:
            if not isinstance(e, dict) or not isinstance(e.get("id"), str) or not e["id"] or e["id"] in mine:
                continue
            e = clean_deletion(e)
            if e is None:
                continue
            r = _apply_deletion(e, tag)
            res["deleted"] += r["lines"]
            extra_keys = r.pop("extra_keys", [])
            lines_touched = r.pop("lines_touched", {})
            for u, w in r.pop("forgets", {}).items():
                res["forgets"].setdefault(u, []).extend(w)
            for u, t in r["touched"].items():
                res["touched"][u] = min(res["touched"].get(u, t), t)
            append_jsonl(sync_dir() / "deleted.jsonl", [e])
            mine.add(e["id"])
            if extra_keys:
                # This machine's copy of that call ran longer than the sender's: tell it, by key,
                # which lines went here too, or ones it got from here before the deletion
                # (or gets from here this round) would live on there and come back.
                mine.add(sync_log_deletion("call", e.get("key"), [], extra_keys, {})["id"])
            if lines_touched and e.get("kind") != "forget":
                # reads this machine made from those lines before the deletion reached it go too
                mine.add(sync_log_deletion("forget", e.get("key"), [], [], lines_touched)["id"])
        dels = sync_deletions()
        dead_keys = {k for e in dels for k in e.get("keys") or [] if isinstance(k, str)}
        dead_ranges = [x for e in dels for x in e.get("ranges") or []
                       if isinstance(x, list) and len(x) == 3 and all(isinstance(v, (int, float)) for v in x[:2])]
        dead_groups = [(e["kind"], e.get("key"), e.get("at") or 0) for e in dels if e.get("kind") in ("channel", "server")]
        def dead_group(r):                            # a whole channel or server deleted: anything said there before
            return any(r["t"] <= at and ((kind == "channel" and ch_key(r) == key) or (kind == "server" and srv_key(r) == key))
                       for kind, key, at in dead_groups)
        raw = bundle.get("records") if isinstance(bundle.get("records"), list) else []
        incoming = [c for c in (sync_clean_rec(x[1]) for x in raw if isinstance(x, (list, tuple)) and len(x) == 2) if c]
        if not incoming:
            return res
        al = _aliases()
        local_days = jsonl_days()
        have = set()
        for d in local_days:
            have |= sync_day_keys(d, al)
        local_cache: dict[str, list] = {}
        def local(d):
            if d not in local_cache:
                local_cache[d] = _raw_day(d)
            return local_cache[d]
        day_of = lambda t: dt.datetime.fromtimestamp(t / 1000).strftime("%Y-%m-%d")
        tombs = [r for r in incoming if r.get("tomb")]
        lines_in = sorted((r for r in incoming if not r.get("tomb")), key=lambda r: r["t"])
        replaced_in = {i for r in tombs for i in r.get("replaces") or []}
        used = {v[2] for m in al.values() for v in m.values() if isinstance(v, list) and len(v) > 2 and v[2]}
        for m in al.values():                         # a line the other machine rewrote frees the copy it matched here
            for k, v in m.items():
                if k in replaced_in and isinstance(v, list) and len(v) > 2:
                    used.discard(v[2])
        writes: dict[str, list] = {}
        alias_add: dict[str, dict] = {}
        id_day: dict[str, str] = {}
        idx_cache: dict[str, dict] = {}
        def index(d):                                 # this machine's own live lines of a day, per person, by time
            if d not in idx_cache:
                recs = local(d)
                gone = {i for r in recs if r.get("tomb") for i in r.get("replaces") or []}
                by: dict[str, list] = {}
                for r in recs:
                    if r.get("id"):
                        id_day[r["id"]] = d
                    if r.get("tomb") or r.get("via") == tag or r.get("id") in gone or not r.get("user"):
                        continue
                    by.setdefault(r["user"], []).append((r["t"], sync.rec_key(r), r))
                for v in by.values():
                    v.sort(key=lambda x: x[0])
                idx_cache[d] = by
            return idx_cache[d]
        for rec in tombs:
            k = sync.rec_key(rec)
            if k in have or k in dead_keys:
                continue
            for d in local_days:
                index(d)
            targets = {id_day.get(i) for i in rec.get("replaces") or []} - {None}
            if not targets and (sync.in_ranges(rec, dead_ranges, slack=sync.DUP_MS) or dead_group(rec)):
                continue
            for td in targets or {day_of(rec["t"])}:
                writes.setdefault(td, []).append({**rec, "via": tag})
            have.add(k); res["added"] += 1
        for rec in lines_in:
            k = sync.rec_key(rec)
            d = day_of(rec["t"])
            if k in have or k in dead_keys or sync.in_ranges(rec, dead_ranges, slack=sync.DUP_MS) or dead_group(rec):
                continue
            if rec.get("id") in replaced_in:          # rewritten there already: hidden by its tomb, so just note it
                alias_add.setdefault(d, {})[k] = [rec["t"], rec.get("ch"), None]
                have.add(k); continue
            match = None
            for sd in sorted({d, day_of(rec["t"] - sync.DUP_MS), day_of(rec["t"] + sync.DUP_MS)}):
                lst = index(sd).get(rec.get("user") or "", [])
                i = bisect.bisect_left(lst, rec["t"] - sync.DUP_MS, key=lambda x: x[0])
                while i < len(lst) and lst[i][0] <= rec["t"] + sync.DUP_MS:
                    if lst[i][1] not in used and lst[i][2].get("id") not in replaced_in and sync.same_speech(rec, lst[i][2]):
                        match = lst[i][1]; break
                    i += 1
                if match:
                    break
            if match:
                alias_add.setdefault(d, {})[k] = [rec["t"], rec.get("ch"), match]
                used.add(match); have.add(k); res["dupes"] += 1
                continue
            rec = {**rec, "via": tag}
            writes.setdefault(d, []).append(rec)
            if rec.get("user"):
                res["users"].add(rec["user"])
                if rec["t"] >= time.time() * 1000 - 15 * 60000:
                    SYNC_RECENT.setdefault(rec["user"], []).append(rec)
            have.add(k); res["added"] += 1
        TRANSCRIPTS.mkdir(parents=True, exist_ok=True)
        for d, recs in writes.items():
            append_jsonl(TRANSCRIPTS / f"{d}.jsonl", recs)
            _day_cache.pop(d, None)
            res["days"].add(d)
        if alias_add:
            for d, m in alias_add.items():
                al.setdefault(d, {}).update(m)
            _write_json(sync_dir() / "aliases.json", al)
    return res


def _call_resolver():
    """A call id from the other machine -> this machine's id for that call (its calls can
    start a few seconds apart or sit on an adjacent local day in another time zone)."""
    calls = {d: day_data(d)[1] for d in all_days()}
    ids = {c["id"] for cs in calls.values() for c in cs}
    deleted = _deleted_stretches()
    def resolve(i):
        if i in ids:
            return i
        try:
            d, t = i.split("@"); t = int(t)
        except ValueError:
            return i
        hit = _call_at(calls.get(d, []), t, deleted)
        if hit:
            return hit["id"]
        try:
            dt_t = dt.datetime.fromtimestamp(t / 1000)
            adj = [dt_t.strftime("%Y-%m-%d"), (dt_t - dt.timedelta(days=1)).strftime("%Y-%m-%d"), (dt_t + dt.timedelta(days=1)).strftime("%Y-%m-%d")]
        except (OSError, OverflowError, ValueError):
            adj = []
        for cd in dict.fromkeys(adj):
            if cd != d and cd in calls:
                hit = _call_at(calls[cd], t, deleted)
                if hit:
                    return hit["id"]
        return i
    return resolve


def _base_file(peer: str, pending=False) -> Path:
    tag = re.sub(r"[^a-z0-9]", "", peer.lower())[:24] or "peer"
    return sync_dir() / f"base-{tag}{'.pending' if pending else ''}.json"


@lists_turn
def sync_commit(peer: str, names: list[str]):
    """The other machine has what this one merged: what both now hold is the base for next time.
    Only for the lists this round moved and put together here ("round"): one left waiting by an earlier
    round that broke off isn't agreed on by this."""
    with JSONL_LOCK:
        left = _read_json(_base_file(peer, pending=True), {}) or {}
        done = {k: v for k, v in left.items() if k in names and k in (left.get("round") or [])}
        if done:
            base = _read_json(_base_file(peer), {}) or {}
            base.update(done)
            _write_json(_base_file(peer), base)
            _drop_pending_base(peer, done)


@lists_turn
def sync_settle(peer: str, names: list[str], hashes: dict | None = None):
    """Both machines hold the same of these: that is the base (repairs a round that broke off)."""
    with JSONL_LOCK:
        now = {"study": _study_sync()}
        if not json_unreadable(merges_path(), "groups"): now["merges"] = merge_groups()
        if not json_unreadable(archive_path(), "keys"): now["archive"] = sorted(archived_keys())
        if hashes:                               # changed since the two were compared: that isn't what both hold
            have = _part_hashes(now)
            names = [k for k in names if hashes.get(k) == have.get(k)]
        done = [k for k in names if k in now]
        if not done:
            return
        for k in done:
            _SERVED.get(peer, {}).pop(k, None)
        base = _read_json(_base_file(peer), {}) or {}
        base.update({k: now[k] for k in done})
        base["reset"] = [k for k in base.get("reset", []) if k not in done]
        _write_json(_base_file(peer), base)
        _drop_pending_base(peer, done)


def _drop_pending_base(peer: str, names):
    """A round that broke off left its lists waiting: these are settled another way."""
    p = _base_file(peer, pending=True)
    left = _read_json(p, None)
    if isinstance(left, dict):
        left = {k: v for k, v in left.items() if k not in names}
        if set(left) - {"theirs", "round", "pushes"}:
            _write_json(p, left)
        else:
            p.unlink(missing_ok=True)


@contextmanager
def one_part(name: str):
    """Something odd in one kind of data from the other computer must not stop the rest."""
    try:
        yield
    except OSError:
        # Couldn't be saved. For what is merged against a shared past, going on would tell the other
        # computer it was, and at the next round its change would read as undone here.
        if name in ("merges", "archive", "study"):
            raise
        print(f"sync: couldn't save the other computer's {name}", flush=True)
    except Exception as e:
        print(f"sync: skipped the other computer's {name}: {type(e).__name__} {e}", flush=True)


def sync_import_people(parts: dict) -> dict:
    """The other machine's people and names. On the event loop: everything there reads and changes these."""
    out = {}
    with one_part("people"):
        if isinstance(parts.get("people"), dict) and HUB:
            merged, changed = sync.merge_people(HUB.people_dir, parts["people"])
            if changed:
                for u in changed:
                    HUB.people_dir[u] = merged[u]          # one key at a time: other threads never see it empty
                HUB._save_people()
                HUB.people_dirty |= {u for u in changed if merged.get(u, {}).get("seen") != "voice"}
                out["people"] = len(changed)
    with one_part("names"):
        if isinstance(parts.get("names"), dict) and HUB:
            merged, n = sync.merge_names(HUB.names, parts["names"])
            if n:
                for u, v in merged.items():
                    HUB.names.setdefault(u, v)
                HUB.save_names()
                out["names"] = n
    return out


@lists_turn
def sync_import_parts(parts: dict, peer: str, mode: str) -> dict:
    """The other machine's Q&A, merges, archive, reads, tests and voice history, after the lines
    are in. It reads the days that changed again, so it runs on a thread of its own.
    mode "pull": this machine started the round; its base moves only once the push lands (commit).
    mode "push": the other machine already merged; what both hold now is the base."""
    out = {}
    base = _read_json(_base_file(peer), {}) or {}
    pending = _read_json(_base_file(peer, pending=True), {}) or {}
    # (only for the lists in this bundle: a large push comes in pieces, the lists with the last one)
    handed = _SERVED.get(peer, {})
    served = {k: handed.pop(k) for k in list(handed) if k in parts}
    # A round that broke off: either this computer ran it (its lists, and theirs as they were, are in
    # `pending`), or the other one did and got as far as asking for this one's lists (`served`).
    broke = {} if mode == "push" else {k: (v, None) for k, v in served.items()}
    broke.update({k: (v, (pending.get("theirs") or {}).get(k)) for k, v in pending.items() if k in ("merges", "archive")})
    handed_out = dict(served)
    if mode != "push":
        served = {}
    newbase, seen, worked_out = {}, {}, {}
    pushes = parts.get("pushes") if mode != "push" and isinstance(parts.get("pushes"), dict) else None
    handed_out = {} if pushes is None else handed_out       # (an older version there doesn't count them: as before)
    whole = lambda n: n if isinstance(n, int) else 0
    def landed(k):                                    # did this computer's last list get there before that round broke off? None: can't tell
        old = (pending.get("pushes") or {}).get(k)
        return None if pushes is None or old is None or k not in pending else whole(pushes.get(k, 0)) > whole(old)
    with one_part("qa"):
        if isinstance(parts.get("qa"), dict) and QA_JUDGE:
            n = 0
            gone = {k for e in sync_deletions() for k in e.get("keys") or []}
            for day, rv in parts["qa"].items():
                if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(day)) or not isinstance(rv, dict):
                    continue
                alive = {r.get("id") for r in day_data(day)[0] if r.get("id")}
                with QA_JUDGE.save_lock, changing():
                    got = QA_JUDGE.day_results(day)
                    merged, k = sync.merge_qa(got, rv, alive, gone)
                    if k:
                        for q in [q for q in got if q not in merged]:
                            got.pop(q, None)
                        got.update(merged); QA_JUDGE.res[day] = got; QA_JUDGE.save_day(day); n += k
            if n:
                out["qa"] = n
    resolve = None
    with JSONL_LOCK, changing():           # merging, splitting and archiving calls happen on other threads
        with one_part("merges"):
            if isinstance(parts.get("merges"), list) and not json_unreadable(merges_path(), "groups"):   # (unreadable here: skipped, never merged as empty)
                resolve = resolve or _call_resolver()
                norm = lambda gs: [list(dict.fromkeys(map(resolve, g))) for g in gs or [] if isinstance(g, list)]
                mine = norm(merge_groups())
                was, theirs = norm(served["merges"] if "merges" in served else base.get("merges")), norm(parts["merges"])
                if "merges" in broke:
                    fz = lambda gs: {frozenset(g) for g in gs}
                    then, their = broke["merges"]
                    ok = landed("merges")
                    if ok is True:
                        was = fz(norm(pending["merges"]))
                    else:
                        other = fz(norm(their)) if their is not None else fz(theirs)
                        was = (fz(was) if "merges" in served else set()) | sync.agreed_base(fz(was), fz(norm(then)), other, other if ok is False else fz(theirs))
                    if "merges" in handed_out and "merges" in pending:
                        was = sync.agreed_base(was, fz(norm(handed_out["merges"])), fz(theirs), fz(theirs))
                    worked_out["merges"] = sorted(map(sorted, was))
                seen["merges"] = theirs
                groups = sync.merge_groups3(was, mine, theirs)
                if sorted(map(sorted, groups)) != sorted(map(sorted, [g for g in mine if len(set(g)) >= 2])):
                    save_merge_groups(groups); out["merges"] = len(groups)
                newbase["merges"] = norm(parts["merges"]) if mode == "push" else groups
        with one_part("archive"):
            if isinstance(parts.get("archive"), list) and not json_unreadable(archive_path(), "keys"):
                resolve = resolve or _call_resolver()
                norm_keys = lambda ks: {("call:" + resolve(k[5:])) if k.startswith("call:") else k for k in ks or [] if isinstance(k, str)}
                was, theirs = norm_keys(served["archive"] if "archive" in served else base.get("archive")), norm_keys(parts["archive"])
                if "archive" in broke:
                    then, their = broke["archive"]
                    ok = landed("archive")
                    if ok is True:
                        was = norm_keys(pending["archive"])
                    else:
                        other = norm_keys(their) if their is not None else theirs
                        was = (was if "archive" in served else set()) | sync.agreed_base(was, norm_keys(then), other, other if ok is False else theirs)
                    if "archive" in handed_out and "archive" in pending:
                        was = sync.agreed_base(was, norm_keys(handed_out["archive"]), theirs, theirs)
                    worked_out["archive"] = sorted(was)
                seen["archive"] = sorted(theirs)
                keys = sync.merge_set3(was, norm_keys(archived_keys()), theirs)
                if keys != archived_keys():
                    save_archived(keys); out["archive"] = len(keys)
                newbase["archive"] = sorted(norm_keys(parts["archive"]) if mode == "push" else keys)
    with one_part("study"), STUDY_LOCK, changing():
        if isinstance(parts.get("study"), dict):
            local = _study_sync()
            tests, cleared = sync.merge_tests(base.get("study") or {}, local, parts["study"])
            if tests != local["tests"] or cleared != local["cleared"]:
                st = load_study(); st["tests"], st["cleared"] = tests, cleared
                _write_json(study_path(), st, indent=1); out["study"] = len(tests)
            newbase["study"] = {"tests": parts["study"].get("tests") or {}, "cleared": parts["study"].get("cleared") or {}} if mode == "push" else {"tests": tests, "cleared": cleared}
    with one_part("personas"):
        if isinstance(parts.get("personas"), dict) and PERSONA_BOOK:
            forgets = [f for e in sync_deletions() for f in e.get("forgets") or []]
            with PERSONA_BOOK.lock:
                merged, n = sync.merge_personas(PERSONA_BOOK.data, parts["personas"], forgets)
                if n:
                    for u in [u for u in PERSONA_BOOK.data if u not in merged]:
                        PERSONA_BOOK.data.pop(u, None)
                    PERSONA_BOOK.data.update(merged); PERSONA_BOOK._save()
                    out["personas"] = n
    with one_part("presence"):
        if isinstance(parts.get("presence"), list) and HUB and HUB.presence:
            if HUB.presence.set_peer(peer, [r for r in parts["presence"] if presence_ok(r)]):
                out["presence"] = len(parts["presence"])
    reset = [k for k in base.get("reset", []) if k not in newbase]
    if reset != base.get("reset", []) or (worked_out and pushes is not None):
        base["reset"] = reset                         # put together with theirs: this list can be handed out again
        base.update(worked_out if pushes is not None else {})                       # what both held before this round, if the last one left that open
        _write_json(_base_file(peer), base)
    if mode == "push":
        if newbase:
            base.update(newbase)
            base["pushes"] = {**(base.get("pushes") or {}), **{k: (base.get("pushes") or {}).get(k, 0) + 1 for k in newbase}}
            _write_json(_base_file(peer), base)
            _drop_pending_base(peer, newbase)
    elif newbase or pending.get("round"):
        _write_json(_base_file(peer, pending=True), {**pending, **newbase, "round": list(newbase), "theirs": {**(pending.get("theirs") or {}), **seen},
                                                        "pushes": {**(pending.get("pushes") or {}), **({k: pushes.get(k, 0) for k in newbase} if pushes is not None else {})}})
    return out


def _people_changed():
    """Lines went or came outside the usual way: what was worked out from them is worked out again."""
    global _people_cache, _rec_guilds
    _people_cache = None
    _insights_cache.clear()
    _rec_guilds = (0.0, set(), set())


async def sync_import(name: str, peer: str, mode: str) -> dict:
    """Take in a bundle the desktop app saved in sync/inbox/<name>.json."""
    f = sync_dir() / "inbox" / f"{name}.json"
    def read():
        text = f.read_text(encoding="utf-8")
        got = json.loads(text)
        return plain(got) if "\\ud" in text or "\\uD" in text else got       # half an emoji in a name
    try:
        bundle = await asyncio.to_thread(read)
    except Exception as e:
        return {"error": f"Couldn't read what the other computer sent: {type(e).__name__}"}
    finally:
        try:
            f.unlink()
        except OSError:
            pass
    if not isinstance(bundle, dict):
        return {"error": "Couldn't read what the other computer sent: not a bundle"}
    before = await asyncio.to_thread(merged_before) if bundle.get("deleted") else {}
    res = await asyncio.to_thread(sync_import_records, bundle, peer)
    if res["touched"] and PERSONA_BOOK:              # lines deleted here: reads since then used them
        try:
            await asyncio.to_thread(PERSONA_BOOK.forget, res["touched"])
        except OSError as e:
            print("sync: couldn't update persona reads after delete:", e, flush=True)
    if res["forgets"] and PERSONA_BOOK:              # the other machine's deletion: only reads made while those lines existed
        try:
            await asyncio.to_thread(PERSONA_BOOK.forget_windows, res["forgets"])
        except OSError as e:
            print("sync: couldn't forget persona windows after delete:", e, flush=True)
    if res["deleted"]:
        try:
            await asyncio.to_thread(prune_merges, before)
        except OSError as e:
            print("sync: couldn't prune merges after delete:", e, flush=True)
    if HUB:
        HUB.people_dirty |= res["users"] | set(res["touched"])
    refused = None
    try:
        parts = {}
        if isinstance(bundle.get("parts"), dict):
            parts = sync_import_people(bundle["parts"])
            parts.update(await asyncio.to_thread(sync_import_parts, bundle["parts"], peer, mode))
    except OSError as e:
        parts, refused = {}, e
        print("sync: couldn't save the lists:", e, flush=True)
    days = sorted(res["days"])
    if days or res["deleted"] or parts:              # only when something changed: caches and the dashboard
        _people_changed()
        if HUB:
            HUB.publish({"type": "sync", "days": days, "deleted": res["deleted"]})
    if refused:                                      # (the lines are in; the round stops here and is run again)
        return {"error": "The archived and merged calls couldn't be saved. Is the disk full, or is another program using the files?"}
    return {"ok": True, "added": res["added"], "dupes": res["dupes"], "deleted": res["deleted"], "days": days, "parts": parts}


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--engine", default="auto", choices=["auto", "mlx", "torch", "onnx"],
                    help="speech runtime (auto: mlx on Apple Silicon, torch with an NVIDIA GPU, else onnx)")
    ap.add_argument("--model", default=None, help="model id for the engine (default depends on the engine)")
    ap.add_argument("--language", default="en", help="for Whisper/Qwen models; 'auto' to detect")
    ap.add_argument("--threshold", type=float, default=0.008, help="speech RMS threshold (0-1)")
    ap.add_argument("--no-vad", action="store_true", help="decide speech by loudness only (no Silero VAD)")
    ap.add_argument("--out", default=None, help="transcript folder (default: ../transcripts)")
    ap.add_argument("--parent-pid", type=int, default=0, help="exit when this process (the app) goes away")
    args = ap.parse_args()
    if args.out:
        globals()["TRANSCRIPTS"] = Path(args.out)
    # Which model: --model (any repo, for experiments) > saved choice > default.
    if args.model:
        engine = pick_engine(args.engine)
        want = ("custom", engine, args.model)
    else:
        forced = None if args.engine == "auto" else args.engine
        plan = model_plan()
        choice = plan["live"] if plan["live"] and (not forced or plan["live"]["engine"] == forced) else None
        if choice:
            want = (choice["id"], choice["engine"], choice["repo"])
        else:
            engine = pick_engine(args.engine)
            want = ("default", engine, ENGINE_DEFAULTS[engine])
    engine = want[1]
    language = None if args.language == "auto" else args.language

    # One way to stop, on every OS: set this event (from any thread). Signals
    # aren't reliable here (a background process may have SIGINT ignored, and
    # Windows has no Ctrl-C for windowless processes).
    loop = asyncio.get_running_loop()
    stop = asyncio.Event()
    request_stop = lambda why: (loop.call_soon_threadsafe(stop.set), print(why, flush=True))

    if args.parent_pid:
        def watch_parent():
            import psutil
            while True:
                time.sleep(2)
                if not psutil.pid_exists(args.parent_pid):
                    request_stop("App is gone; shutting down.")
                    return
        threading.Thread(target=watch_parent, daemon=True).start()

    q: queue.Queue = AudioQueue()
    hub = Hub(want[2])
    hub.engine, hub.want, hub.model_id, hub.loading, hub.model_error = engine, want, want[0], want[0], None
    rp = None if args.model else model_plan()["refine"]
    hub.want_refine = (rp["id"], rp["engine"], rp["repo"]) if rp and rp["engine"] == engine else None
    hub.refine_q = deque()               # utterances waiting for the 2B rewrite
    hub.refine_id, hub.refine_loading, hub.refined = None, None, 0
    hub.queue = q
    hub.loop = asyncio.get_running_loop()
    hub.parent_pid = args.parent_pid
    threading.Thread(target=hub.sample_resources, daemon=True).start()
    if not args.no_vad:
        Vad.load_async()                 # speech detection; loudness only until it's ready
    for f in (sync_dir() / "inbox").glob("*.json"):    # sent by the other computer, and this server stopped before taking it in: it is sent again
        try:
            f.unlink()
        except OSError:
            pass
    writer = Writer(hub)
    writer.q = q
    globals()["WRITER"] = writer
    try:
        writer.recover_md()
    except Exception as e:                  # (only the readable copy: never a reason not to start)
        print("md:", type(e).__name__, e, flush=True)
    updater = Updater(hub)
    def settle_quietly(f):
        try:
            settle(f, save=True)
        except Exception:                                      # (tried again in half a minute)
            pass
    def people_files_loop():
        """Keep people/<username>.md current for everyone who spoke. Each one is that
        person's whole history written again, so every 5 minutes (and at each start, and when lines are deleted)."""
        dirty = set(hub.people_dir)                            # everyone known, once at start
        while True:
            for f in {*WAITING, *JOINED}:
                if f in (hub.people_file, hub.names_file):
                    loop.call_soon_threadsafe(settle_quietly, f)       # (people are learned there)
                else:
                    settle_quietly(f)
            try:
                if dirty:
                    write_people_files(hub, dirty)
            except Exception as e:                             # one bad moment must not end this for good
                print("people files:", type(e).__name__, e, flush=True)
                hub.people_dirty |= dirty
            PEOPLE_FILES_NOW.wait(30 if hub.people_dirty & dirty or WAITING or JOINED else 300)      # (one the disk refused is tried again sooner)
            PEOPLE_FILES_NOW.clear()
            dirty, hub.people_dirty = hub.people_dirty, set()
    threading.Thread(target=people_files_loop, daemon=True).start()
    persona = PersonalityReader()
    qa_judge = QAJudge(persona)
    persona_book = PersonaBook(hub, persona)
    hub.presence = Presence()
    threading.Thread(target=hub.presence.loop, daemon=True).start()
    global PERSONA_BOOK, QA_JUDGE, HUB
    PERSONA_BOOK, QA_JUDGE, HUB = persona_book, qa_judge, hub
    threading.Thread(target=updater.loop, daemon=True).start()
    lang_cli = "--language" in sys.argv                  # an explicit --language wins over the setting
    threading.Thread(target=transcriber, args=(q, writer, hub, language, lang_cli), daemon=True).start()

    async def http(connection, request):
        # Plain HTTP (the dashboard); WebSocket upgrades fall through to handle().
        # Only answer requests addressed to this machine (blocks DNS-rebinding
        # tricks where another website pretends to be 127.0.0.1).
        host = request.headers.get("Host", "")
        valid_hosts = {f"127.0.0.1:{args.port}", f"localhost:{args.port}"}
        if args.port == 80:
            valid_hosts |= {"127.0.0.1", "localhost"}
        if host.lower() not in valid_hosts:
            return Response(403, "Forbidden", Headers([("Content-Length", "0"), ("Connection", "close")]), b"")
        path, _, query = request.path.partition("?")
        # Only the app (it sends no Origin) and this server's own page. A page from another program on
        # this computer (another localhost port) is a stranger: browsers let it open a WebSocket here
        # and read everything, and send requests it can't read but that would still start work.
        origin, site = request.headers.get("Origin"), request.headers.get("Sec-Fetch-Site", "")
        own_origin = not origin or origin.lower() == f"http://{host.lower()}"
        if request.headers.get("Upgrade", "").lower() == "websocket":
            return None if own_origin else Response(403, "Forbidden", Headers([("Content-Length", "0"), ("Connection", "close")]), b"")
        if path not in ("/", "/index.html", "/logo.png") and (not own_origin or site in ("cross-site", "same-site")):
            return Response(403, "Forbidden", Headers([("Content-Length", "0"), ("Connection", "close")]), b"")
        params = dict(kv.split("=", 1) for kv in query.split("&") if "=" in kv)
        def respond(body, ctype="application/json", status=200, extra_headers=()):
            if isinstance(body, (dict, list)):
                body = json.dumps(body, ensure_ascii=False)
            if isinstance(body, str):
                body = body.encode("utf-8", "replace")
            return Response(status, {200: "OK", 400: "Bad Request", 403: "Forbidden", 500: "Internal Server Error"}.get(status, "Not Found"),
                            Headers([("Content-Type", ctype), ("Cache-Control", "no-store"), ("X-Content-Type-Options", "nosniff"),
                                     ("Cross-Origin-Resource-Policy", "same-origin"), ("X-Frame-Options", "SAMEORIGIN"),
                                     *extra_headers,
                                     # (one answer per connection: said, so nobody sends the next request on one that is closing)
                                     ("Content-Length", str(len(body))), ("Connection", "close")]), body)
        if path == "/logo.png":
            return respond((DASHBOARD / "logo.png").read_bytes(), "image/png")
        if path in ("/", "/index.html"):
            return respond((DASHBOARD / "index.html").read_bytes(), "text/html; charset=utf-8")
        if path == "/api/state":
            return respond(hub.state())
        if path == "/api/names":
            return respond(hub.names)
        if path == "/api/people":
            return respond(await asyncio.to_thread(people_summary, hub))
        if path == "/api/person":
            from urllib.parse import unquote_plus
            uid = unquote_plus(params.get("id", ""))
            if not re.fullmatch(r"\d{15,22}", uid):
                return respond({"error": "bad request"}, status=400)
            if params.get("format") == "md":
                return respond(await asyncio.to_thread(person_markdown, hub, uid), ctype="text/markdown; charset=utf-8")
            p = hub.people_dir.get(uid) or {}
            lines = await asyncio.to_thread(person_lines, uid)
            return respond({"id": uid, "username": p.get("username"), "usernames": p.get("usernames", []),
                            "names": p.get("names", []), "nicks": p.get("nicks", []), "lines": lines,
                            "voice": await asyncio.to_thread(voice_person_safe, hub, uid, time.time())})
        if path.startswith("/api/sync/"):
            # Only the desktop app (same machine) asks: it carries the data to and from the other computer.
            if request.headers.get("X-CT") != "1":
                return respond({"error": "forbidden"}, status=403)
            from urllib.parse import unquote_plus
            day_ok = lambda d: bool(re.fullmatch(r"\d{4}-\d{2}-\d{2}", d))
            try:
                if path == "/api/sync/manifest":
                    snap = _hub_sync_snap()
                    return respond(await asyncio.to_thread(lambda: sync_manifest({**sync_parts(snap=snap), **({"_peer": snap[2]} if HUB and HUB.presence else {})})))
                if path == "/api/sync/keys":
                    days = [d for d in unquote_plus(params.get("days", "")).split(",") if day_ok(d)]
                    al = _aliases()
                    return respond(await asyncio.to_thread(lambda: {d: sorted(sync_day_keys(d, al)) for d in days}))
                if path == "/api/sync/records":
                    d = params.get("day", "")
                    return respond(await asyncio.to_thread(sync_records, d) if day_ok(d) else [])
                if path == "/api/sync/parts":
                    names = [x for x in unquote_plus(params.get("names", "")).split(",") if x]
                    snap = _hub_sync_snap()
                    # (peer: it is for that computer, not for this one's own round)
                    return respond(await asyncio.to_thread(sync_serve_parts, names, params["peer"], snap=snap) if re.fullmatch(r"[A-Za-z0-9-]{4,64}", params.get("peer", "")) else await asyncio.to_thread(sync_parts, names, snap=snap))
                peer = unquote_plus(params.get("peer", ""))
                if path in ("/api/sync/import", "/api/sync/commit", "/api/sync/settle") and not re.fullmatch(r"[A-Za-z0-9-]{4,64}", peer):
                    return respond({"error": "bad request"}, status=400)
                if path == "/api/sync/import":
                    name = params.get("name", "")
                    if not re.fullmatch(r"[a-z0-9-]{4,64}", name):
                        return respond({"error": "bad request"}, status=400)
                    return respond(await sync_import(name, peer, "push" if params.get("mode") == "push" else "pull"))
                if path == "/api/sync/commit":
                    await asyncio.to_thread(sync_commit, peer, unquote_plus(params.get("names", "")).split(",")); return respond({"ok": True})
                if path == "/api/sync/settle":
                    await asyncio.to_thread(sync_settle, peer, [x for x in unquote_plus(params.get("names", "")).split(",") if x],
                                dict(x.split(":", 1) for x in unquote_plus(params.get("hashes", "")).split(",") if ":" in x)); return respond({"ok": True})
            except Exception as e:
                print("sync:", type(e).__name__, e, flush=True)
                return respond({"error": f"Sync failed here: {e if isinstance(e, OSError) and not e.errno else type(e).__name__}"}, status=500)
            return respond({"error": "not found"}, status=404)
        if path == "/api/voice":
            try:
                return respond(voice_view(hub, time.time()))
            except Exception as e:
                print("presence:", e, flush=True)
                return respond({"error": "Couldn't build the voice list."}, status=500)
        if path == "/api/voice/person":
            from urllib.parse import unquote_plus
            uid = unquote_plus(params.get("user", "") or params.get("id", ""))
            if not re.fullmatch(r"\d{15,22}", uid):
                return respond({"error": "bad request"}, status=400)
            return respond(await asyncio.to_thread(voice_person_safe, hub, uid, time.time()))
        if path == "/api/calls":
            def calls_view():
                arch = archived_now()
                calls = []
                for c in all_calls():
                    hit = next((k for k in (f"call:{c['id']}", f"channel:{ch_key(c)}", f"server:{srv_key(c)}") if k in arch), None)
                    calls.append({**c, "srvKey": srv_key(c), "chKey": ch_key(c), "archived": hit})
                return calls
            return respond(await asyncio.to_thread(calls_view))
        if path == "/api/models":
            plan = await asyncio.to_thread(model_plan)
            return respond({"current": hub.model_id, "loading": hub.loading or hub.refine_loading, "error": hub.model_error,
                            "selected": plan["selected"], "fallback": plan["fallback"], "refine": hub.refine_id,
                            "models": [m for m in await asyncio.to_thread(models_here) if not m.get("fallback") or plan["fallback"]]})
        if path == "/api/models/select":
            if request.headers.get("X-CT") != "1":
                return respond({"error": "forbidden"}, status=403)
            from urllib.parse import unquote_plus
            ids = [x for x in unquote_plus(params.get("ids", params.get("id", ""))).split(",") if x]   # the dashboard encodes the comma
            avail = {m["id"]: m for m in await asyncio.to_thread(models_here) if m["available"] and m["id"] in GRANITE}
            if not ids or any(x not in avail for x in ids):
                return respond({"error": "Choose Granite 470M, 2B or both (at least one)."}, status=400)
            try:
                save_settings(models=[g for g in GRANITE if g in ids])
            except OSError as e:
                return respond(not_saved(e), status=500)
            plan = await asyncio.to_thread(model_plan)
            hub.want = (plan["live"]["id"], plan["live"]["engine"], plan["live"]["repo"])
            r = plan["refine"]
            hub.want_refine = (r["id"], r["engine"], r["repo"]) if r else None
            return respond({"ok": True, "selected": plan["selected"]})
        if path == "/api/plugins":
            return respond(list_plugins())
        if path == "/api/plugins/enable":
            if request.headers.get("X-CT") != "1":
                return respond({"error": "forbidden"}, status=403)
            pid, on = params.get("id", ""), params.get("on") == "1"
            if pid not in {p["id"] for p in list_plugins()}:
                return respond({"error": "no such plugin"}, status=404)
            try:
                with changing():
                    cur = [x for x in (load_settings().get("plugins") or []) if x != pid] + ([pid] if on else [])
                    save_settings(plugins=cur)
            except OSError as e:
                return respond(not_saved(e), status=500)
            return respond({"ok": True, "enabled": cur})
        if path.startswith("/plugins/"):
            from urllib.parse import unquote
            f = plugin_file(unquote(path[len("/plugins/"):]))
            if not f:
                return respond({"error": "not found"}, status=404)
            try:
                raw = await asyncio.to_thread(f.read_bytes)
            except OSError:
                return respond({"error": "not found"}, status=404)
            ext = f.suffix.lower()
            extra = (("Content-Security-Policy", "sandbox"),) if ext in (".html", ".svg") else ()
            return respond(raw, PLUGIN_TYPES[ext], extra_headers=extra)
        if path == "/api/settings":
            if params.get("key"):
                if request.headers.get("X-CT") != "1":
                    return respond({"error": "forbidden"}, status=403)
                from urllib.parse import unquote
                res = set_setting(params["key"], unquote(params.get("value", "")))
                if res.get("ok") and params["key"] == "sensitivity":
                    for p in hub.people.values():
                        p.threshold = args.threshold * SENSITIVITY[res["sensitivity"]]
                        p.noise = min(p.noise, p.threshold / 3.0)
                        if p.vad_threshold is not None:
                            p.vad_threshold = VAD_SENSITIVITY[res["sensitivity"]]
                return respond(res, status=400 if "error" in res else 200)
            return respond({**current_settings(), "choices": SETTING_CHOICES})
        if path == "/api/qa":
            if request.headers.get("X-CT") != "1":
                return respond({"error": "forbidden"}, status=403)
            from urllib.parse import unquote_plus
            days = [d for d in unquote_plus(params.get("days", "")).split(",") if re.fullmatch(r"\d{4}-\d{2}-\d{2}", d)]
            try:
                t0, t1 = int(params.get("from", 0)), int(params.get("to", 0)) or int(time.time() * 1000)
            except ValueError:
                return respond({"error": "bad request"}, status=400)
            return respond(await asyncio.to_thread(qa_judge.request, days, t0, t1, unquote_plus(params.get("ch", "")), parse_parts(params.get("parts", ""))))
        if path == "/api/persona/info":
            return respond(await asyncio.to_thread(persona.info))      # (on Windows it loads a large library the first time: calls go on meanwhile)
        if path == "/api/persona/start":
            if request.headers.get("X-CT") != "1":
                return respond({"error": "forbidden"}, status=403)
            try:
                from urllib.parse import unquote_plus
                day_q = ",".join(d for d in unquote_plus(params.get("day", "")).split(",") if re.fullmatch(r"\d{4}-\d{2}-\d{2}", d))
                await asyncio.to_thread(persona.engine_here)       # (see /api/persona/info)
                res = await asyncio.to_thread(
                    persona.start, day_q, int(params.get("from", 0)), int(params.get("to", 0)),
                    unquote_plus(params.get("ch", "")), unquote_plus(params.get("user", "")), unquote_plus(params.get("name", "")),
                    fresh=params.get("fresh") == "1", parts=parse_parts(params.get("parts", "")))
            except (ValueError, OSError) as e:
                res = {"error": str(e)}
            return respond(res, status=400 if "error" in res else 200)
        if path == "/api/persona/person":
            uid = params.get("user", "")
            if not re.fullmatch(r"\d{15,22}", uid):
                return respond({"error": "bad request"}, status=400)
            if params.get("ask") == "1" or params.get("fresh") == "1":
                if request.headers.get("X-CT") != "1":
                    return respond({"error": "forbidden"}, status=403)
                await asyncio.to_thread(people_summary, hub)       # counts every line again after a new one: not where live audio waits
                res = persona_book.ask(uid, force=params.get("fresh") == "1")
                return respond(res, status=400 if "reads" not in res else 200)   # a view carries "error": None
            await asyncio.to_thread(people_summary, hub)
            return respond(persona_book.view(uid))
        if path == "/api/study":
            return respond(await asyncio.to_thread(study_data, hub, persona_book))
        if path == "/api/insights":
            per = params.get("period", "all")
            return respond(await asyncio.to_thread(insights, hub, __import__("urllib.parse").parse.unquote_plus(params.get("srv", ""))[:80], per if per in ("all", "7d", "24h") else "all"))
        if path == "/api/study/test":
            if request.headers.get("X-CT") != "1":
                return respond({"error": "forbidden"}, status=403)
            from urllib.parse import unquote_plus
            uid = params.get("user", "")
            if not re.fullmatch(r"\d{15,22}", uid):
                return respond({"error": "bad request"}, status=400)
            try:
                res = await asyncio.to_thread(save_test, uid, {k: unquote_plus(v) for k, v in params.items()})
            except OSError as e:
                return respond({"error": str(e)}, status=500)
            return respond(res, status=400 if "error" in res else 200)
        if path == "/api/persona/key":
            # the key comes in a header, never the URL, so it can't end up in a log or history
            if request.headers.get("X-CT") != "1":
                return respond({"error": "forbidden"}, status=403)
            key = (request.headers.get("X-Key") or "").strip()
            if key:
                if not re.fullmatch(r"[A-Za-z0-9_\-]{20,300}", key):
                    return respond({"error": "That doesn't look like an Anthropic API key."}, status=400)
                why = await asyncio.to_thread(check_claude_key, key)
                if why:
                    return respond({"error": why}, status=400)
            try:
                await asyncio.to_thread(save_secret, "anthropicKey", key or None)
            except OSError as e:
                return respond({"error": str(e)}, status=500)
            return respond(await asyncio.to_thread(persona.info))      # (on Windows it loads a large library the first time: calls go on meanwhile)
        if path == "/api/persona":
            job = persona.jobs.get(params.get("id", ""))
            return respond(job or {"error": "unknown job"}, status=200 if job else 404)
        if path == "/api/update":
            return respond(updater.state)
        if path in ("/api/update/check", "/api/update/apply"):
            if request.headers.get("X-CT") != "1":
                return respond({"error": "forbidden"}, status=403)
            # git can take seconds: never block the audio event loop on it
            if path == "/api/update/check":
                return respond(await asyncio.to_thread(updater.check))
            return respond(await asyncio.to_thread(updater.apply))
        if path == "/api/shutdown":
            # The app asks the server to stop cleanly (Windows has no Ctrl-C for
            # background processes). Same guard as other changes.
            if request.headers.get("X-CT") != "1":
                return respond({"error": "forbidden"}, status=403)
            threading.Timer(0.2, request_stop, args=("Shutdown requested by the app.",)).start()
            return respond({"ok": True})
        if path in ("/api/merge", "/api/unmerge"):
            if request.headers.get("X-CT") != "1":
                return respond({"error": "forbidden"}, status=403)
            from urllib.parse import unquote_plus
            try:
                if path == "/api/merge":
                    res = await asyncio.to_thread(merge_calls, [i for i in unquote_plus(params.get("ids", "")).split(",") if i])
                else:
                    res = await asyncio.to_thread(unmerge_call, unquote_plus(params.get("id", "")))
            except OSError as e:
                return respond({"error": str(e)}, status=500)
            if "error" not in res:
                hub.publish({"type": "sync", "days": [], "deleted": 0})     # other open windows read the calls list again
            return respond(res, status=400 if "error" in res else 200)
        if path in ("/api/archive", "/api/delete"):
            # Changes data: only the dashboard itself may ask (custom header =>
            # other websites can't send it without a CORS preflight, which fails).
            if request.headers.get("X-CT") != "1":
                return respond({"error": "forbidden"}, status=403)
            from urllib.parse import unquote_plus
            kind, key = params.get("kind", ""), unquote_plus(params.get("key", ""))
            if kind not in ("call", "channel", "server") or not key:
                return respond({"error": "bad request"}, status=400)
            if path == "/api/archive":
                try:
                    await asyncio.to_thread(set_archived, f"{kind}:{key}", params.get("on", "1") == "1")
                except OSError as e:
                    return respond({"error": str(e)}, status=500)
                hub.publish({"type": "sync", "days": [], "deleted": 0})
                return respond({"ok": True})
            if params.get("dry") == "1":
                def count():
                    parts = merged_id_of()
                    k = (_call_lookup()(key) or {"id": key})["id"] if kind == "call" else key
                    hits = [c for d in all_days() for c in day_data(d)[1] if group_match(c, kind, k, parts)]
                    return {"calls": len(hits), "lines": sum(c["total"] for c in hits)}
                return respond(await asyncio.to_thread(count))
            try:
                res = await asyncio.to_thread(delete_group, kind, key)
            except OSError as e:
                return respond({"error": str(e)}, status=500)
            _people_changed()
            hub.publish({"type": "sync", "days": [], "deleted": res["lines"]})    # and every open window drops the lines
            return respond(res)
        if path == "/api/search":
            from urllib.parse import unquote_plus
            q_text = unquote_plus(params.get("q", "")).strip().lower()
            if len(q_text) < 2:
                return respond([])
            return respond(await asyncio.to_thread(search_all, q_text, hide_bg=(current_settings().get("background") == "hide")))
        if path == "/api/days":
            return respond(all_days())
        if path == "/api/day":
            day = params.get("d", dt.date.today().isoformat())
            if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", day):
                return respond({"error": "bad day"}, status=404)
            return respond(await asyncio.to_thread(load_day, day))
        return respond({"error": "not found"}, status=404)

    async def dashboard(ws):
        hub.clients.add(ws)
        try:
            await ws.send(json.dumps(hub.state()))
            async for _ in ws:
                pass
        finally:
            hub.clients.discard(ws)

    async def tick():
        while True:
            await asyncio.sleep(1)
            try:
                if hub.clients:
                    await hub._send(hub.state())
            except Exception as e:               # one odd report must not end the updates for good
                print("state:", type(e).__name__, e, flush=True)
    asyncio.create_task(tick())

    async def handle(ws):
        if ws.request.path.startswith("/live"):
            return await dashboard(ws)
        people = hub.people
        hub.extensions += 1
        hub.ext_sockets.add(ws)
        conn = hub.conns[ws] = {"account": None, "role": "main", "userId": None, "label": None,
                                "since": time.time(), "capturing": True}

        async def reelect():
            for w, on in hub.elect():
                try:
                    await w.send(json.dumps({"type": "capture", "on": on}))
                except Exception:
                    pass
        last_status = time.time()
        print("Discord window connected.", flush=True)

        async def flush_quiet():
            # Someone left or went silent without trailing quiet audio: flush them.
            while True:
                await asyncio.sleep(1)
                for p in list(people.values()):
                    if p.cur and time.time() - p.last_seen > 2.0:
                        p.flush()
        async def on_message(msg):
            ev = json.loads(msg)
            if "\\ud" in msg or "\\uD" in msg:
                ev = plain(ev)                 # half an emoji in a name
            if not isinstance(ev, dict):
                return
            if ev.get("type") == "track-audio":
                if not conn["capturing"]:          # another of your accounts is transcribing this channel
                    return
                uid = ev["user"]
                if not hub.takes(uid, ws):
                    return
                if uid not in people:
                    sens = current_settings()["sensitivity"]
                    people[uid] = Segmenter(q, args.threshold * SENSITIVITY.get(sens, 1.0),
                                            label=hub.names.get(uid) or f"user-{uid[-4:]}", uid=uid,
                                            vad_threshold=None if args.no_vad else VAD_SENSITIVITY.get(sens, 0.5))
                if ev.get("name"):
                    people[uid].label = ev["name"]
                    hub.learn_name(uid, ev["name"])
                if isinstance(ev.get("ch"), dict):
                    people[uid].set_channel(ev["ch"])
                pcm = np.frombuffer(base64.b64decode(ev["pcm"]), dtype="<i2").astype(np.float32) / 32768.0
                people[uid].push(ev["t"], pcm)
            elif ev.get("type") == "hello":
                conn.update(account=ev.get("account"), role="listener" if ev.get("role") == "listener" else "main",
                            userId=ev.get("userId") or conn["userId"], label=ev.get("label") or conn["label"])
                await reelect()
            elif ev.get("type") == "hook-status":
                was = hub.ext_reports.get(ws, ({}, 0))[0].get("accounts") or {}
                hub.ext_reports[ws] = ({**ev["s"], "paused": ev.get("paused")}, time.time())
                for uid, acc in (ev["s"].get("accounts") or {}).items():
                    hub.learn_account(uid, acc, was.get(uid))
                if ev["s"].get("role") in ("main", "listener"):
                    conn["role"] = ev["s"]["role"]
                await reelect()
                try:
                    if guilds_ready():
                        presence_feed(hub, ws, time.time())
                except Exception as e:
                    print("presence:", e, flush=True)
                log_status(conn, ev["s"], ev.get("paused"))
        flusher = asyncio.create_task(flush_quiet())
        try:
            async for msg in ws:
                if isinstance(msg, bytes):
                    continue
                try:
                    await on_message(msg)
                except Exception as e:         # one bad message must not drop this window's connection
                    print("Discord window message skipped:", type(e).__name__, str(e)[:120], flush=True)
                if time.time() - last_status > 30:
                    last_status = time.time()
                    live = [p.label for p in people.values() if time.time() - p.last_seen < 30]
                    print(f"  STATUS {len(live)} people talking recently: {', '.join(live) or '-'}  "
                          f"(queue {q.qsize()})", flush=True)
        finally:
            hub.extensions -= 1
            hub.ext_sockets.discard(ws)
            hub.ext_reports.pop(ws, None)
            hub.conns.pop(ws, None)
            if hub.presence:
                hub.presence.gone(id(ws))
            for w, on in hub.elect():          # someone else in that channel takes over
                try:
                    await w.send(json.dumps({"type": "capture", "on": on}))
                except Exception:
                    pass
            flusher.cancel()
            # End what this window was hearing; people another window hears keep talking on.
            mine = [uid for uid, own in list(hub.uid_owner.items()) if own and own[0] is ws]
            for uid in mine:
                hub.uid_owner.pop(uid, None)
                if uid in people:
                    people[uid].flush()
            # People nobody has heard for an hour: let go of their state (it comes back when they speak).
            for uid, p in list(people.items()):
                if not p.cur and time.time() - p.last_seen > 3600 and uid not in hub.uid_owner:
                    people.pop(uid, None)
            print("Discord window disconnected.", flush=True)

    try:                                          # Ctrl-C and the app's own stop signal end it the same clean way
        import signal
        loop.add_signal_handler(signal.SIGINT, lambda: request_stop("Stopping."))
    except (NotImplementedError, RuntimeError, ValueError):
        pass                                      # (Windows: asyncio has no signal handlers)
    # open_timeout covers a whole request, and an update or a big sync import takes longer than the usual
    # 10 s; close_timeout: a page that stopped reading mustn't hold up the stop.
    live = await websockets.serve(handle, "127.0.0.1", args.port, max_size=2**22, process_request=http, open_timeout=600, close_timeout=1)
    print(f"Dashboard: http://127.0.0.1:{args.port}/  ·  transcripts → {TRANSCRIPTS}", flush=True)
    await stop.wait()
    live.close()                                  # (each window's last sentence is queued as it disconnects)
    # A connection that never finishes (a program that opened one and says nothing, a long request)
    # mustn't keep the lines below from being written.
    closed = asyncio.ensure_future(live.wait_closed())
    await asyncio.wait({closed}, timeout=2)
    if not await asyncio.to_thread(drain, q, hub, 2.0) and not q.empty():
        print(f"{q.qsize()} pieces of speech weren't transcribed before the stop", flush=True)
    if n := len(getattr(hub, "waiting", None).items if getattr(hub, "waiting", None) else ()):
        print(f"{n} pieces of speech the model had failed on weren't transcribed before the stop", flush=True)
    writer.flush_md(force=True)                   # write any lines still waiting for earlier speech
    if writer.unsaved:
        print(f"{len(writer.unsaved)} lines couldn't be saved before the stop: the disk refused them", flush=True)
    try:
        hub.presence.shutdown()                  # open voice stints: closed where last seen, marked cut
    except Exception as e:
        print("presence:", e, flush=True)
    print("Server stopped.", flush=True)
    if not closed.done():
        os._exit(0)                               # all is saved: don't wait for it


class SafeLog:
    """The log goes to a file, and on a full disk print() itself fails. That would end the thread
    that said something (the transcriber, for one), so a message that can't be written is dropped."""

    def __init__(self, stream):
        self.stream = stream

    def write(self, text):
        try:
            return self.stream.write(text)
        except (OSError, ValueError):             # (ValueError: closed)
            return len(text)

    def flush(self):
        try:
            self.stream.flush()
        except (OSError, ValueError):
            pass

    def __getattr__(self, name):
        return getattr(self.stream, name)


if __name__ == "__main__":
    for name in ("stdout", "stderr"):
        stream = getattr(sys, name)
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
        if stream is not None:
            setattr(sys, name, SafeLog(stream))
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
