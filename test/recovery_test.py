"""What is left after something goes wrong at the worst moment: both speech models failing at
once, the program killed between a line's data file and its readable .md, a delete the disk
refuses halfway, and a window that stops reading. No speech model, nothing real.
  cd server && uv run python ../test/recovery_test.py       (from the repo root: PYTHONPATH=server)"""
import asyncio, atexit, datetime as dt, json, os, queue, shutil, subprocess, sys, tempfile, threading, time, types
from collections import deque
from pathlib import Path
sys.argv = ["x"]; sys.path.insert(0, "."); sys.stdout.reconfigure(errors="replace")
import numpy as np
import server as S

fails = []
def check(ok, what):
    print(("  ok   " if ok else "  FAIL ") + what, flush=True)
    if not ok:
        fails.append(what)

tempfile.tempdir = tempfile.mkdtemp(); atexit.register(shutil.rmtree, tempfile.tempdir, True)
ME, YOU = "111111111111111111", "111111111111111112"
CH = {"ch": "900000000000000001", "chName": "Voice 1", "guild": "800000000000000001", "guildName": "Test"}
WCH = {"id": CH["ch"], "name": CH["chName"], "guild": CH["guild"], "guildName": CH["guildName"]}        # (as the live feed has it)
DAY, DAY2 = "2026-11-10", "2026-11-11"
T = int(dt.datetime(2026, 11, 10, 20).timestamp() * 1000); D = int(dt.datetime(2026, 11, 11, 20).timestamp() * 1000) - T
JL, MD = (lambda d=DAY: S.TRANSCRIPTS / f"{d}.jsonl"), (lambda d=DAY: S.TRANSCRIPTS / f"{d}.md")
NOTE = lambda: S.TRANSCRIPTS / S.WAITING_FILE
def rec(i, t, text, **kw):
    return {"id": f"r{i:08d}", "t": t, "end": t + 1000, "user": ME, "speaker": "Alice", "text": text, **CH, **kw}
def mdl(r):
    return f"**[{dt.datetime.fromtimestamp(r['t'] / 1000):%H:%M:%S}] {r['speaker']} \u00b7 {r['chName']}:** {r['text']}\n\n"
def fresh(days=None, md=True):
    S.TRANSCRIPTS = Path(tempfile.mkdtemp()) / "transcripts"; S.TRANSCRIPTS.mkdir()
    (S.TRANSCRIPTS.parent / "settings.json").write_text(json.dumps({"personality": False, "qaLinks": False}), encoding="utf-8")
    for d, rs in (days or {}).items():
        JL(d).write_text("".join(json.dumps(r) + "\n" for r in rs), encoding="utf-8")
        if md:
            MD(d).write_text("# t\n\n" + "".join(mdl(r) for r in rs), encoding="utf-8")
    S._day_cache.clear(); S._people_cache = None; S.WRITER = None
def hub(**k):
    return types.SimpleNamespace(**{**dict(people={}, busy_t0=None, publish=lambda m: None, people_dirty=set(), username_of=lambda u: None), **k})
def writer(waits=False):
    w = S.Writer(hub(busy_t0=0.0 if waits else None)); w.q = queue.Queue(); S.WRITER = w; return w
said = lambda d=DAY: [l.split(":** ", 1)[1] for l in (MD(d).read_text(encoding="utf-8").splitlines() if MD(d).exists() else []) if ":** " in l]
def restart():
    S._day_cache.clear(); w = writer(); return w.recover_md()
class Killed(BaseException): pass

# ---- 1. speech a model failed on (the clock is ours: nothing here takes time)
now = [0.0]
def waiting():
    now[0] = 0.0; return S.Waiting(lambda: now[0])
piece = lambda n=1, s=1: (float(n), np.zeros(int(S.SR * s), np.float32), "Alice", ME, None)
BOTH = {"live", "2b"}
w = waiting()
check(w.failed(piece(), "live") and w.next(BOTH) is None, "speech the live model failed on waits: not tried at once on the same model")
w.worked("2b"); check(w.next(BOTH) is None, "the other model working says nothing about it")
w.worked("live"); e = w.next(BOTH); check(bool(e) and e["item"][0] == 1.0, "once its model works again it is tried")
check(w.failed(e["item"], "2b", e), "then the other model fails on it: that one has a try left too")
w.worked("live"); check(w.next(BOTH) is None, "which waits for that model")
w.worked("2b"); check(w.next({"live"}) is None and len(w.items) == 1, "and until it is there")
e = w.next(BOTH); check(bool(e) and not w.failed(e["item"], "2b", e) and not w.items, "a second failure on the same model is the end of it")
w = waiting(); w.failed(piece(), "live"); now[0] = 299; w.worked("live"); check(w.next(BOTH) is not None, "just under five minutes: still added")
w = waiting(); w.failed(piece(), "live"); now[0] = 301; w.worked("live"); check(w.next(BOTH) is None and not w.items, "past it: too old to add")
w = waiting(); w.hold(piece()); now[0] = 500; check(w.next({"live"}) is None and w.items, "a model still being loaded: it waits longer")
w.loaded("2b"); now[0] = 550; check(w.next(BOTH) is not None, "and counts from when that is ready")
w = waiting(); w.hold(piece()); now[0] = 601; w.loaded("2b"); check(w.next(BOTH) is None and not w.items, "but never past ten minutes")
w = waiting(); [w.failed(piece(i, 100), "live") for i in range(8)]
check([e["item"][0] for e in w.items] == [2.0, 3.0, 4.0, 5.0, 6.0, 7.0], f"at most ten minutes of sound, the oldest goes first ({[e['item'][0] for e in w.items]})")
w = waiting(); w.failed(piece(1), "live"); w.hold(piece(2)); w.off("2b"); check([e["item"][0] for e in w.items] == [1.0], "a model turned off lets go of its own speech only")

# ---- 2. both models failing at once, in the real loop with pretend models
sys.modules["voiceprint"] = None
FOREIGN = S.SR + 3
def until(f, s=10):
    end = time.time() + s
    while time.time() < end and not f(): time.sleep(0.01)
    return f()
class Lines:
    def __init__(self): self.lines = []
    def write(self, *a, **k): self.lines.append(a); return {"id": str(len(self.lines)), "text": a[4], "t": a[0], "end": a[0]}
    def flush_md(self, force=False): pass
    def replace(self, *a): pass
def loop(load):
    S.load_engine = load; q, w = queue.Queue(), Lines()
    h = types.SimpleNamespace(want=("granite-470m", "onnx", "small"), want_refine=("granite-2b", "onnx", "big"), refine_q=deque(), latency=deque(maxlen=50), model_ready=False, loading=None, model_error=None,
                              refine_id=None, refine_loading=None, refined=0, busy_t0=None, audio_s=0.0, proc_s=0.0, model_id=None, engine=None, model=None)
    threading.Thread(target=S.transcriber, args=(q, w, h, "en"), daemon=True).start()
    until(lambda: h.refine_id)
    return h, q, w
down, loads = {"small": True, "big": True}, []
def load(engine, repo, language):
    loads.append(repo)
    def run(a):
        if down[repo]: raise RuntimeError("device lost")              # (loading it again fails too, as long as the device is gone)
        if repo == "small" and len(a) == FOREIGN: return {"text": "", "pieces": [], "foreign": "Hola a todos."}
        return {"text": "Hello there.", "pieces": [("Hello there.", 0.0, 0.6)]}
    return run
fresh()
down["small"] = down["big"] = False
h, q, wl = loop(load); down["small"] = down["big"] = True
run_time = S.time; S.time = types.SimpleNamespace(**{**vars(time), "sleep": lambda s: time.sleep(min(s, .3))})      # (30 s between loads)
say = lambda t, n: q.put((float(t), np.full(n, .1, np.float32), "Alice", ME, None, [(0, float(t))]))
for t in (1, 2, 3): say(t, FOREIGN)
until(lambda: loads.count("small") >= 3)
check("device lost" in (h.model_error or "") and not h.model_ready, f"both models down: the app says so ({h.model_error})")
check(len(h.waiting.items) + q.qsize() + len(wl.lines) >= 3 and not wl.lines, "and the speech is kept")
down["small"] = down["big"] = False
until(lambda: len(wl.lines) >= 3); time.sleep(.2); S.time = run_time
check(sorted(l[0] for l in wl.lines) == [1.0, 2.0, 3.0], f"when they are back, each piece in another language is written, once ({[l[0] for l in wl.lines]})")
check(h.model_ready and not h.model_error, f"and the message goes ({h.model_error})")

# one failure on each model must not add up: the live one failing used the only try there was
turn = {"small": 1, "big": 1}
def load(engine, repo, language):
    def run(a):
        if len(a) == S.SR and not a.any(): return {"text": "warm", "pieces": []}
        if len(a) == FOREIGN:
            if turn[repo]: turn[repo] -= 1; raise RuntimeError("one bad moment")
            if repo == "small": return {"text": "", "pieces": [], "foreign": "Hola."}
        return {"text": "Hello there.", "pieces": [("Hello there.", 0.0, 0.6)]}
    return run
h, q, wl = loop(load); say(1, FOREIGN); until(lambda: not turn["small"])
say(2, S.SR + 1); until(lambda: not turn["big"]); say(3, S.SR + 1); until(lambda: len(wl.lines) >= 3)
check(1.0 in [l[0] for l in wl.lines], f"a piece both models missed once is still written ({[l[0] for l in wl.lines]})")

# its call is deleted while it waits: it doesn't come back
fresh(); turn.update(small=1, big=0); h, q, wl = loop(load); q.put((float(T), np.full(FOREIGN, .1, np.float32), "Alice", ME, WCH, [(0, float(T))])); until(lambda: not turn["small"] and h.waiting.items)
S.sync_log_deletion("call", "k", [[T - 1000, T + 1000, CH["ch"]]], [], {})
say(T + 3600000, S.SR + 1); until(lambda: wl.lines); time.sleep(.3)
check([l[0] for l in wl.lines] == [T + 3600000.0], f"speech from a call deleted meanwhile is left out ({[l[0] - T for l in wl.lines]})")

# words from just before its first line, or in a channel deleted whole: also gone. Said after the delete: a new call
fresh(); S.sync_log_deletion("call", "k", [[T, T + 60000, CH["ch"]]], [], {}, at=T + 300000)
check([S.in_deleted_call(T + s * 1000, CH["ch"]) for s in (-20, 30, 90, 290, 310)] == [True, True, True, True, False], "nor do its first and last words, which had no line yet")
check(not S.in_deleted_call(T, "900000000000000002") and not S.in_deleted_call(T - 1000000, CH["ch"]), "another channel's, or an earlier call's, do")

# much to catch up on: what is said now doesn't wait for all of it
turn.update(small=0, big=0); first = [True]; gate = threading.Event()
def load(engine, repo, language):
    if repo == "big": gate.wait(20)
    def run(a):
        if repo == "small" and len(a) == FOREIGN: return {"text": "", "pieces": [], "foreign": "Hola."}
        return {"text": "Hello there.", "pieces": [("Hello there.", 0.0, 0.6)]}
    return run
fresh(); S.load_engine = load; q, wl = queue.Queue(), Lines()
h = types.SimpleNamespace(want=("granite-470m", "onnx", "small"), want_refine=("granite-2b", "onnx", "big"), refine_q=deque(), latency=deque(maxlen=50), model_ready=False, loading=None, model_error=None,
                          refine_id=None, refine_loading=None, refined=0, busy_t0=None, audio_s=0.0, proc_s=0.0, model_id=None, engine=None, model=None)
threading.Thread(target=S.transcriber, args=(q, wl, h, "en"), daemon=True).start()
for i in range(40): say(i, FOREIGN)
until(lambda: hasattr(h, "waiting") and len(h.waiting.items) == 40)
real_write = wl.write
def write(*a, **k):
    if len(wl.lines) == 2: [say(1000 + i, S.SR + 1) for i in range(5)]                      # five live lines come in while it catches up
    return real_write(*a, **k)
wl.write = write; gate.set(); until(lambda: len(wl.lines) >= 45)
at = [i for i, l in enumerate(wl.lines) if l[0] >= 1000]
check(len(at) == 5 and at[-1] <= 14 and len(wl.lines) == 45, f"catching up takes turns with what is said now ({at})")

# ---- 3. killed between the data file and the .md
fresh(); w = writer(waits=True)
w.write(T, 1.0, ME, "Alice", "first", WCH); w.write(T + 2000, 1.0, YOU, "Bob", "second", WCH, bg=True)
check(said() == [] and NOTE().exists(), "two lines wait for their place in the .md")
n = restart(); check(n == 2 and said() == ["first", S.BG_MARK + "second"] and not NOTE().exists(), f"killed there: the next start adds them, in order ({said()})")
check(restart() == 0 and len(said()) == 2, "once")
MD().write_text(MD().read_text(encoding="utf-8").replace("first", "FIRST, corrected by hand"), encoding="utf-8"); check(restart() == 0 and said()[0].startswith("FIRST"), "and a line edited by hand later stays as it is")

def killed_at(n, run):
    """Run, and die at the n-th change to a file. False: it finished before that."""
    left, real = [n], {}
    def hook(owner, name, writes=lambda a, k: True):
        f = getattr(owner, name); real[(owner, name)] = f
        def g(*a, **k):
            if writes(a, k):
                left[0] -= 1
                if left[0] == 0: raise Killed()
            return f(*a, **k)
        setattr(owner, name, g)
    hook(os, "replace"); hook(Path, "unlink"); hook(Path, "write_text"); hook(Path, "open", lambda a, k: (a[1] if len(a) > 1 else k.get("mode", "r")) not in ("r", "rb"))
    try: run(); return False
    except Killed: return True
    finally:
        for (o, name), f in real.items(): setattr(o, name, f)
# Every step of two lines being written, and of the wait for the .md ending.
def two_lines():
    w = writer(waits=True); w.write(T, 1.0, ME, "Alice", "first", WCH); w.write(T + 2000, 1.0, ME, "Alice", "second", WCH); w.hub.busy_t0 = None; w.flush_md()
def rewrite():
    w = writer(waits=True); r = w.write(T, 1.0, ME, "Alice", "live words", WCH); w.replace([r], [(T, T + 500, "better words"), (T + D, T + D + 500, "after midnight")]); w.hub.busy_t0 = None; w.flush_md()
for name, run in (("two lines", two_lines), ("a rewrite", rewrite)):
    n, bad = 0, []
    while True:
        n += 1; fresh()
        died = killed_at(n, run)
        restart(); S._day_cache.clear()
        for d in (DAY, DAY2):
            want = sorted(r["text"] for r in S.load_day(d)) if JL(d).exists() else []
            if sorted(said(d)) != want: bad.append((n, d, want, said(d)))
        if not died: break
    check(n > 5 and not bad, f"{name}: killed at any of {n - 1} steps, the .md has the lines the data file has {bad[:2]}")

# a rewrite of a line that is in the .md already leaves the .md as it is, also when it is killed
n, bad = 0, []
while True:
    n += 1; fresh(); w = writer(); r = w.write(T, 1.0, ME, "Alice", "live words", WCH)
    died = killed_at(n, lambda: w.replace([r], [(T, T + 500, "better words")])); restart()
    if said() != ["live words"]: bad.append((n, said()))
    if not died: break
check(n > 1 and not bad, f"a line already in the .md isn't put there twice by a rewrite {bad[:2]}")
# another server that is still running (stopping, or started twice) writes its own lines
def other(code):
    p = subprocess.Popen([sys.executable, "-c", code]); import psutil; return p, [p.pid, psutil.Process(p.pid).create_time()]
def left_by(run):
    fresh(); w = writer(waits=True); w.write(T, 1.0, ME, "Alice", "still its own", WCH); d = json.loads(NOTE().read_text(encoding="utf-8")); NOTE().write_text(json.dumps({**d, "run": run}), encoding="utf-8"); return writer()
p, run = other("import time; time.sleep(60)")
w = left_by(run); n = w.recover_md(wait=.3); check(n == 0 and said() == [] and NOTE().exists(), f"a server that is still running keeps its lines ({said()})")
w = left_by([run[0], run[1] - 1000]); check(w.recover_md(wait=.3) == 1, "a later program with the same number is not that server"); p.kill(); p.wait()
p, run = other("import time; time.sleep(1)"); w = left_by(run); threading.Thread(target=p.wait, daemon=True).start()
check(w.recover_md(wait=20) == 1 and said() == ["still its own"], "one that stops meanwhile is waited for")
# only what is really still there
fresh(); w = writer(waits=True); w.write(T, 1.0, ME, "Alice", "gone at once", WCH); S.delete_group("call", S.day_data(DAY)[1][0]["id"]); check(not NOTE().exists(), "a deleted line isn't kept in the list of waiting ones")
fresh(); w = writer(waits=True); w.write(T, 1.0, ME, "Alice", "deleted later", WCH); w.write(T + 3000000, 1.0, ME, "Alice", "stays", WCH)
first = S.day_data(DAY)[1][-1]["id"]; first = min((c for c in S.day_data(DAY)[1]), key=lambda c: c["start"])["id"]
S.delete_group("call", first); restart(); check(said() == ["stays"], f"a line deleted before it reached the .md isn't added ({said()})")
fresh({DAY: [rec(1, T, "cut off delete"), {**rec(2, T + 1000, "from the other computer"), "via": "p"}, rec(3, T + 2000, "mine")]}, md=False)
NOTE().write_text(json.dumps({"lines": [[f"r0000000{i}", DAY] for i in (1, 2, 3)]}), encoding="utf-8"); S.sync_log_deletion("call", "k", [], ["r00000001"], {})
restart(); check(said() == ["mine"], f"nor one a stopped delete already logged, nor one from the other computer ({said()})")
for junk in ('{"lines": [1, ["x"], [5, 6], ["r00000003", "../../x"], ["r00000003", "2026-11-10"]]}', "[]", "{", '{"lines": 5}'):
    NOTE().write_text(junk, encoding="utf-8")
    try: restart()
    except Exception as e: check(False, f"a damaged list of waiting lines: {type(e).__name__} {e}")
check(said() == ["mine"], "a damaged list of waiting lines does no harm")

# the list can't be written: the lines are saved all the same
fresh(); (S.TRANSCRIPTS / S.WAITING_FILE).mkdir(); w = writer(waits=True); w.write(T, 1.0, ME, "Alice", "still saved", WCH)
check([r["text"] for r in S.load_day(DAY)] == ["still saved"], "a list that can't be written never costs the line itself"); w.flush_md(force=True); check(said() == ["still saved"], "nor its place in the .md")
# the .md saved by an editor without a last line break
fresh(); MD().write_text("# t\n\nmy own note", encoding="utf-8"); w = writer(); w.write(T, 1.0, ME, "Alice", "on its own line", WCH)
check(MD().read_text(encoding="utf-8").splitlines()[2:] == ["my own note", "", f"**[20:00:00] Alice \u00b7 Voice 1:** on its own line", ""], f"a line starts on a line of its own ({MD().read_text(encoding='utf-8')!r})")
# a write the disk cuts off is taken back, so the line isn't there twice after the retry
fresh({DAY: [rec(1, T, "before")]}); size = MD().stat().st_size
class Cut:
    def __init__(self, f): self.f = f
    def __enter__(self): return self
    def __exit__(self, *a): self.f.close()
    def __getattr__(self, n): return getattr(self.f, n)
    def write(self, b): self.f.write(b[:len(b) // 2]); raise OSError("disk full")
real_open = Path.open
Path.open = lambda self, *a, **k: Cut(real_open(self, *a, **k)) if a[:1] == ("rb+",) else real_open(self, *a, **k)
w = writer()
try: w.write(T + 2000, 1.0, ME, "Alice", "written twice?", WCH)
finally: Path.open = real_open
check(MD().stat().st_size == size, "half a line isn't left in the .md"); w.flush_md(); check(said() == ["before", "written twice?"], f"and the retry adds it once ({said()})")

# ---- 4. deletes the disk refuses halfway
trash = lambda: sorted(p.name for p in (S.TRANSCRIPTS / ".trash").glob("*")) if (S.TRANSCRIPTS / ".trash").exists() else []
def refusing(names, run):
    real = S.swap_in
    def swap(tmp, path):
        if path.name in names: raise PermissionError("locked by another program")
        real(tmp, path)
    S.swap_in = swap
    try: run(); return False
    except PermissionError: return True
    finally: S.swap_in = real; S._day_cache.clear()
two_days = lambda: {DAY: [rec(1, T, "day one"), {**rec(2, T + 1000, "Bob, day one"), "user": YOU}], DAY2: [{**rec(3, T + D, "day two")}]}
fresh(two_days()); KEY = S.ch_key(S.day_data(DAY)[1][0])
check(refusing([f"{DAY}.md", f"{DAY2}.md"], lambda: S.delete_group("channel", KEY)) and trash() == [], f"nothing could be cut: no copies stay behind in the trash ({trash()})")
for _ in range(3): refusing([f"{DAY}.md", f"{DAY2}.md"], lambda: S.delete_group("channel", KEY))
check(trash() == [], "however often it is tried")
fresh(two_days()); touched = {}; h = hub(); S.HUB, was = h, S.HUB
order = S.all_days(); done, stuck = order[0], order[1]
refusing([f"{stuck}.jsonl", f"{stuck}.md"], lambda: S.delete_group("channel", KEY))
check([x.startswith(done) for x in trash()] and all(x.startswith(done) for x in trash()) and len(trash()) == 2, f"stopped at the second day: only the first day's copies stay ({trash()})")
check(h.people_dirty == ({ME, YOU} if done == DAY else {ME}), f"and the people files of who lost lines are written again, no others ({h.people_dirty})"); S.HUB = was
fresh(two_days()); check(not refusing([], lambda: S.delete_group("channel", KEY)) and len(trash()) == 4 and not S.all_calls(), f"a delete that works keeps a copy of each file ({len(trash())})")
fresh(two_days()); refusing([f"{DAY}.jsonl", f"{DAY2}.jsonl"], lambda: S.delete_group("channel", KEY))
check(any(x.endswith(".md") for x in trash()) and any(x.endswith(".jsonl") for x in trash()), f"the .md was cut and the data file wasn't: what went is still in the trash ({trash()})")
# lines still waiting for the .md when the delete is refused
fresh(); MD().write_text("# t\n\n" + mdl(rec(1, T - 5000, "in there")), encoding="utf-8"); JL().write_text(json.dumps(rec(1, T - 5000, "in there")) + "\n", encoding="utf-8"); w = writer(waits=True); w.write(T, 1.0, ME, "Alice", "not deleted after all", WCH)
refusing([f"{DAY}.md"], lambda: S.delete_group("call", S.day_data(DAY)[1][0]["id"])); w.flush_md(force=True)
check(said() == ["in there", "not deleted after all"], f"a refused delete: a line that was waiting still gets into the .md ({said()})")
# the same from the other computer: who lost lines before it stopped is known
fresh(two_days()); S.HUB, was = hub(), S.HUB; h = S.HUB
refusing([f"{stuck}.md"], lambda: S.sync_import_records({"deleted": [{"id": "e1", "at": T + 2 * D, "kind": "channel", "key": KEY, "ranges": [[T, T + 1000, CH["ch"]], [T + D, T + D, CH["ch"]]], "keys": []}]}, "peer-x"))
check(h.people_dirty == ({ME, YOU} if done == DAY else {ME}) and len(S.all_calls()) == 1, f"a delete from the other computer that stops halfway: their files are written again ({h.people_dirty})"); S.HUB = was
# a copy half written
fresh(two_days()); (S.TRANSCRIPTS / ".trash").mkdir()
Path.open = lambda self, *a, **k: Cut(real_open(self, *a, **k)) if ".trash" in self.parts and a[:1] == ("x",) else real_open(self, *a, **k)
try: S.delete_group("channel", KEY); check(False, "a delete without a copy must stop")
except OSError: pass
finally: Path.open = real_open
S._day_cache.clear(); check(trash() == [] and len(S.all_calls()) == 2 and not S.sync_deletions(), f"a copy the disk cuts off doesn't stay, and nothing is deleted ({trash()})")
# two deletes in the same second
fresh({DAY: [rec(1, T, "a"), rec(2, T + 3600000, "b")]}); real_dt = S.dt
class Frozen(dt.datetime):
    @classmethod
    def now(cls, tz=None): return cls(2026, 11, 12, 1, 2, 3)
S.dt = types.SimpleNamespace(**{**vars(dt), "datetime": Frozen})
try:
    for c in sorted(c["id"] for c in S.day_data(DAY)[1]): S.delete_group("call", c); S._day_cache.clear()
finally: S.dt = real_dt
check(len(trash()) == 4 and sorted(json.loads(p.read_text(encoding="utf-8"))["text"] for p in (S.TRANSCRIPTS / ".trash").glob("*.jsonl")) == ["a", "b"], f"two deletes in one second keep their own copies ({trash()})")
# the lists can't be saved afterwards
fresh(two_days()); cid = S.day_data(DAY)[1][0]["id"]; S.set_archived(f"call:{cid}", True); real_save = S.save_archived
def no(keys): raise OSError("disk full")
S.save_archived = no
try: r = S.delete_group("call", cid); check(r["lines"] == 2, "the lines are gone: a list that can't be tidied doesn't make it a failed delete")
except OSError as e: check(False, f"a list that couldn't be tidied failed the delete ({e})")
finally: S.save_archived = real_save

# ---- 5. a window that stops reading, and threads that must go on
class Window:
    def __init__(self, stuck=False): self.stuck, self.got, self.cut = stuck, [], False; self.transport = types.SimpleNamespace(abort=lambda: setattr(self, "cut", True))
    async def send(self, d):
        if self.stuck: await asyncio.sleep(3600)
        self.got.append(json.loads(d))
class Clients(list):                             # (in this order: the stuck one first)
    def discard(self, c): self.remove(c)
real_wait, S.SEND_WAIT_S = S.SEND_WAIT_S, .3
async def send():
    a, b, c = Window(), Window(True), Window(); hh = types.SimpleNamespace(clients=Clients([b, a, c])); t = asyncio.ensure_future(S.Hub._send(hh, {"type": "line", "n": 1}))
    await asyncio.sleep(.1); early = len(a.got) + len(c.got); await asyncio.wait_for(t, 5); return early, a, b, c, hh
early, a, b, c, hh = asyncio.run(send()); S.SEND_WAIT_S = real_wait
check(early == 2, f"a window that doesn't read holds up no other ({early} of 2 had it)"); check(b.cut and hh.clients == [a, c], "and is let go of")
# a person's file that can't be written is tried again
fresh({DAY: [rec(1, T, "hi")]}); h = hub(people_dir={ME: {"username": "al"}}, username_of=lambda u: "al"); people = S.TRANSCRIPTS.parent / "people"; people.write_text("in the way", encoding="utf-8")
S.write_people_files(h, [ME]); check(h.people_dirty == {ME}, "a person's file that couldn't be written is on the list for the next round")
people.unlink(); h.people_dirty = set(); S.write_people_files(h, [ME]); check(not h.people_dirty and (people / "al.md").exists(), "and one that could isn't")
class Stop(BaseException): pass
turns = []
def work(self): turns.append(1); raise (Stop() if len(turns) > 2 else RuntimeError("odd line"))
real_sleep = S.time.sleep
S.time.sleep = lambda s: None; quick = threading.Event.wait; threading.Event.wait = lambda self, t=None: True
try: S.PersonaBook._loop(types.SimpleNamespace(_work=lambda: work(None), wake=threading.Event()))
except Stop: pass
finally: threading.Event.wait = quick; S.time.sleep = real_sleep
check(len(turns) == 3, f"reading personalities goes on after an error ({len(turns)})")
check(S.parse_parts("2026-11-10~1~2~c") == [("2026-11-10", 1, 2, "c")], "a stretch of a call is read")
for raw in ("2026-11-10~\u00b2~5~c", "2026-11-10~\u0661~\u0662~c"):
    try: check(S.parse_parts(raw) is None, f"a number written in odd digits is refused ({raw!r})")
    except Exception as e: check(False, f"odd digits: {type(e).__name__}")

# ---- the computer's time zone changed since the lines were said
if hasattr(time, "tzset"):
    old_tz = os.environ.get("TZ")
    def zone(z): os.environ["TZ"] = z; time.tzset(); S._day_cache.clear()
    try:
        zone("America/New_York")
        TZ0 = int(dt.datetime(2026, 11, 10, 20).timestamp() * 1000)
        lines = [rec(i, TZ0 + i * 20000, "yeah" if i % 4 == 0 else f"line number {i}") for i in range(12)]
        other = [rec(50 + i, TZ0 + i * 20000 + 7000, f"next door {i}", ch="900000000000000002", chName="Voice 2") for i in range(4)]
        for z in ("Europe/London", "America/Los_Angeles", "Asia/Kathmandu"):
            zone("America/New_York"); fresh({DAY: sorted(lines + other, key=lambda r: r["t"])}); zone(z)
            check(len(S.day_data(DAY)[0]) == 16, f"opened in {z}: each line once ({len(S.day_data(DAY)[0])})")
            call = next(c for c in S.day_data(DAY)[1] if c["ch"] == CH["ch"]); S.delete_group("call", call["id"])
            check(sorted(said()) == [f"next door {i}" for i in range(4)] and len(S.day_data(DAY)[0]) == 4, f"and a call deleted there is gone from the readable file too ({len(said())} lines left)")
            zone("America/New_York"); check(len(S.day_data(DAY)[0]) == 4, "also back home")
        # the day the clocks went back in one zone: calls before and after it are off by different amounts
        zone("America/New_York"); d2 = "2026-11-01"; at = lambda h, m: int(dt.datetime(2026, 11, 1, h, m).timestamp() * 1000)
        parts = [[rec(100 * k + i, at(h, 10) + i * 15000, w) for i, w in enumerate(ws)] for k, (h, ws) in enumerate(((0, [f"a{i}" for i in range(30)]), (2, [f"b{i}" for i in range(5)]), (3, [f"c{i}" for i in range(5)])))]
        fresh({d2: sum(parts, [])}); zone("Europe/London")
        check(len(S.day_data(d2)[0]) == 40, f"a day the clocks changed: each line once ({len(S.day_data(d2)[0])})")
        S.delete_group("call", next(c for c in S.day_data(d2)[1] if c["start"] == at_b)["id"]) if (at_b := parts[1][0]["t"]) else None
        check(not [w for w in said(d2) if w[0] == "b"] and len(said(d2)) == 35, f"and only the call you delete goes ({sorted({w[0] for w in said(d2)})}, {len(said(d2))})")
        # a day half from before the data file, in the same zone: the old lines still show
        zone("America/New_York"); fresh({DAY: lines}); old = [rec(80 + i, TZ0 - 3600000 + i * 9000, f"older words {i}") for i in range(5)]
        MD().write_text("# t\n\n" + "".join(mdl(r) for r in old + lines), encoding="utf-8"); S._day_cache.clear()
        check(len(S.day_data(DAY)[0]) == 17, "lines from before the data file still count")
    finally:
        if old_tz is None: os.environ.pop("TZ", None)
        else: os.environ["TZ"] = old_tz
        time.tzset(); S._day_cache.clear()

# ---- a call over midnight whose first day was deleted goes on
fresh(); mid = int(dt.datetime(2026, 11, 11).timestamp() * 1000)
S.sync_log_deletion("call", "k", [[mid - 600000, mid - 10000, CH["ch"]]], [], {}, at=mid + 60000)
check([S.in_deleted_call(mid + s * 1000, CH["ch"]) for s in (-5, 50)] == [True, False], "the next day's words aren't part of the day that was deleted")

# ---- a call deleted while its last words are still being transcribed
fresh(); busy, on = threading.Event(), threading.Event()
def load(engine, repo, language):
    def run(a):
        if len(a) == S.SR + 7: busy.set(); on.wait(10)
        return {"text": "Hello there.", "pieces": [("Hello there.", 0.0, 0.6)]}
    return run
h, q, wl = loop(load); T0 = int(time.time() * 1000) - 5000
put = lambda t, n: q.put((float(t), np.full(n, .1, np.float32), "Alice", ME, WCH, [(0, float(t))]))
put(T0, S.SR + 7); busy.wait(10); put(T0 + 1000, S.SR + 1)
S.sync_log_deletion("call", "k", [[T0 - 60000, T0, CH["ch"]]], [], {}); on.set()
put(T0 + 60000, S.SR + 1); until(lambda: wl.lines); time.sleep(.3)
check([l[0] - T0 for l in wl.lines] == [60000.0], f"words still in the queue go with it; what is said later is kept ({[l[0] - T0 for l in wl.lines]})")

# ---- a full disk: the log can't be written either, and that must not end anything
class FullDisk:
    encoding = "utf-8"
    def write(self, x): raise OSError(28, "No space left on device")
    def flush(self): raise OSError(28, "No space left on device")
def printing(stream, f):
    real = sys.stdout, sys.stderr; sys.stdout = sys.stderr = stream
    try: return f()
    except OSError: return "stopped"
    finally: sys.stdout, sys.stderr = real
check(printing(FullDisk(), lambda: print("x", flush=True)) == "stopped", "a full disk makes print() fail")
check(printing(S.SafeLog(FullDisk()), lambda: print("x", flush=True) or "goes on") == "goes on" and S.SafeLog(FullDisk()).encoding == "utf-8", "but not through the server's own log")
def failing(engine, repo, language):
    def run(a):
        if len(a) == S.SR + 9: raise RuntimeError("bad chunk")
        return {"text": "Hello there.", "pieces": [("Hello there.", 0.0, 0.6)]}
    return run
fresh(); h, q, wl = loop(failing); T0 = int(time.time() * 1000) - 5000
def spoken():
    put(T0, S.SR + 9); put(T0 + 1000, S.SR + 1); until(lambda: wl.lines); return len(wl.lines)
check(printing(S.SafeLog(FullDisk()), spoken) == 1, "the transcriber goes on after an error it couldn't log")

# ---- the resource meter asks for the processes once a round, not once for each of them
import psutil
asked, real = [], psutil.Process.children
def children(self, recursive=False): asked.append(self.pid); return [types.SimpleNamespace(pid=p) for p in ((9e6, 9e6 + 1, 9e6 + 2) if len(asked) % 2 else (9e6 + 2, 9e6 + 3, 9e6 + 4, 9e6 + 5))]
psutil.Process.children = children; got = threading.Event()
hm = types.SimpleNamespace(parent_pid=os.getppid(), res={}, audio_s=0.0, proc_s=0.0, latency=deque(), queue=None, refine_q=deque(), publish=lambda m: got.set(), model_ready=False)
threading.Thread(target=lambda: S.Hub.sample_resources(hm), daemon=True).start(); until(lambda: len(asked) >= 2, 10); time.sleep(.3)
check(len(asked) == 2, f"the resource meter lists the processes twice a round, however many there are ({len(asked)})")
psutil.Process.children = real

# ---- an update that needs new parts leaves a note until they are installed
def repo(*parts, clash=False):
    base = Path(tempfile.mkdtemp()); src, here = base / "src", base / "here"
    def g(at, *a): subprocess.run(["git", "-C", str(at), "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", "-c", "core.autocrlf=false", *a], check=True, capture_output=True)
    src.mkdir(); g(src, "init", "-q", "-b", "main")
    def put_in(at, v, names):
        (at / "VERSION").write_text(v)
        for n in names: (at / n).parent.mkdir(parents=True, exist_ok=True); (at / n).write_text(v)
        g(at, "add", "-A"); g(at, "commit", "-qm", v)
    put_in(src, "1.0.0", ["server/uv.lock", "app/desktop/package.json", "app/mac/build.sh", "server/server.py"]); g(base, "clone", "-q", str(src), str(here))
    put_in(src, "1.0.1", parts); g(src, "tag", "-a", "v1.0.1", "-m", "notes")
    if clash: put_in(here, "1.0.0", ["other"])
    return here
def updated(here, noted=None):
    S.ROOT, S.PARTS_FILE = here, here / "update-parts.json"
    if noted: S.PARTS_FILE.write_text(json.dumps(noted))
    r = S.Updater(hub()).apply(); return r, json.loads(S.PARTS_FILE.read_text()) if S.PARTS_FILE.exists() else None
was = S.ROOT, S.PARTS_FILE
r, left = updated(repo("server/uv.lock")); check(r["ok"] and r["deps"] and left == {"rebuild": False, "app": False, "deps": True}, f"new Python packages are noted before Restart now ({r}, {left})")
r, left = updated(repo("server/server.py")); check(r["ok"] and left is None, f"an update of code alone leaves no note ({r}, {left})")
r, left = updated(repo("app/desktop/package.json"), {"deps": True}); check(r["ok"] and left == {"rebuild": True, "app": True, "deps": True}, f"what an earlier update left is kept ({r}, {left})")
r, left = updated(repo("server/uv.lock", clash=True)); check(not r["ok"] and left is None, f"an update that couldn't go in leaves none ({r}, {left})")
r, left = updated(repo("server/uv.lock", clash=True), {"app": True}); check(not r["ok"] and left == {"app": True}, f"or the one from before ({r}, {left})")
S.ROOT, S.PARTS_FILE = was

# ---- the small models that couldn't be downloaded at the first start are tried again
import importlib.util
class Hub404(OSError): pass
offline, damaged, got, broken_for_good = [0], [False], [], [False]
def download(repo, file, local_files_only=False, force_download=False):
    if local_files_only and offline[0] >= 0 and not damaged[0]: raise Hub404("not saved here")
    if not local_files_only and offline[0] > 0: offline[0] -= 1; raise Hub404("no internet")
    if force_download: damaged[0] = broken_for_good[0]
    got.append("again" if force_download else "saved" if local_files_only else "new"); return "model"
class Session:
    def __init__(self, path, *a, **k):
        if damaged[0]: raise RuntimeError("Protobuf parsing failed")
    def run(self, _, x): return [np.zeros((1, 1), np.float32), x["state"]] if "state" in x else [np.ones((1, 4), np.float32)]
fakes = {"onnxruntime": types.SimpleNamespace(SessionOptions=types.SimpleNamespace, InferenceSession=Session), "huggingface_hub": types.SimpleNamespace(hf_hub_download=download)}
kept = {k: sys.modules.get(k) for k in fakes}; sys.modules.update(fakes); waits, states = [], []
def vad(tries, broken=False):
    offline[0], damaged[0] = tries, broken; S.Vad.model, S.Vad.state, S.Vad.fresh = None, "off", False; [x.clear() for x in (waits, states, got)]
    S.Vad.again = staticmethod(lambda s: (waits.append(s), states.append((S.Vad.state, S.Vad.model))) and None)
    S.Vad.keep_loading(); return S.Vad.state
check(vad(0) == "ready" and not waits and S.Vad.model, f"voice detection loads ({S.Vad.state})")
check(vad(6) == "ready" and waits == [30, 60, 120, 240, 300, 300] and set(states) == {("waiting", None)}, f"no internet at the first start: tried again until it is there ({waits}, {S.Vad.state})")
check(vad(0, broken=True) == "ready" and got == ["saved", "again"] and not waits, f"a damaged saved copy is fetched again ({got})")
broken_for_good[0] = True; S.Vad.model, S.Vad.state, S.Vad.fresh, damaged[0] = None, "off", False, True; got.clear()
[S.Vad.load() for _ in range(5)]
check(S.Vad.state == "waiting" and got.count("again") == 1, f"a file that never opens is fetched again only once ({got.count('again')})"); broken_for_good[0] = damaged[0] = False
sys.modules["onnxruntime"] = None; check(vad(0) == "failed" and not waits, f"a missing package isn't waited for ({S.Vad.state}, {waits})"); sys.modules.update(fakes)
seg = S.Segmenter(queue.Queue(), 0.01, "Alice", ME); loud = np.full(1600, .1, np.float32); vad(0); there, S.Vad.model = S.Vad.model, None
[seg.push(1000.0 + i * 100, loud) for i in range(5)]; S.Vad.model = there; [seg.push(1500.0 + i * 100, loud * (i < 2)) for i in range(12)]
check(seg.out.qsize() == 1, f"a sentence going on when it arrives is kept ({seg.out.qsize()})")
S.Vad.model, S.Vad.state = None, "off"
spec = importlib.util.spec_from_file_location("vp", Path(S.__file__).with_name("voiceprint.py")); V = importlib.util.module_from_spec(spec); spec.loader.exec_module(V)
clock = [1000.0]; V.time = types.SimpleNamespace(**{**vars(time), "monotonic": lambda: clock[0]})
offline[0] = 2; e = V.Embedder(); tried = lambda: (e.load(wait=True), offline[0])[1]
check(tried() == 1 and tried() == 1 and e.sess is None and e.error, "own-voice detection: not tried again at once")
clock[0] += 31; first = tried(); clock[0] += 31; same = tried(); clock[0] += 31; tried()
check((first, same) == (0, 0) and e.sess is not None and e.error is None, f"but after 30 s, then 60 s, until it is there ({first}, {same}, {e.error})")
damaged[0] = True; e = V.Embedder(); e.load(wait=True); check(e.sess is not None and got[-1] == "again", "and a damaged copy is fetched again")
broken_for_good[0] = damaged[0] = True; got.clear(); e = V.Embedder()
for _ in range(5): e.load(wait=True); clock[0] += 400
check(got.count("again") == 1 and e.sess is None, f"but one that never opens only once ({got})"); broken_for_good[0] = damaged[0] = False
sys.modules["onnxruntime"] = None; e = V.Embedder(); e.load(wait=True); check(e.retry_at == float("inf"), "without the package it stays off"); [sys.modules.__setitem__(k, v) if v else sys.modules.pop(k, None) for k, v in kept.items()]

# ---- a rewrite asks only for its own lines, and gets the answer the whole day would give
A, B, C = rec(1, T, "one"), rec(2, T + 5000, 'quote "r00000003"'), rec(3, T + 9000, "three", id='odd "id" \u00e9')
def there(ids, *recs, cut=""):
    fresh({DAY: list(recs)}, md=False); JL().write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in recs) + cut, encoding="utf-8")
    alive = {r.get("id") for r in S.load_day(DAY)}; full = all(i in alive for i in ids); quick = S.still_there({DAY, DAY2}, ids)
    return quick if quick == full else f"differs: {quick}, {full}"
note = lambda *ids: {"tomb": True, "t": T, "replaces": list(ids), "ch": CH["ch"]}
check(there([A["id"], C["id"]], A, B, C) is True, "lines that are there"); check(there(["r00000003"], A, B) is False, "words that look like an id aren't the line")
check(there([A["id"]], A, B, note(A["id"])) is False and there([B["id"]], A, B, note(A["id"])) is True, "a line rewritten already; another one")
check(there([A["id"], C["id"]], A, B) is False and there([A["id"]]) is False, "one of them deleted; a day without lines")
check(there([B["id"]], A, cut=json.dumps(B)[:60]) is False and there([A["id"]], A, B, cut='{"id": "r00000001", "t": 1') is True, "a write that was cut off")

# ---- a long day where the same words were said thousands of times is read at once
for what, shift in (("", 0), (" after a time zone change", 3600000)):
    many = [rec(i, T - 60000000 + i * 5000, "Yeah.") for i in range(12000)]; fresh({DAY: many}, md=False)
    MD().write_text("# t\n\n" + "".join(mdl({**r, "t": r["t"] + shift}) for r in many), encoding="utf-8"); t0 = time.thread_time(); read = S.load_day(DAY); t0 = time.thread_time() - t0
    check(t0 < 3 and [r["id"] for r in read] == [r["id"] for r in many], f"12,000 lines of the same word{what} ({t0:.2f} s)")

print("\nFAILED: " + "; ".join(fails) if fails else "\nPASS")
sys.exit(1 if fails else 0)
