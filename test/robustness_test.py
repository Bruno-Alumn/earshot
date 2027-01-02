"""Robustness of the transcript store and the transcriber: broken or stray records,
a line cut off by a crash, deletes against lines still waiting for the .md, merged
calls in overlapping channels, records from the other computer, and a transcriber
that must keep going (and free a model it no longer uses).
  cd server && uv run python ../test/robustness_test.py"""
import gc, json, queue, re, sys, tempfile, threading, time, types, weakref, atexit, shutil
from collections import deque
from pathlib import Path
sys.argv = ["x"]; sys.path.insert(0, "."); sys.stdout.reconfigure(errors="replace")     # (as the server does)
import numpy as np
import server as S

fails = []
def check(ok, what):
    print(("  ok   " if ok else "  FAIL ") + what)
    if not ok:
        fails.append(what)

tempfile.tempdir = tempfile.mkdtemp()      # everything below goes in here, and goes away at the end
atexit.register(shutil.rmtree, tempfile.tempdir, True)
root = Path(tempfile.mkdtemp())
S.TRANSCRIPTS = root / "transcripts"; S.TRANSCRIPTS.mkdir()
(root / "settings.json").write_text(json.dumps({"personality": False, "qaLinks": False}), encoding="utf-8")
day = "2026-11-10"
T = int(time.mktime(time.strptime(day + " 20:00:00", "%Y-%m-%d %H:%M:%S")) * 1000)
CH = {"ch": "900000000000000001", "chName": "Voice 1", "guild": "800000000000000001", "guildName": "Test"}
def rec(i, t, text, **kw):
    return {"id": f"r{i:08d}", "t": t, "end": t + 1000, "user": "111111111111111111", "speaker": "Alice", "text": text, **CH, **kw}

# 1. stray values and broken records in a day file are skipped, not fatal
jl = S.TRANSCRIPTS / f"{day}.jsonl"
jl.write_text("\n".join([
    json.dumps(rec(1, T, "a good line")),
    "123", "null", "[1, 2]", json.dumps({"x": 1}), json.dumps({"t": "soon", "text": "t is not a number"}),
    json.dumps({"id": "r00000002", "t": T + 2000, "user": "111111111111111111", "text": "no end, no speaker"}),
    json.dumps(rec(3, T + 4000, "another good line")),
]) + "\n", encoding="utf-8")
try:
    recs, calls = S.day_data(day)
    check(len(recs) == 3 and len(calls) == 1, f"day_data skips stray values and loads the rest ({len(recs)} lines, {len(calls)} calls)")
    r2 = next(r for r in recs if r["id"] == "r00000002")
    check(r2["end"] == r2["t"] and r2["speaker"] == "", "a line missing its end and speaker still loads")
except Exception as e:
    check(False, f"day_data on a broken file raised {type(e).__name__}: {e}")
try:
    res = S.search_all("good")
    check(res["total"] == 2, f"search works over a broken file ({res['total']} hits)")
except Exception as e:
    check(False, f"search raised {type(e).__name__}: {e}")

# 2. a record cut off by a crash doesn't swallow the next one
jl2 = S.TRANSCRIPTS / "2026-11-11.jsonl"
jl2.write_text(json.dumps(rec(10, T + 86400000, "before the crash")) + "\n" + '{"id": "r00000011", "t": 17', encoding="utf-8")
S.append_jsonl(jl2, [rec(12, T + 86400000 + 5000, "after the crash")])
got = [r["id"] for r in S.load_day("2026-11-11")]
check(got == ["r00000010", "r00000012"], f"the line after a cut-off record is kept ({got})")

# 3. delete with broken lines in the file, and lines still waiting for the .md
hub = types.SimpleNamespace(people={}, busy_t0=None, publish=lambda m: None, people_dirty=set(), username_of=lambda uid: None)
w = S.Writer(hub); w.q = queue.Queue()
S.WRITER = w
d3 = "2026-11-12"
T3 = T + 2 * 86400000
hub.busy_t0 = T3 - 10000                    # someone mid-sentence from before: new lines wait for the .md
r_a = w.write(T3, 1.0, "111111111111111111", "Alice", "this line is deleted before it reaches the md", CH)
r_b = w.write(T3 + 2000, 1.0, "111111111111111111", "Alice", "so is this one", CH)
with (S.TRANSCRIPTS / f"{d3}.jsonl").open("a") as f:
    f.write("42\n")
check(len(w.pending) == 2, "two lines wait for the .md")
call = S.day_data(d3)[1][0]
try:
    out = S.delete_group("call", call["id"])
    check(out["lines"] == 2, f"delete_group with a stray value in the file ({out['lines']} lines)")
except Exception as e:
    check(False, f"delete_group raised {type(e).__name__}: {e}")
check(not w.pending, "deleted lines are no longer waiting for the .md")
hub.busy_t0 = None
w.flush_md(force=True)
md = S.TRANSCRIPTS / f"{d3}.md"
check(not md.exists() or "deleted before it reaches" not in md.read_text(encoding="utf-8"), "and never get written to the .md afterwards")

# 4. watermark: a person whose utterance empties between two reads (the event loop flushes it)
class Flaky:
    def __init__(self): self.n = 0
    @property
    def cur(self):
        self.n += 1
        return [(1000.0, None)] if self.n % 2 else []
hub4 = types.SimpleNamespace(people={"a": Flaky(), "b": types.SimpleNamespace(cur=[(5000.0, None)])}, busy_t0=None)
w4 = S.Writer(hub4); w4.q = queue.Queue()
check(w4.watermark() in (1000.0, 5000.0), f"watermark keeps the other people's marks when one empties mid-read ({w4.watermark()})")

# 5. merged calls: a stale id resolves to the nearest call, not the first that covers the time
calls5 = {"2026-11-13": [
    {"id": "2026-11-13@1000", "start": 1000, "end": 9_000_000, "ch": "c1"},
    {"id": "2026-11-13@3599998", "start": 3_599_998, "end": 5_000_000, "ch": "c2"},
    {"id": "2026-11-13@100", "start": 100, "end": 900, "ch": "c3"},
]}
old = (S.day_data, S.all_days, S.merge_groups)
S.day_data = lambda d: ([], calls5.get(d, []))
S.all_days = lambda: list(calls5)
S.merge_groups = lambda: [["2026-11-13@3600000", "2026-11-13@100"]]
try:
    g = S.resolved_groups()
    check(g == [["2026-11-13@3599998", "2026-11-13@100"]], f"a stale merge id goes to the nearest call in time ({g})")
finally:
    S.day_data, S.all_days, S.merge_groups = old

# 6. records from the other computer are checked one by one
good = {"id": "x1", "t": T, "end": T + 1000, "user": "1", "speaker": "A", "text": "hi"}
check(S.sync_clean_rec(good) == good, "a normal record passes unchanged")
check(S.sync_clean_rec({"tomb": True, "t": T, "replaces": ["a", "b"]}) is not None, "a tombstone passes")
for bad, why in [(None, "not an object"), ({"t": "x", "text": "a"}, "t not a number"), ({"t": True, "text": "a"}, "t a boolean"),
                 ({"t": 10 ** 16, "text": "a"}, "t far in the future"), ({"t": T}, "no text"), ({"t": T, "text": 5}, "text not a string"),
                 ({"tomb": True, "t": T, "replaces": "abc"}, "replaces not a list"), ({"t": T, "text": "a", "user": 5}, "user not a string")]:
    check(S.sync_clean_rec(bad) is None, f"skipped: {why}")
before = S.load_day(day)
res6 = S.sync_import_records({"records": [["k1", None], "junk", ["k2", {"t": "bad"}], ["k3", {**rec(50, T + 9000, "from the peer")}]]}, "peer-test")
check(res6["added"] == 1 and len(S.load_day(day)) == len(before) + 1, f"an import with broken records keeps the good one ({res6['added']} added)")
res6b = S.sync_import_records({"deleted": [{"id": "dd1", "kind": "call", "key": "x", "ranges": [["a", "b", None], [1, 2]], "keys": [5, None]}]}, "peer-test")
check(res6b["deleted"] == 0, "a deletion with broken stretches and keys is applied safely (nothing matched)")

# 7. a deletion from the other computer that cut lines this machine's copy had beyond the
#    sender's own stretch is logged again, by key, so they can't come back from here
d7 = "2026-11-14"
T7 = T + 4 * 86400000
lines7 = [rec(70, T7, "both heard this"), rec(71, T7 + 60000, "both heard this too"), rec(72, T7 + 180000, "only this machine heard the end")]
(S.TRANSCRIPTS / f"{d7}.jsonl").write_text("".join(json.dumps(r) + "\n" for r in lines7), encoding="utf-8")
S._day_cache.pop(d7, None)
entry = {"id": "del7", "at": T7 + 600000, "kind": "call", "key": f"{d7}@{T7}", "ranges": [[T7, T7 + 61000, CH["ch"]]], "keys": []}
S.sync_import_records({"deleted": [entry]}, "peer-test")
left = [r["id"] for r in S.load_day(d7)]
logged = [json.loads(l) for l in (S.sync_dir() / "deleted.jsonl").read_text(encoding="utf-8").splitlines()]
follow = [e for e in logged if e["id"] != "del7" and "r00000072" in (e.get("keys") or [])]
check(not left, f"the whole local copy of the call went ({left})")
check(len(follow) == 1 and not follow[0]["ranges"] and "r00000070" not in follow[0]["keys"],
      "the line beyond the sender's stretch is logged again by key only")

# 8. the transcriber survives a failing write, and lets go of a model it no longer uses
class Model:                                     # something a weakref can watch
    def __init__(self, name): self.name = name
    def __call__(self, audio): return {"text": "Hello there.", "pieces": [("Hello", 0.0, 0.3), (" there.", 0.3, 0.6)]}
made = {}
def fake_load(engine, repo, language):
    m = Model(repo); made[repo] = weakref.ref(m); return m
S.load_engine = fake_load
sys.modules["voiceprint"] = None                 # own-voice detection off (no model download)
class FlakyWriter:
    def __init__(self): self.calls, self.lines = 0, []
    def write(self, *a, **k):
        self.calls += 1
        if self.calls == 1:
            raise OSError("disk full")
        self.lines.append(a); return {"id": str(self.calls)}
    def flush_md(self, force=False): pass
    def replace(self, *a): pass
q8 = queue.Queue()
hub8 = types.SimpleNamespace(want=("granite-470m", "onnx", "small"), want_refine=None, refine_q=deque(), latency=deque(maxlen=50),
                             model_ready=False, loading=None, model_error=None, refine_id=None, refine_loading=None, refined=0,
                             busy_t0=None, audio_s=0.0, proc_s=0.0, model_id=None, engine=None, model=None)
fw = FlakyWriter()
th = threading.Thread(target=S.transcriber, args=(q8, fw, hub8, "en"), daemon=True); th.start()
audio = np.zeros(S.SR, np.float32)
for i in range(2):
    q8.put((time.time() * 1000, audio, "Alice", "111111111111111111", None, [(0, time.time() * 1000)]))
for _ in range(100):
    if fw.lines: break
    time.sleep(0.05)
check(th.is_alive() and len(fw.lines) >= 1, f"a failed write doesn't stop the transcriber ({len(fw.lines)} written, alive {th.is_alive()})")
hub8.want_refine = ("granite-2b", "onnx", "big")
for _ in range(100):
    if hub8.refine_id: break
    time.sleep(0.05)
check(hub8.refine_id == "granite-2b", "the rewrite model loads")
hub8.want_refine = None
for _ in range(100):
    if hub8.refine_id is None: break
    time.sleep(0.05)
time.sleep(0.6)                                   # one more loop, then collect
gc.collect()
check(made["big"]() is None, "turning the rewrite model off frees it (nothing else keeps it)")

# 9. deleting a call cuts only its own channel's lines from the .md (two calls at once)
d9 = "2026-11-15"; T9 = T + 5 * 86400000
CH2 = {"ch": "900000000000000002", "chName": "Voice 2", "guild": CH["guild"], "guildName": CH["guildName"]}
recs9 = [rec(90, T9, "voice one starts"), {**rec(91, T9 + 1000, "voice two at the same time"), **CH2},
         rec(92, T9 + 3000, "voice one again"), {**rec(93, T9 + 3000, "voice two again"), **CH2}]
(S.TRANSCRIPTS / f"{d9}.jsonl").write_text("".join(json.dumps(r) + "\n" for r in recs9), encoding="utf-8")
def mdl(r):
    w = time.strftime("%H:%M:%S", time.localtime(r["t"] / 1000))
    return f"**[{w}] {r['speaker']} \u00b7 {r['chName']}:** {r['text']}\n\n"
(S.TRANSCRIPTS / f"{d9}.md").write_text("# t\n\n" + "".join(mdl(r) for r in recs9), encoding="utf-8")
S._day_cache.pop(d9, None)
c9 = next(c for c in S.day_data(d9)[1] if c["ch"] == CH["ch"])
S.delete_group("call", c9["id"])
md9 = (S.TRANSCRIPTS / f"{d9}.md").read_text(encoding="utf-8")
check("voice one" not in md9, "the deleted call's lines left the .md")
check("voice two at the same time" in md9 and "voice two again" in md9, "the other channel's lines at the same moments stayed in the .md")
check(S.md_in(T9, "Ana \u00b7 Late \u00b7 Night", [(T9, T9, "Late \u00b7 Night")]), "a channel name with a dot in it still matches its own lines")
check(not S.md_in(T9, "Ana \u00b7 Voice 2", [(T9, T9, "Late \u00b7 Night")]), "and not another channel's")

# 10. unreadable archive or merges: never sent or merged as empty, and kept aside when replaced
S.archive_path().write_text('{"keys": ["call:x", ', encoding="utf-8")                    # cut off mid-write
check(S.json_unreadable(S.archive_path(), "keys"), "a cut-off archive.json reads as unreadable")
check(not S.json_unreadable(root / "nope.json", "keys"), "a missing file is fine (nothing saved yet)")
parts10 = S.sync_parts(["archive", "merges"])
check("archive" not in parts10 and "merges" in parts10, "sync leaves out the unreadable archive, still sends merges")
S.sync_import_parts({"archive": ["call:y"]}, "peer-test", "pull")
check(S.archive_path().read_text(encoding="utf-8").startswith('{"keys": ["call:x", '), "an import doesn't overwrite an unreadable archive")
S.set_archived("call:z", True)
check((root / "archive.json.damaged").exists(), "replacing it locally keeps a copy of the damaged file")
check(S.archived_keys() == {"call:z"}, "and the new archive reads back")

# 11. the deletion log is read again when it grows, not before
n0 = len(S.sync_deletions())
with S.JSONL_LOCK:
    S.sync_log_deletion("call", "k", [], ["somekey"], {})
check(len(S.sync_deletions()) == n0 + 1, "a new deletion shows at once")
a1 = S.sync_deletions(); a1.append({"id": "mine"})
check(len(S.sync_deletions()) == n0 + 1, "changing the returned list doesn't change the log")

# 12. paid API calls: the first failure cancels the ones not started yet
started = []
def job(i):
    started.append(i)
    if i == 0:
        raise RuntimeError("rate limited")
    time.sleep(0.05)
    return i
try:
    S.run_all_or_none(job, list(range(40)), workers=2)
    check(False, "run_all_or_none should raise the first error")
except RuntimeError as e:
    check(str(e) == "rate limited", "the first error is raised")
check(len(started) < 10, f"calls not started yet are cancelled ({len(started)} of 40 ran)")
check(S.run_all_or_none(lambda x: x * 2, [1, 2, 3]) == [2, 4, 6], "all good: results in order")

# 13. English only: a line of game words and names the table doesn't know isn't dropped on one stray word
check(not S.not_english("Yep, Marooney spawn de de."), "game slang plus a stutter stays")
check(S.not_english("Hola todos, que tal estis? Maana vamos a la reunion con el equipo."), "a Spanish sentence is still dropped")
check(S.not_english("Ja."), "a lone foreign word is still dropped")

# 14. more ways a transcript could lose or bring back lines
import datetime as dt, os
CH = {**CH}; ME = "111111111111111111"
def fresh(day_recs):
    """A new data folder holding these days."""
    r = Path(tempfile.mkdtemp()); S.TRANSCRIPTS = r / "transcripts"; S.TRANSCRIPTS.mkdir()
    (r / "settings.json").write_text(json.dumps({"personality": False, "qaLinks": False}), encoding="utf-8")
    S._day_cache.clear(); S._sync_keys_cache.clear(); S.SYNC_RECENT.clear(); S.WRITER = None
    for d, recs in day_recs.items():
        (S.TRANSCRIPTS / f"{d}.jsonl").write_text("".join(json.dumps(x) + "\n" for x in recs), encoding="utf-8")
    return r
texts = lambda d: [r["text"] for r in S.load_day(d)]

fresh({day: [rec(1, T, "voice one"), {**rec(2, T + 2000, "misheard"), **CH2}, {"tomb": True, "t": T + 2000, "replaces": ["r00000002"]},
             {**rec(3, T + 2000, "heard right"), **CH2}, rec(4, T + 5000, "voice one ends")]})
S.delete_group("call", next(c for c in S.day_data(day)[1] if c["ch"] == CH["ch"])["id"])
check(texts(day) == ["heard right"], f"deleting a call doesn't bring back a line rewritten in another channel ({texts(day)})")

fresh({day: [rec(1, T, "fine")]})
with (S.TRANSCRIPTS / f"{day}.jsonl").open("ab") as f:
    f.write('{"id": "cut", "text": "Jos\u00e9'.encode()[:-1])                    # cut inside the \u00e9
S.append_jsonl(S.TRANSCRIPTS / f"{day}.jsonl", [rec(2, T + 1000, "next")])
try:
    got14 = texts(day)
except Exception as e:
    got14 = repr(e)
check(got14 == ["fine", "next"], f"a write cut off inside a character costs only that line ({got14})")

fresh({day: [{**rec(1, T, "odd name"), "speaker": "A\u2028l"}, rec(2, T + 1000, "plain")]})
(S.TRANSCRIPTS / f"{day}.jsonl").write_text("".join(json.dumps(x, ensure_ascii=False) + "\n" for x in [{**rec(1, T, "odd name"), "speaker": "A\u2028l"}, rec(2, T + 1000, "plain")]), encoding="utf-8")
S._day_cache.clear()
check(texts(day) == ["odd name", "plain"], f"a line separator inside a name doesn't split the record ({texts(day)})")

fresh({})
hub14 = types.SimpleNamespace(people={}, busy_t0=None, publish=lambda m: None, people_dirty=set(), username_of=lambda uid: None)
w14 = S.Writer(hub14); w14.q = queue.Queue()
real_paths = w14._paths
def refuse(when): raise PermissionError("locked by another program")
w14._paths = refuse
try:
    w14.write(T, 1.0, ME, "Alice", "said while the md is locked", CH)
except Exception as e:
    check(False, f"write raised {type(e).__name__}")
check(texts(day) == ["said while the md is locked"], "a locked .md never costs the line itself")
w14._paths = real_paths; w14.flush_md(force=True)
check("said while the md is locked" in (S.TRANSCRIPTS / f"{day}.md").read_text(encoding="utf-8"), "and it reaches the .md later")
real_append, n14 = S.append_jsonl, []
def full(path, recs): raise OSError("disk full")
S.append_jsonl = full
try:
    w14.write(T + 2000, 1.0, ME, "Alice", "said while the disk is full", CH)
finally:
    S.append_jsonl = real_append
w14.write(T + 4000, 1.0, ME, "Alice", "said after", CH); S._day_cache.clear()
check(texts(day) == ["said while the md is locked", "said while the disk is full", "said after"], f"a line the disk refused is saved with the next one ({texts(day)})")

fresh({day: [rec(1, T, "old"), rec(2, T + 10000, "old too"), rec(3, T + 60000, "said after the delete")]})
S.sync_import_records({"deleted": [{"id": "e14", "at": T + 20000, "kind": "call", "key": f"{day}@{T}", "ranges": [[T, T + 11000, CH["ch"]]], "keys": []}]}, "peer-test")
check(texts(day) == ["said after the delete"], f"a deletion doesn't reach what was said after it ({texts(day)})")

fresh({day: [rec(1, T, "kept")]})
try:
    S.sync_import_records({"deleted": [{"id": "h1", "kind": "call", "key": "k", "ranges": [], "keys": [{"a": 1}, "z"]}, {"id": 5}, "junk"]}, "peer-test")
    again = S.sync_import_records({"records": [["g", rec(9, T + 1000, "a later import")]]}, "peer-test")["added"]
except Exception as e:
    again = repr(e)
check(again == 1, f"a malformed deletion doesn't break later syncs ({again})")

fresh({day: [rec(1, T, "kept")]})
S.sync_import_records({"records": [["g", {**rec(9, T + 4000000, "odd server id"), "guild": 5}]]}, "peer-test")
try:
    [S.srv_key(c) for c in S.all_calls()]; listed = True
except Exception as e:
    listed = repr(e)
check(listed is True, f"a record with a number for its server can't break the call list ({listed})")

fresh({day: [rec(1, T, "one"), {**rec(2, T + 2000, "misheard"), **CH2}, {"tomb": True, "t": T + 2000, "replaces": ["r00000002"]},
             {**rec(3, T + 2000, "heard right"), **CH2}, rec(4, T + 5000, "one ends")]})
S.sync_import_records({"deleted": [{"id": "e15", "at": T + 99999, "kind": "call", "key": "k", "ranges": [[T, T + 6000, CH["ch"]]], "keys": ["r00000001", "r00000004"]}]}, "peer-test")
check(texts(day) == ["heard right"], f"nor does a deletion from the other computer bring a rewritten line back ({texts(day)})")

r14 = fresh({day: [rec(1, T, "x y")]})
S.archive_path().write_text('{"keys": ["chan', encoding="utf-8"); S.merges_path().write_text('{"gro', encoding="utf-8")
S.delete_group("call", S.day_data(day)[1][0]["id"])
check(S.archive_path().read_text(encoding="utf-8") == '{"keys": ["chan' and S.merges_path().read_text(encoding="utf-8") == '{"gro', "deleting a call leaves an unreadable archive and merge list as they are")
check(not {"archive", "merges"} & set(S.sync_parts(["archive", "merges"])), "and they aren't sent to the other computer as empty")

r14 = fresh({})
KEPT = ("people", "names", "personas", "study", "settings", "secrets")
for n in KEPT:
    (r14 / f"{n}.json").write_text('{"333333333333333333": {"reads": [', encoding="utf-8")      # cut off mid-write
real_loop, S.PersonaBook._loop = S.PersonaBook._loop, lambda self: None
h14 = S.Hub("m"); h14.learn_name(ME, "Al"); h14.learn_account(ME, {"u": "al"})
S.PersonaBook(h14, None)._save()
S.PersonaBook._loop = real_loop
S.save_test(ME, {k: "3" for k in "OCEAS"}); S.save_settings(boost="off"); S.save_secret("other", "x")
lost = [n for n in KEPT if not (r14 / f"{n}.json.damaged").exists() or "333333333333333333" not in (r14 / f"{n}.json.damaged").read_text(encoding="utf-8")]
check(not lost, f"damaged files are copied before a save replaces them (missing: {lost})")

if hasattr(time, "tzset"):
    tz = os.environ.get("TZ"); os.environ["TZ"] = "America/New_York"; time.tzset()
    d14 = "2026-11-01"; t0 = int(dt.datetime(2026, 11, 1, 1, 20).timestamp() * 1000); t1 = t0 + 3600000   # 1:20, twice
    recs14 = [rec(1, t0, "first hour"), rec(2, t1, "second hour")]
    fresh({d14: recs14}); (S.TRANSCRIPTS / f"{d14}.md").write_text("# t\n\n" + "".join(mdl(r) for r in recs14), encoding="utf-8")
    S.delete_group("call", S.day_data(d14)[1][0]["id"])
    md14 = (S.TRANSCRIPTS / f"{d14}.md").read_text(encoding="utf-8")
    check("first hour" not in md14 and "second hour" in md14, "the hour the clocks go back: only the deleted call's lines leave the .md")
    if tz is None: del os.environ["TZ"]
    else: os.environ["TZ"] = tz
    time.tzset()

# 15. speech waiting for a model can't fill the memory; stopping waits a moment for what was heard
was_max, S.QUEUE_MAX_S = S.QUEUE_MAX_S, 10
q15 = S.AudioQueue()
for i in range(8):
    q15.put((T + i, np.zeros(2 * S.SR, np.float32), None))
kept = [q15.get()[0] - T for _ in range(q15.qsize())]
check(kept == [3, 4, 5, 6, 7], f"past the limit the oldest speech goes first ({kept})")
S.QUEUE_MAX_S = was_max
h15 = types.SimpleNamespace(model_ready=False, busy_t0=None); q15.put((T, np.zeros(10, np.float32), None))
t = time.time(); done = S.drain(q15, h15, 3)
check(not done and time.time() - t < 0.5, "stopping without a model doesn't wait")
h15.model_ready = True; threading.Timer(0.2, q15.get).start()
check(S.drain(q15, h15, 3), "stopping waits until the queue is empty")

# 16. two accounts in one channel: the one that hears it transcribes it
def elect(deaf):
    h = types.SimpleNamespace(conns={a: {"role": role, "since": i, "capturing": True} for i, (a, role) in enumerate([("L", "listener"), ("M", "main")])},
        ext_reports={a: ({"channel": {"id": "c"}, "pcs": 1, "tracks": 1, "me": {"self": {"selfDeaf": a in deaf}}}, time.time()) for a in "LM"})
    S.Hub.elect(h); return [a for a in "LM" if h.conns[a]["capturing"]]
check(elect("") == ["L"], "the listener transcribes a shared channel")
check(elect("L") == ["M"], "not when it is deafened: then the other account does")
check(elect("LM") == ["L"], "both deafened: still exactly one")

# 17. more ways to lose, misplace or block lines
CHB = {"ch": "900000000000000002", "chName": "Voice 2", "guild": CH["guild"], "guildName": CH["guildName"]}
sent = queue.Queue(); seg = S.Segmenter(sent, 0.01, "Alice", ME, vad_threshold=None)
loud = lambda s: np.full(int(S.SR * s), 0.3, np.float32)
go = getattr(seg, "set_channel", lambda ch: setattr(seg, "channel", ch))
go({"id": "A"}); seg.push(1000, loud(1)); go({"id": "A"}); seg.push(2000, loud(1))
go({"id": "B"}); seg.push(3000, loud(1)); seg.flush()
moved = [sent.get() for _ in range(sent.qsize())]
check([(m[4]["id"], len(m[1]) // S.SR) for m in moved] == [("A", 2), ("B", 1)], f"moving to another channel mid-sentence: each part goes to its own ({[(m[4]['id'], len(m[1])) for m in moved]})")
seg = S.Segmenter(sent, 0.01, "Alice", ME, vad_threshold=None)
for i in range(100):
    seg.push(1e6 + (i * 500 if i < 10 else i * 500 - 3600000), loud(0.5))       # the clock is set back an hour while they talk
sizes = [len(sent.get()[1]) / S.SR for _ in range(sent.qsize())]
check(sizes and max(sizes) <= 26, f"a clock set back can't make an utterance grow without end ({sizes})")

fresh({day: [rec(1, T, "misheard")]}); w17 = S.Writer(hub14); w17.q = queue.Queue(); S._day_cache.clear()
n17 = []
def fills_up(path, recs):                                   # the disk fills up after the first write
    n17.append(1)
    if len(n17) > 1: raise OSError("disk full")
    real_append(path, recs)
S.append_jsonl = fills_up
try:
    w17.replace([rec(1, T, "misheard")], [(T, T + 500, "heard right"), (T + 86400000, T + 86401000, "next day")])
except OSError:
    pass
finally:
    S.append_jsonl = real_append
S._day_cache.clear()
check(len(texts(day)) > 0, f"a disk that fills up during a rewrite never costs the line ({texts(day)})")

fresh({}); w17 = S.Writer(hub14); w17.q = queue.Queue()
try:
    w17.write(T, 1.0, ME, "Ana \ud83d", "half an emoji", CH); w17.write(T + 2000, 1.0, ME, "Bo", "the next line", CH)
    w17.flush_md(force=True); S._day_cache.clear(); got17 = texts(day)
except Exception as e:
    got17 = repr(e)
check(got17 == ["half an emoji", "the next line"], f"half an emoji in a name doesn't stop lines being saved ({got17})")

r17 = fresh({day: [rec(1, T, "from alex"), {**rec(2, T + 1000, "from underscore alex"), "user": "111111111111111112"}]})
h17 = types.SimpleNamespace(people_dir={ME: {"username": "alex"}, "111111111111111112": {"username": "_alex"}}, username_of=lambda u: h17.people_dir[u]["username"])
UA = "111111111111111112"; both = dict(h17.people_dir); del h17.people_dir[ME]
S._people_cache = None; S.write_people_files(h17, [UA])          # _alex alone has alex.md; then alex comes along
first17 = {f.name for f in (r17 / "people").glob("*.md")}
h17.people_dir.update(both); S._people_cache = None; S.write_people_files(h17, [ME])
files17 = {f.name: f.read_text(encoding="utf-8") for f in (r17 / "people").glob("*.md")}
check(first17 == {"alex.md"} and set(files17) == {f"alex-{ME[-4:]}.md", f"alex-{UA[-4:]}.md"} and "from alex" in files17[f"alex-{ME[-4:]}.md"] and "underscore" in files17[f"alex-{UA[-4:]}.md"],
      f"two usernames that make the same file name get a file each ({sorted(first17)} then {sorted(files17)})")

UC = "111111111111111113"; h17.people_dir[UC] = {"username": f"alex-{ME[-4:]}"}
with (S.TRANSCRIPTS / f"{day}.jsonl").open("a") as f:
    f.write(json.dumps({**rec(3, T + 2000, "from the odd one"), "user": UC}) + "\n")
S._day_cache.clear(); S._people_cache = None; S.write_people_files(h17, list(h17.people_dir))
files17 = {f.name: f.read_text(encoding="utf-8") for f in (r17 / "people").glob("*.md")}
check("the odd one" in files17.get(f"alex-{ME[-4:]}.md", "") and "from alex" in files17.get(f"alex-{ME}.md", ""), f"nor does a person whose name looks like that ({sorted(files17)})")

# a rewrite that works: the new lines in their own days, the old one gone, the page told
fresh({day: [rec(1, T, "misheard"), rec(2, T + 5000, "stays")]}); told = []
w17 = S.Writer(types.SimpleNamespace(**{**hub14.__dict__, "publish": told.append})); w17.q = queue.Queue(); S._day_cache.clear()
w17.replace([rec(1, T, "misheard")], [(T, T + 500, "heard right"), (T + 86400000, T + 86401000, "next day")]); S._day_cache.clear()
raw17 = [json.loads(x) for x in (S.TRANSCRIPTS / f"{day}.jsonl").read_text(encoding="utf-8").splitlines()]
check(texts(day) == ["heard right", "stays"] and texts("2026-11-11") == ["next day"], f"a rewrite puts each line in its own day ({texts(day)}, {texts('2026-11-11')})")
check(raw17[-1].get("tomb") and raw17[-1].get("ch") == CH["ch"], "the note that hides the old line comes last, with its channel")
check([(m["type"], m["ids"]) for m in told] == [("replace", ["r00000001"])], f"the page hears of it ({told})")
size17 = (S.TRANSCRIPTS / f"{day}.jsonl").stat().st_size
w17.replace([rec(2, T + 5000, "stays"), rec(1, T, "misheard")], [(T, T + 500, "again")])
check((S.TRANSCRIPTS / f"{day}.jsonl").stat().st_size == size17, "lines that are partly gone aren't rewritten back")

fresh({day: [rec(1, T, "one"), {**rec(2, T + 2000, "two"), **CHB}, {**rec(3, T + 4000, "me, over there"), **CHB}, rec(4, T + 8000, "one ends")]})
S._people_cache = None
c17 = {l["text"]: l["call"] for l in S.person_lines(ME)}
check(c17["two"] == c17["me, over there"] and c17["two"] != c17["one"], f"a person's line links to the call in its own channel ({c17})")

# 18. a delete that is stopped anywhere never comes back by halves, and the other computer hears of it
def both_files(recs):
    r = fresh({day: recs}); (S.TRANSCRIPTS / f"{day}.md").write_text("# t\n\n" + "".join(mdl(x) for x in recs), encoding="utf-8"); S._day_cache.clear(); return r
def stopped_at(name, run):
    """The program is stopped (or a file is locked) when it is about to put this file in place."""
    real = S.swap_in
    def swap(tmp, path):
        if path.name == name:
            raise PermissionError("locked by another program")
        real(tmp, path)
    S.swap_in = swap
    try:
        run()
    except PermissionError:
        pass
    finally:
        S.swap_in = real
    S._day_cache.clear()
for name in (f"{day}.md", f"{day}.jsonl"):
    both_files([rec(1, T, "first"), rec(2, T + 5000, "second")])
    cid = S.day_data(day)[1][0]["id"]
    stopped_at(name, lambda: S.delete_group("call", cid))
    left = [(r["text"], r["user"]) for r in S.load_day(day)]
    check(left == [("first", ME), ("second", ME)], f"stopped at the {name[-3:]}: the call is still whole, not half there without its people ({left})")
    check({k for e in S.sync_deletions() for k in e["keys"]} == {"r00000001", "r00000002"}, "and the deletion is known to sync already")
    S.delete_group("call", cid); S._day_cache.clear()
    check(not S.load_day(day) and "first" not in (S.TRANSCRIPTS / f"{day}.md").read_text(encoding="utf-8"), "deleting it again finishes the job")
    both_files([rec(1, T, "first"), rec(2, T + 5000, "second")])
    gone18 = {"deleted": [{"id": "e18", "at": T + 99999, "kind": "call", "key": "k", "ranges": [[T, T + 6000, CH["ch"]]], "keys": []}]}
    stopped_at(name, lambda: S.sync_import_records(gone18, "peer-test"))
    check([r["user"] for r in S.load_day(day)] == [ME, ME], f"the same for a deletion from the other computer ({name[-3:]})")
    S.sync_import_records(gone18, "peer-test"); S._day_cache.clear()
    check(not S.load_day(day), "which the next sync finishes")

# 19. a deletion logged after a line cut off by a crash is not lost with it
fresh({day: [rec(1, T, "to go")]})
(S.sync_dir() / "deleted.jsonl").write_text('{"id": "cut", "keys": ["r0', encoding="utf-8")
S.delete_group("call", S.day_data(day)[1][0]["id"])
check([e["keys"] for e in S.sync_deletions()] == [["r00000001"]], "a deletion after a cut-off one is kept")
(S.sync_dir() / "deleted.jsonl").open("a").write('{"id": "cut", "keys": ["r0')
S.sync_import_records({"deleted": [{"id": "e19", "at": T, "kind": "call", "key": "k", "ranges": [], "keys": ["z9"]}]}, "peer-test")
check(any(e["id"] == "e19" for e in S.sync_deletions()), "one from the other computer too")

# 20. other files in the transcripts folder are not days
fresh({day: [rec(1, T, "a line")]})
for n in ("2026-11-10 2.md", "notes.md", "2026-13-45.jsonl", ".2026-11-10.md"):
    (S.TRANSCRIPTS / n).write_text("**[20:00:00] X:** not a day\n", encoding="utf-8")
try:
    check(S.all_days() == [day] and len(S.all_calls()) == 1 and S.search_all("a line")["total"] == 1, f"copies and notes there are left alone ({S.all_days()})")
except Exception as e:
    check(False, f"a stray file broke the list of calls: {type(e).__name__} {e}")

# 21. a person's own file follows deletes and rewrites
fresh({day: [rec(1, T, "misheard"), rec(2, T + 3000000, "to go")]})
hub21 = types.SimpleNamespace(people={}, busy_t0=None, publish=lambda m: None, people_dirty=set(), username_of=lambda uid: None)
w21 = S.Writer(hub21); w21.q = queue.Queue(); S.HUB, old_hub = hub21, S.HUB
w21.replace([rec(1, T, "misheard")], [(T, T + 500, "heard right")])
check(hub21.people_dirty == {ME}, "a rewritten line: the speaker's file is written again"); hub21.people_dirty = set()
S.delete_group("call", S.day_data(day)[1][-1]["id"])
check(hub21.people_dirty == {ME}, "a deleted one too"); S.HUB = old_hub

# 22. merged calls
C22 = lambda i, at: rec(i, T + at * 60000, f"call {i}")
r22 = fresh({day: [C22(1, 0), C22(2, 20), C22(3, 40), C22(4, 60)]})
ids22 = [c["id"] for c in S.day_data(day)[1]]
S.save_merge_groups([ids22[:2], ids22[2:]])
S.append_jsonl(S.TRANSCRIPTS / f"{day}.jsonl", [C22(5, 30)])                    # a line between the 2nd and 3rd: now one call
S._day_cache.clear()
check(sum(c["lines"] for c in S.all_calls()) == 5, f"two merged calls that grow together show all their lines ({[c['lines'] for c in S.all_calls()]})")
elsewhere = ["2026-11-20@1795200000000", "2026-11-20@1795300000000"]              # calls this computer files under another day
fresh({day: [C22(1, 0), C22(2, 20), C22(3, 40), C22(4, 60)]})
S.save_merge_groups([ids22[:3], elsewhere])
S.delete_group("call", "nothing")
check(elsewhere in S.merge_groups(), "a delete doesn't break up merged calls it can't find here")
S.sync_import_records({"deleted": [{"id": "e22", "at": T + 1e9, "kind": "forget", "keys": ["r00000001"], "ranges": []}]}, "peer-test")
before22 = S.merged_before(); S._apply_deletion({"id": "e23", "keys": ["r00000002"], "ranges": [], "kind": None}, "t"); S.prune_merges(before22)
check(elsewhere in S.merge_groups() and not any(ids22[1] in g for g in S.merge_groups()), f"while the calls it did take leave their group ({S.merge_groups()})")
S.merge_calls([ids22[2], ids22[3]]); S.unmerge_call(ids22[2])
check(elsewhere in S.merge_groups(), "nor does merging or splitting others")

# 23. one odd kind of data from the other computer doesn't stop the rest
r23 = fresh({day: [rec(1, T, "x")]})
class H23:
    people_dir, people_dirty, names, presence = {}, set(), {}, None
    def save_names(self): pass
    def _save_people(self): pass
S.HUB, old_hub = H23(), S.HUB
try:
    odd = {"people": {"100000000000000011": {"usernames": 5}}, "study": {"tests": {"1": {"at": "soon"}, "2": {"at": None}}, "cleared": 5}, "merges": [[1, 2], [[3], 4]], "names": {"100000000000000012": "Bo"}, "archive": ["call:a@1"]}
    out23 = {**S.sync_import_people(odd), **S.sync_import_parts(odd, "peer-test", "pull")}
    S.sync_import_records({"deleted": 5}, "peer-test"); S.sync_import_records({"deleted": [{"id": ["a"]}]}, "peer-test")
    check(out23.get("names") == 1 and "archive" in out23, f"the good parts are taken in ({out23})")
except Exception as e:
    check(False, f"an odd part broke the import: {type(e).__name__} {e}")
finally:
    S.HUB = old_hub

# 24. rewriting falls behind: what is too old to rewrite is let go, not kept
class Busy:
    """A queue that always has more."""
    def __init__(self, n): self.n = n
    def empty(self): return False
    def get(self, timeout=None):
        if self.n <= 0:
            time.sleep(0.02); raise queue.Empty
        self.n -= 1
        return (time.time() * 1000, audio, "Alice", ME, None, [(0, time.time() * 1000)])
def hub_for(**k):
    return types.SimpleNamespace(**{**dict(want=("granite-470m", "onnx", "small"), want_refine=None, refine_q=deque(), latency=deque(maxlen=50), model_ready=False, loading=None, model_error=None,
                                          refine_id=None, refine_loading=None, refined=0, busy_t0=None, audio_s=0.0, proc_s=0.0, model_id=None, engine=None, model=None), **k})
class Lines:
    def __init__(self): self.lines = []
    def write(self, *a, **k): self.lines.append(a); return {"id": str(len(self.lines)), "text": a[4], "t": a[0], "end": a[0]}
    def flush_md(self, force=False): pass
    def replace(self, *a): pass
def until(f, s=8):
    end = time.time() + s
    while time.time() < end and not f(): time.sleep(0.02)
    return f()
hub24 = hub_for(want_refine=("granite-2b", "onnx", "big")); q24 = Busy(0); w24 = Lines()
threading.Thread(target=S.transcriber, args=(q24, w24, hub24, "en"), daemon=True).start()
until(lambda: hub24.refine_id)
hub24.refine_q.extend({"queued": time.time() - 61 - i, "audio": audio} for i in range(50))
q24.n = 3; until(lambda: len(w24.lines) == 3); time.sleep(0.1)
check(len(w24.lines) == 3 and len(hub24.refine_q) == 3, f"only speech from the last minute waits for the rewrite ({len(hub24.refine_q)})")

# 25. a model that stops working (a graphics card lost after sleep) is loaded again, and what it missed is transcribed
loads, dead = [], {"on": False}
def flaky_load(engine, repo, language):
    loads.append(repo); mine = len(loads)
    def run(a):
        if dead["on"] and mine == 1 and len(a) == S.SR + 1:
            raise RuntimeError("device lost")
        return {"text": "Hello there.", "pieces": [("Hello there.", 0.0, 0.6)]}
    return run
S.load_engine = flaky_load; dead["on"] = True
hub25, q25, w25 = hub_for(), queue.Queue(), Lines()
threading.Thread(target=S.transcriber, args=(q25, w25, hub25, "en"), daemon=True).start()
for i in range(5):
    q25.put((1000.0 * i, np.zeros(S.SR + 1, np.float32), "Alice", ME, None, [(0, 1000.0 * i)]))
until(lambda: len(w25.lines) >= 5)
check(len(loads) == 2 and sorted(l[0] for l in w25.lines) == [1000.0 * i for i in range(5)], f"nothing said meanwhile is lost ({len(loads)} loads, {len(w25.lines)} lines)")
class LocalEntryNotFoundError(OSError): pass
said = S.load_problem("granite-470m", LocalEntryNotFoundError("Cannot find an appropriate cached snapshot folder; set 'HF_HUB_OFFLINE=0'"), again=True)
check("internet" in said and "keeps trying" in said and "HF_HUB" not in said and "snapshot" not in said, f"a model that can't be downloaded: said in words ({said})")
refused = type("HfHubHTTPError", (Exception,), {})("Unauthorized"); refused.response = types.SimpleNamespace(status_code=401)
check("401" in S.load_problem("granite-2b", refused) and "internet" not in S.load_problem("granite-2b", refused), "a refused download doesn't blame the connection")
check(S.load_problem("LFM3 1.7B", LocalEntryNotFoundError("x"), what="model that writes the reads") == "LFM3 1.7B: couldn't download the model that writes the reads. Check your internet connection." and "Granite Speech" in S.load_problem("granite-2b", LocalEntryNotFoundError("x")), "models are called by their names")
check(S.load_problem("x", MemoryError()) == "x: MemoryError", "an error with no words still has a name")
check("out of memory" in S.load_problem("granite-2b", RuntimeError("out of memory")), "any other reason is passed on")
check(hub25.model_ready and hub25.model_error is None, "and the error goes away once it works")
loads.clear(); bad = [0]
def one_bad(engine, repo, language):
    loads.append(repo)
    def run(a):
        if len(a) == S.SR + 2: bad[0] += 1; raise RuntimeError("odd sound")
        return {"text": "Hello there.", "pieces": [("Hello there.", 0.0, 0.6)]}
    return run
S.load_engine = one_bad
hub26, q26, w26 = hub_for(), queue.Queue(), Lines()
threading.Thread(target=S.transcriber, args=(q26, w26, hub26, "en"), daemon=True).start()
for n in (2, 1, 2, 1, 2, 1):
    q26.put((1.0, np.zeros(S.SR + n, np.float32), "Alice", ME, None, [(0, 1.0)]))
until(lambda: len(w26.lines) == 3 and bad[0] == 3)
check(len(loads) == 1 and len(w26.lines) == 3, f"single sounds it can't take are skipped, without loading it again ({len(loads)})")

def broken_2b(engine, repo, language):
    loads.append(repo)
    def run(a):
        if repo == "big" and len(a) == S.SR + 3: raise RuntimeError("device lost")
        if repo == "small" and len(a) == S.SR + 3: return {"text": "", "pieces": [], "foreign": "Hola a todos."}      # (as load_engine says it)
        return {"text": "Hello there.", "pieces": [("Hello there.", 0.0, 0.6)]}
    return run
S.load_engine = broken_2b; loads.clear()
hub27, q27, w27 = hub_for(want_refine=("granite-2b", "onnx", "big")), queue.Queue(), Lines()
threading.Thread(target=S.transcriber, args=(q27, w27, hub27, "en"), daemon=True).start()
def say27(n, extra): [q27.put((1.0, np.zeros(S.SR + extra, np.float32), "Alice", ME, None, [(0, 1.0)])) for _ in range(n)]
until(lambda: hub27.refine_id); say27(3, 3); until(lambda: loads.count("big") == 2 and hub27.refine_id)
say27(3, 3); until(lambda: hub27.want_refine is None); say27(6, 0); until(lambda: len(w27.lines) >= 6)
check(loads.count("small") == 1 and loads.count("big") == 2 and len(w27.lines) == 6, f"a broken rewrite model never stops the live one: loaded again once, then left off ({loads}, {len(w27.lines)} lines)")
check("rewrit" in (hub27.model_error or ""), f"and it says so ({hub27.model_error})")
big_ok = lambda engine, repo, language: (loads.append(repo), lambda a: {"text": "", "pieces": [], "foreign": "Hola."} if repo == "small" and len(a) == S.SR + 3 else {"text": "Hello there.", "pieces": [("Hello there.", 0.0, 0.6)]})[1]
S.load_engine = big_ok; hub27.want_refine = ("granite-2b", "onnx", "big"); until(lambda: hub27.refine_id); say27(1, 3); until(lambda: len(w27.lines) >= 7)
check(len(w27.lines) == 7 and not hub27.model_error, f"turned on again and working: the message goes ({len(w27.lines)} lines, {hub27.model_error})")
# 2B breaks for a while: the speech only it can take is written once it is loaded again
def sick_2b(engine, repo, language):
    loads.append(repo); mine = repo == "big" and loads.count("big") == 1
    def run(a):
        if mine and len(a) == S.SR + 3: raise RuntimeError("device lost")
        if repo == "small" and len(a) == S.SR + 3: return {"text": "", "pieces": [], "foreign": "Hola."}
        return {"text": "Hello there.", "pieces": [("Hello there.", 0.0, 0.6)]}
    return run
S.load_engine = sick_2b; loads.clear()
hub29, q29, w29 = hub_for(want_refine=("granite-2b", "onnx", "big")), queue.Queue(), Lines()
threading.Thread(target=S.transcriber, args=(q29, w29, hub29, "en"), daemon=True).start()
until(lambda: hub29.refine_id)
for i in range(4): q29.put((1.0, np.zeros(S.SR + 3, np.float32), "Alice", ME, None, [(0, 1.0)]))
until(lambda: loads.count("big") == 2 and hub29.refine_id and len(w29.lines) >= 4); time.sleep(0.3)
check(loads.count("small") == 1 and len(w29.lines) == 4 and hub29.want_refine and not hub29.model_error, f"speech for a rewrite model that broke is written when it is back ({len(w29.lines)} lines, {loads})")
# turned off while it was loading again: what waited for it is dropped, not written days later
gate = threading.Event()
def slow_2b(engine, repo, language):
    loads.append(repo)
    if loads.count("big") == 2 and repo == "big": gate.wait(20)
    return sick_2b_run(repo, loads.count("big") == 1)
def sick_2b_run(repo, bad):
    def run(a):
        if len(a) == S.SR + 3:
            if repo == "small": return {"text": "", "pieces": [], "foreign": "Hola."}
            if bad: raise RuntimeError("device lost")
        return {"text": "Hello there.", "pieces": [("Hello there.", 0.0, 0.6)]}
    return run
S.load_engine = slow_2b; loads.clear()
hub30, q30, w30 = hub_for(want_refine=("granite-2b", "onnx", "big")), queue.Queue(), Lines()
threading.Thread(target=S.transcriber, args=(q30, w30, hub30, "en"), daemon=True).start()
until(lambda: hub30.refine_id)
for i in range(3): q30.put((1.0, np.zeros(S.SR + 3, np.float32), "Alice", ME, None, [(0, 1.0)]))
until(lambda: loads.count("big") == 2); hub30.want_refine = None; time.sleep(1.2); gate.set(); time.sleep(0.3)
hub30.want_refine = ("granite-2b", "onnx", "big"); until(lambda: hub30.refine_id); time.sleep(0.8)
check(bool(hub30.refine_id) and not w30.lines, f"turned off meanwhile: old speech doesn't come back later ({len(w30.lines)} lines)")
# one failure at the end of a call; the next time the rewrite model is used is much later
once = [True]
def one_miss(engine, repo, language):
    def run(a):
        if repo == "small" and len(a) >= S.SR + 3: return {"text": "", "pieces": [], "foreign": "Hola."}
        if repo == "big" and len(a) == S.SR + 3 and once: once.clear(); raise RuntimeError("one bad moment")
        return {"text": "Hello there.", "pieces": [("Hello there.", 0.0, 0.6)]}
    return run
S.load_engine = one_miss
def late(minutes):
    once[:] = [True]; h, q, w = hub_for(want_refine=("granite-2b", "onnx", "big")), queue.Queue(), Lines(); real = S.time
    threading.Thread(target=S.transcriber, args=(q, w, h, "en"), daemon=True).start(); until(lambda: h.refine_id)
    q.put((1.0, np.zeros(S.SR + 3, np.float32), "Alice", ME, None, [(0, 1.0)])); until(lambda: not once); time.sleep(0.7)
    S.time = types.SimpleNamespace(**{**vars(real), "time": lambda: real.time() + minutes * 60})
    try: q.put((2.0, np.zeros(S.SR + 4, np.float32), "Alice", ME, None, [(0, 2.0)])); until(lambda: w.lines); time.sleep(0.7)
    finally: S.time = real
    return len(w.lines)
n31 = (late(0), late(60)); check(n31 == (2, 1), f"speech it missed is written soon after, never an hour later {n31}")
def dead_small(engine, repo, language):
    loads.append(repo)
    def run(a):
        if repo == "small" and len(a) == S.SR + 1: raise RuntimeError("device lost")
        return {"text": "Hello there.", "pieces": [("Hello there.", 0.0, 0.6)]}
    return run
S.load_engine = dead_small; loads.clear()
hub28, q28, w28 = hub_for(), queue.Queue(), Lines()
threading.Thread(target=S.transcriber, args=(q28, w28, hub28, "en"), daemon=True).start()
for i in range(3): q28.put((1.0, np.zeros(S.SR + 1, np.float32), "Alice", ME, None, [(0, 1.0)]))
until(lambda: loads.count("small") == 2 and not hub28.model_ready); time.sleep(0.3)      # now it waits before the next try
hub28.want = ("granite-2b", "onnx", "other"); t28 = time.time()
until(lambda: hub28.model_id == "granite-2b")
check(hub28.model_id == "granite-2b" and time.time() - t28 < 3, "choosing another model works at once, not after the wait")

# a delete the disk can't keep a copy of: nothing is cut, and the other computer isn't told
fresh({day: [rec(1, T, "stays")]}); (S.TRANSCRIPTS / ".trash").write_text("in the way", encoding="utf-8")
try: S.delete_group("call", S.day_data(day)[1][0]["id"])
except OSError: pass
S._day_cache.clear()
check(texts(day) == ["stays"] and not S.sync_deletions(), "a delete that can't keep a copy changes nothing anywhere")
# deleting a merged call leaves the calls that ran beside it in another channel apart
fresh({day: [rec(1, T, "x1"), {**rec(2, T - 1000, "y1"), **CH2}, {**rec(3, T + 5000, "y1"), **CH2}, rec(4, T + 3000000, "x2"), {**rec(5, T + 2999000, "y2"), **CH2}, {**rec(6, T + 3005000, "y2"), **CH2}]})
x28 = sorted(c["id"] for c in S.day_data(day)[1] if c["ch"] == CH["ch"])
S.merge_calls(x28); S.delete_group("call", x28[0])
check(not S.merge_groups(), f"calls beside a deleted merged call are not merged ({S.merge_groups()})")
# merging into a group whose first call is only on the other computer answers with a call that is here
fresh({day: [C22(1, 0), C22(2, 20), C22(3, 40)]})
S.save_merge_groups([["2026-11-01@1793500000000", ids22[0], ids22[1]]]); r28 = S.merge_calls([ids22[0], ids22[2]])
check(r28.get("id") == ids22[0] and r28.get("parts") == 3, f"merging answers with a call this computer has ({r28})")

# 26. the clock set back: sound from before is not put in front of the next words
seg = S.Segmenter(queue.Queue(), 0.01, "A", vad_threshold=None)
quiet, loud = np.zeros(1600, np.float32), np.full(1600, 0.3, np.float32)
for i in range(3): seg.push(100000 + i * 100, quiet)
seg.push(95000, quiet); seg.push(95100, loud)
check(seg.cur and seg.cur[0][0] == 95000, f"the line starts when it was said ({seg.cur and seg.cur[0][0]})")

# 27. waiting questions: which ones have enough after them, and a long day doesn't take a scan per question
import random
rnd = random.Random(7); T27 = int(time.time() * 1000) - 5000       # just now: only the lines after a question count, not the wait
r27 = sorted((rec(2700 + i, T27 + rnd.randrange(300) * 10, rnd.choice(["is it on?", "yes it is"]), bg=rnd.random() < .1, ch=rnd.choice(["c1", "c2", None])) for i in range(300)), key=lambda r: r["t"])
S.day_data, real_day = (lambda d: (r27, [])), S.day_data
real_worker, S.QAJudge._worker = S.QAJudge._worker, lambda self: None       # nothing is judged here
ask = S.QAJudge(types.SimpleNamespace(engine_here=lambda: ("x", None))); ask.available = lambda: True
sp = [("2026-11-01", 0, T27 * 2, "")]; got = ask.request([], 0, 0, "", sp)
want = {("2026-11-01", r["id"]) for r in r27 if r["text"].endswith("?") and not r["bg"]
        and sum(1 for x in r27 if x["t"] > r["t"] and not x["bg"] and (not r["ch"] or not x["ch"] or x["ch"] == r["ch"])) >= S.QA_AFTER}
check(set(ask.todo) == want and 50 < len(want) < got["waiting"] <= 400, f"the questions with {S.QA_AFTER} lines after them are queued ({len(ask.todo)} of {got['waiting']})")
class Seen(dict):
    looked = 0
    def __getitem__(self, k): Seen.looked += k == "t"; return dict.__getitem__(self, k)
r27 = [Seen(rec(i, T27 + i, "is it on?")) for i in range(3000)]; ask.todo.clear(); ask.pending.clear()
got = ask.request([], 0, 0, "", sp); first = Seen.looked; ask.request([], 0, 0, "", sp)
check(got["waiting"] == 3000 and len(ask.todo) == 400 and Seen.looked < 60000, f"3000 waiting questions: {Seen.looked} looks at a line, not millions")
S.day_data, S.QAJudge._worker = real_day, real_worker

# ---- another program holds a file for a moment: it must not read as empty, and nothing is saved over it
import builtins
r28 = fresh({}); held = set(); real_open = Path.read_text
def held_open(self, *a, **k):
    if self in held: raise PermissionError(13, "held", str(self))
    return real_open(self, *a, **k)
Path.read_text = held_open; naps, S.time = [], type("T", (), {**{k: staticmethod(getattr(time, k)) for k in ("time", "monotonic", "time_ns", "perf_counter", "localtime", "strftime")}, "sleep": staticmethod(lambda s: naps.append(s))})
O1, O2 = "333333333333333333", "444444444444444444"; five = {k: "3" for k in "OCEAS"}
disk = {"study": {"tests": {O1: {"O": 1}}}, "settings": {"boost": "high", "nameStyle": "username"}, "secrets": {"anthropicKey": "k"}, "names": {O1: "Old", O2: "Two"},
        "people": {O1: {"username": "old", "usernames": ["old"], "names": [], "nicks": [], "first": 1}}, "personas": {O1: {"reads": [{"at": 5, "lines": 50}]}}, "merges": {"groups": [["a", "b"]]}, "archive": {"keys": ["call:a"]}}
for n, d in disk.items(): (r28 / f"{n}.json").write_text(json.dumps(d), encoding="utf-8"); held.add(r28 / f"{n}.json")
def refused(f):
    try: f(); return False
    except OSError: return True
loop28, S.PersonaBook._loop = S.PersonaBook._loop, lambda self: None
h28 = S.Hub("m"); b28 = S.PersonaBook(h28, None)
check(0 < len(naps) <= 30, f"waited a moment for each ({len(naps)})")
bad = [n for n, f in {"study": lambda: S.save_test(O2, dict(five)), "settings": lambda: S.save_settings(boost="off"), "secrets": lambda: S.save_secret("x", "y"),
                      "merges": lambda: S.save_merge_groups([["c", "d"]]), "archive": lambda: S.save_archived({"call:c"})}.items() if not refused(f)]
check(not bad, f"a save is refused instead of wiping the file ({bad})")
check(refused(S._study_sync), "sync doesn't tell the other computer every score is gone")
h28.learn_name(ME, "New"); h28.learn_account(ME, {"u": "new"}); b28.data[ME] = {"reads": [{"at": 9, "lines": 60}]}; refused(b28._save)
# the file comes free halfway through a change: what it held is still not lost
for n, f, slow in (("archive", lambda: S.set_archived("call:c", True), "_call_lookup"), ("merges", lambda: S.unmerge_call("zz"), "kept_groups"), ("settings", lambda: S.save_settings(boost="off"), None)):
    if slow:
        real_slow = getattr(S, slow)
        def then_free(*a, **k):
            try: return real_slow(*a, **k)
            finally: held.discard(r28 / f"{n}.json")
        setattr(S, slow, then_free)
    refused(f); held.add(r28 / f"{n}.json")
    if slow: setattr(S, slow, real_slow)
names = lambda n: json.loads(real_open(r28 / f"{n}.json", encoding="utf-8"))
check(all(names(n) == d for n, d in disk.items()), f"every file is as it was ({[n for n, d in disk.items() if names(n) != d]})")
check(not list(r28.glob("*.tmp")), f"no half-saved file left ({list(r28.glob('*.tmp'))})")
held.clear(); [S.settle(f, save=True) for f in list(S.WAITING)]
check(set(names("names")) == {O1, O2, ME} and set(names("people")) == {O1, ME} and set(names("personas")) == {O1, ME}, "free again: what was there and what came since are both kept")
S.save_test(O2, dict(five)); S.save_settings(boost="off")
check(set(names("study")["tests"]) == {O1, O2} and names("settings") == {"boost": "off", "nameStyle": "username"}, "and scores and settings save again")
held.add(r28 / "settings.json"); naps.clear(); check(S.load_settings().get("nameStyle") == "username" and not naps, "held while in use: the last known settings stay, without a wait")
check(refused(lambda: S.save_settings(nameStyle="nick")), "but nothing is saved from them"); held.clear()
S.save_settings(nameStyle="nick"); check(names("settings") == {"boost": "off", "nameStyle": "nick"}, "and a change keeps the rest once it is free")
# held since the start, and meanwhile: a deletion, an odd entry, a read that raced the join
(r28 / "people.json").write_text(json.dumps({O1: {"username": "old", "usernames": 5}, O2: {"username": "two", "usernames": ["two"]}}), encoding="utf-8")
held.update({r28 / "personas.json", r28 / "people.json"}); real_del, S.sync_deletions = S.sync_deletions, lambda: [{"id": "d", "forgets": [[O1, 0, 100]]}]
h31 = S.Hub("m"); b31 = S.PersonaBook(h31, None); b31.data[ME] = {"reads": [{"at": 11, "lines": 70}]}; h31.learn_account(ME, {"u": "newer"}); held.clear()
[S.settle(f, save=True) for f in list(S.WAITING)]; S.sync_deletions = real_del
check(not names("personas").get(O1, {}).get("reads") and {r["at"] for r in names("personas")[ME]["reads"]} == {9, 11}, f"a read whose lines were deleted meanwhile stays gone; the others are put together ({names('personas')})")
check(set(names("people")) == {O2, ME} or set(names("people")) == {O1, O2, ME}, f"an odd entry doesn't cost the others ({set(names('people'))})")
# one look, without a wait, on the thread that answers everyone; a save the disk refuses is made later; one at a time with a read
for f in ("names", "personas"): held.add(r28 / f"{f}.json")
h32 = S.Hub("m"); b32 = S.PersonaBook(h32, None); naps.clear(); h32.learn_name("555555555555555555", "Five")
check(not naps, f"a file that is still held is not waited for on every change ({len(naps)})")
held.clear(); real_put = S.os.replace
def full(*a): raise OSError(28, "No space left")
S.os.replace = full; h32.save_names(); S.os.replace = real_put
check("555555555555555555" not in names("names") and r28 / "names.json" not in S.WAITING, "read again, but the disk is full")
S.settle(r28 / "names.json", save=True); check({"555555555555555555", O1} <= set(names("names")) and r28 / "names.json" not in S.JOINED, "saved once there is room")
b32.lock.acquire(); t32 = S.threading.Thread(target=lambda: S.settle(r28 / "personas.json", save=True), daemon=True); t32.start(); t32.join(.3)
check(t32.is_alive() and r28 / "personas.json" in S.WAITING, "the reads are put together only when nothing else changes them"); b32.lock.release(); t32.join(5)
check(not t32.is_alive() and not S.WAITING, "and then they are")
# deleting a call while the archive list is held: the merges are still tidied
real_un, S.unmerge_call = S.unmerge_call, lambda k: tidied.append(k); real_pr, S.prune_merges = S.prune_merges, lambda b: tidied.append("pruned"); tidied = []
d28 = "2026-11-03"; (S.TRANSCRIPTS / f"{d28}.jsonl").write_text(json.dumps(rec(9001, int(S.dt.datetime(2026, 11, 3, 20).timestamp() * 1000), "bye")) + "\n", encoding="utf-8"); S._day_cache.clear()
k28 = S.day_data(d28)[1][0]["id"]; (r28 / "archive.json").write_text(json.dumps({"keys": [f"call:{k28}"]}), encoding="utf-8"); held.add(r28 / "archive.json")
gone28 = S.delete_group("call", k28); S.unmerge_call, S.prune_merges = real_un, real_pr
check(gone28["lines"] == 1 and tidied == ["pruned", k28], f"deleting a call while the archive list is held still tidies the merges ({tidied})")
held.clear(); S.PersonaBook._loop = loop28; Path.read_text, S.time = real_open, time

# ---- one person, two of your accounts; the clock is set back
h29 = S.Hub("m"); w1, w2 = object(), object(); h29.conns = {w1: {"capturing": True}, w2: {"capturing": True}}
clock = {"time": 5000.0, "monotonic": 100.0}; S.time = type("T", (), {k: staticmethod(lambda k=k: clock[k]) for k in clock})
one = h29.takes(ME, w1), h29.takes(ME, w2); clock.update(time=4000.0, monotonic=103.0); two = h29.takes(ME, w2); S.time = time
check(one == (True, False) and two, f"heard through one account at a time, and through the other 3 s later whatever the clock says ({one}, {two})")

# ---- the dashboard only asks whether reads can be made here: the library isn't loaded for that
import importlib.util
R33 = S.PersonalityReader; keep33 = R33._engine_ok, R33._engine_bad, R33.__dict__["_find_engine"], importlib.util.find_spec, sys.platform
R33._engine_ok = R33._engine_bad = None; loads = []
R33._find_engine = staticmethod(lambda: loads.append(1) or (None, "broken")); sys.platform = "darwin"; machine33, S_plat = __import__("platform").machine, __import__("platform"); S_plat.machine = lambda: "arm64"
importlib.util.find_spec = lambda n: object()
check(R33.engine_installed()[0] == "mlx" and not loads, "asking doesn't load it")
check(R33.engine_here() == (None, "broken") and R33.engine_installed() == (None, "broken") and len(loads) == 1, "one that turned out not to load is said to be missing")
R33._engine_bad_at -= 61; R33._find_engine = staticmethod(lambda: loads.append(1) or ("mlx", ""))
check(R33.engine_installed()[0] == "mlx" and len(loads) == 2, "and a minute later it looks again (installed again since)")
R33._engine_ok = R33._engine_bad = None; R33._find_engine = staticmethod(lambda: (None, "missing")); importlib.util.find_spec = lambda n: None
check(R33.engine_installed()[0] is None, "not installed: the same answer as before")
R33._engine_ok, R33._engine_bad, R33._find_engine, importlib.util.find_spec, sys.platform = keep33; S_plat.machine = machine33

# ---- the Windows installer fetches the model the app then starts with
ps1 = (Path(__file__).resolve().parent.parent / "install.ps1").read_text(encoding="utf-8")
load34 = "".join(re.findall(r'"([^"]*)"', ps1[ps1.index("$load = "):ps1.index("& $Py -c $load")]))
keep34 = S.engines_here, S.load_engine, S.load_settings, os.environ.get("CT_SERVER_DIR"); got34 = []; S.load_engine = lambda engine, repo, lang: got34.append((engine, repo))
os.environ["CT_SERVER_DIR"] = str(Path(__file__).resolve().parent.parent / "server")
for here, chosen in ((["onnx"], {}), (["torch", "onnx"], {}), (["torch", "onnx"], {"models": ["granite-2b"]})):
    S.engines_here, S.load_settings = lambda: here, lambda: chosen
    exec(load34, {}); plan34 = S.model_plan()["live"]; check(got34.pop() == (plan34["engine"], plan34["repo"]), f"the installer fetches what the app starts with: {plan34['repo']}")
S.engines_here, S.load_engine, S.load_settings = keep34[:3]
if keep34[3] is None: os.environ.pop("CT_SERVER_DIR", None)
else: os.environ["CT_SERVER_DIR"] = keep34[3]

# ---- people/<name>.md: one pass over the days for everyone, and a file that is right isn't written again
r30 = fresh({f"2026-10-{d:02d}": [{**rec(d * 100 + i, int(S.dt.datetime(2026, 10, d, 20, 0, i).timestamp() * 1000), f"line {i}"), "user": str(500000000000000000 + i % 40)} for i in range(40)] for d in range(1, 6)})
h30 = S.Hub("m"); ids = [str(500000000000000000 + i) for i in range(40)]
for i, u in enumerate(ids): h30.people_dir[u] = {"username": f"u{i}", "usernames": [], "names": [], "nicks": []}
walks, real_day30 = [0], S.day_data
class Walked(list):
    def __iter__(self): walks[0] += 1; return list.__iter__(self)
S.day_data = lambda d: (lambda recs, calls: (Walked(recs), calls))(*real_day30(d))
S.write_people_files(h30, ids); n30 = walks[0]; f30 = r30 / "people" / "u7.md"; body = f30.read_text(encoding="utf-8")
check(n30 <= 20, f"40 people over 5 days: the days are gone through once, not once each ({n30})")
check(body.count("line 7") == 5 and "Lines: 5" in body and body == S.person_markdown(h30, ids[7]), "the file has all their lines")
S.os.utime(f30, (1, 1)); S.write_people_files(h30, ids); check(f30.stat().st_mtime == 1, "one that hasn't changed isn't written again"); S.day_data = real_day30

# ---- QAJudge: yes/no prefix is stripped, and a locked .qa.json isn't wiped to {}
r35 = fresh({day: [
    {**rec(1, T, "is that real?"), "user": ME, "speaker": "Alice"},
    {**rec(2, T + 3000, "yeah totally"), "user": "222222222222222222", "speaker": "Bob"},
]})
class FakeReader:
    def __init__(self, replies): self.replies = list(replies)
    def think_then_answer(self, msgs, prefix): return prefix + self.replies.pop(0)
qa35 = S.QAJudge.__new__(S.QAJudge)
qa35.res, qa35.save_lock = {}, S.threading.Lock()
qa35.reader = FakeReader([" no"])
check(qa35.judge(day, "r00000001") == {"real": False, "answer": None}, "QA_REAL saying no isn't masked by the prompt prefix")
qa35.reader = FakeReader([" yes", " 1}", " no"])
check(qa35.judge(day, "r00000001") == {"real": True, "answer": None}, "QA_VERIFY saying no drops the candidate answer")
qa35.reader = FakeReader([" yes", " 1}", " yes"])
check(qa35.judge(day, "r00000001") == {"real": True, "answer": "r00000002"}, "QA_VERIFY saying yes keeps the answer")
qap = qa35._path(day); qap.write_text(json.dumps({"old": {"real": True, "answer": None}}), encoding="utf-8")
real_rt35, real_sl35 = Path.read_text, S.time.sleep
S.time.sleep = lambda *_: None
def lock_qa(self, *a, **k):
    if self == qap: raise PermissionError("locked")
    return real_rt35(self, *a, **k)
Path.read_text = lock_qa
try:
    qa35.res.clear()
    try:
        with S.changing():
            qa35.day_results(day)
        locked_ok = False
    except OSError:
        locked_ok = True
finally:
    Path.read_text, S.time.sleep = real_rt35, real_sl35; S.HELD.discard(qap)
check(locked_ok and json.loads(qap.read_text(encoding="utf-8")) == {"old": {"real": True, "answer": None}}, "a locked .qa.json raises inside changing() and stays intact")

# ---- sync_import_parts: when pushes proves a pending push never landed, peer's independent archive survives
r36 = fresh({day: [rec(1, T, "hello")]})
k36 = "channel:g:1|900000000000000001"
S.save_archived(set())
S._write_json(S._base_file("peer36"), {"archive": []})
S._write_json(S._base_file("peer36", pending=True), {"archive": [k36], "theirs": {"archive": []}, "pushes": {"archive": 5}})
S.sync_import_parts({"archive": [k36], "pushes": {"archive": 5}}, "peer36", "pull")
check(k36 in S.archived_keys(), "an unlanded pending push does not undo the peer's independent archive")
# keep_damaged leaves base-*.pending.json alone
pend36 = S._base_file("peer36", pending=True)
S._write_json(pend36, {"theirs": {"archive": []}, "round": 1, "pushes": {"archive": 5}})
S.archive_path().write_text("{broken", encoding="utf-8")
S.keep_damaged(S.archive_path(), "keys")
check("reset" not in (S._read_json(pend36, {}) or {}), "keep_damaged does not write reset into base-*.pending.json")

# ---- server hardening: _log_odds domain guard, Windows reserved filenames, deleted old username cleanup, partial GPU install fallback
check(S._log_odds({"nice": 30}, {"nice": 0}, {"nice": 30}) == [], "_log_odds handles single dominant word without math domain error")
check(all(not S.safe_file_name(n).split(".", 1)[0].lower() in {"con", "aux", "nul", "prn", "com1", "lpt1"} for n in ("con", "AUX.1", "nul", "COM1")), "safe_file_name avoids Windows reserved device names")
r37 = fresh({day: [{**rec(1, T, "hi there"), "user": ME, "speaker": "Alice"}]})
h37 = S.Hub("m"); h37.people_dir[ME] = {"username": "oldname", "usernames": ["oldname"], "names": ["Alice"], "nicks": []}
S.write_people_files(h37, [ME]); check((r37 / "people" / "oldname.md").exists(), "old username file written")
h37.people_dir[ME]["username"] = "newname"; h37.people_dir[ME]["usernames"].append("newname")
S.write_people_files(h37, [ME])
check((r37 / "people" / "newname.md").exists() and not (r37 / "people" / "oldname.md").exists(), "old username file removed on rename")
# voice_only cleanup when all lines are deleted
h37.people_dir[ME]["seen"] = "voice"; (S.TRANSCRIPTS / f"{day}.jsonl").unlink(); S._day_cache.clear(); S._people_cache = None
S.write_people_files(h37, [ME])
check(not (r37 / "people" / "newname.md").exists(), "stale people file removed when voice-only user has no lines left")
# partial GPU install: torch.cuda available but transformers missing -> omits torch
fake_torch = type("T", (), {"cuda": type("C", (), {"is_available": staticmethod(lambda: True)})()})()
keep_t37 = sys.modules.get("torch"), importlib.util.find_spec
sys.modules["torch"] = fake_torch
importlib.util.find_spec = lambda n, _r=keep_t37[1]: None if n == "transformers" else _r(n)
try:
    check("torch" not in S.engines_here(), "engines_here omits torch when transformers is not installed")
finally:
    if keep_t37[0] is None: sys.modules.pop("torch", None)
    else: sys.modules["torch"] = keep_t37[0]
    importlib.util.find_spec = keep_t37[1]

# ---- plugin manifest validation & nonexistent-day cache bounds
r38 = fresh({day: [rec(1, T, "hi")]})
pdir38 = r38 / "plugins"
(pdir38 / "good").mkdir(parents=True)
(pdir38 / "good" / "manifest.json").write_text('{"name":"Good","main":"main.js","style":["bad"]}', encoding="utf-8")
(pdir38 / "good" / "main.js").write_text("export default () => {};", encoding="utf-8")
(pdir38 / "bad-list").mkdir(parents=True)
(pdir38 / "bad-list" / "manifest.json").write_text("[]", encoding="utf-8")
(pdir38 / "bad-escape").mkdir(parents=True)
(pdir38 / "bad-escape" / "manifest.json").write_text('{"name":"Esc","main":"../good/main.js"}', encoding="utf-8")
real_pdir38 = S.PLUGINS_DIR
S.PLUGINS_DIR = pdir38
try:
    got38 = S.list_plugins()
    check(len(got38) == 1 and got38[0]["id"] == "good" and got38[0]["style"] is None, f"list_plugins skips non-dict/escaping manifests and bad style ({got38})")
    check(S.plugin_file("good/main.js") is None, "plugin_file refuses disabled plugin")
    S.save_settings(plugins=["good"])
    check(S.plugin_file("good/main.js") is not None, "plugin_file serves enabled plugin")
finally:
    S.PLUGINS_DIR = real_pdir38
S._day_cache.clear()
check(S.day_data("1999-01-01") == ([], []) and "1999-01-01" not in S._day_cache, "day_data does not cache nonexistent days")
qa38 = S.QAJudge.__new__(S.QAJudge); qa38.res = {}
check(qa38.day_results("1999-01-01") == {} and "1999-01-01" not in qa38.res, "QAJudge.day_results does not cache nonexistent days")

# ---- person_excerpt 60-speaker anonymization, study_data on damaged study.json, PersonaBook zero-line read, search_all hide_bg
recs39 = []
for i in range(55):
    recs39.append({**rec(i * 2 + 1, T + i * 2000, f"hello from speaker {i}"), "user": str(200000000000000000 + i), "speaker": f"Spk{i}"})
    recs39.append({**rec(i * 2 + 2, T + i * 2000 + 1000, f"reply to speaker {i}"), "user": ME, "speaker": "Alice"})
recs39 += [
    {**rec(200, T + 200000, "background needle word"), "user": ME, "speaker": "Alice", "bg": True},
    {**rec(201, T + 201000, "real needle word"), "user": ME, "speaker": "Alice"},
]
r39 = fresh({day: recs39})
exc39, used39, _ = S.person_excerpt(ME, 20000, context=True, anonymous=True)
other_lbls = set(S.re.findall(r"(?m)^\s*·\s*([A-Z]\d*):", exc39))
check(len(other_lbls) == 55 and "P" not in other_lbls and "P2" not in other_lbls, f"person_excerpt assigns 55 unique labels with no P or duplicate P2 ({len(other_lbls)})")
# search_all respects hide_bg
sh_all = S.search_all("needle", hide_bg=False)
sh_nobg = S.search_all("needle", hide_bg=True)
check(sh_all["total"] == 2 and sh_nobg["total"] == 1 and all(not h["bg"] for h in sh_nobg["hits"]), f"search_all hide_bg filters bg lines ({sh_all['total']} vs {sh_nobg['total']})")
# study_data returns cleanly with testsError when study.json is locked (PermissionError)
h39 = S.Hub("m")
sp39 = S.study_path(); sp39.write_text('{"tests":{}}', encoding="utf-8")
real_rt39, real_sl39 = Path.read_text, S.time.sleep
S.time.sleep = lambda *_: None
def lock_study(self, *a, **k):
    if self == sp39: raise PermissionError("locked")
    return real_rt39(self, *a, **k)
Path.read_text = lock_study
try:
    sd39 = S.study_data(h39, None)
finally:
    Path.read_text, S.time.sleep = real_rt39, real_sl39; S.HELD.discard(sp39)
check(isinstance(sd39, dict) and sd39.get("tests") == {} and "testsError" in sd39, f"study_data handles locked study.json ({sd39.keys()})")
# PersonaBook._read_now raises PersonaError when excerpt has 0 lines
pb39 = S.PersonaBook.__new__(S.PersonaBook)
pb39.hub, pb39.lock, pb39.status, pb39.data, pb39.errors, pb39.queue = h39, S.threading.Lock(), {}, {}, {}, []
pb39._person = lambda u: {"id": u, "name": "Ghost", "lines": 50}
real_ex39 = S.person_excerpt
S.person_excerpt = lambda *a, **k: ("", 0, 0)
try:
    try:
        pb39._read_now(ME); zero_err = False
    except S.PersonaError:
        zero_err = True
finally:
    S.person_excerpt = real_ex39
check(zero_err, "PersonaBook._read_now refuses zero-line excerpt instead of burning an API call")
# _hub_sync_snap does not acquire _LISTS_LOCK (never blocks event loop), while sync_serve_parts does (@lists_turn)
snap_done, serve_done = [], []
S._LISTS_LOCK.acquire()
try:
    t_snap = S.threading.Thread(target=lambda: snap_done.append(S._hub_sync_snap()), daemon=True)
    t_snap.start(); t_snap.join(1.0)
    t_serve = S.threading.Thread(target=lambda: serve_done.append(S.sync_serve_parts(["merges"], "peer-lock-test", snap=({}, {}, []))), daemon=True)
    t_serve.start(); t_serve.join(0.15)
    serve_blocked = t_serve.is_alive()
finally:
    S._LISTS_LOCK.release()
t_serve.join(2.0)
check(len(snap_done) == 1 and serve_blocked and not t_serve.is_alive() and len(serve_done) == 1 and isinstance(serve_done[0], dict), f"_hub_sync_snap runs without _LISTS_LOCK and sync_serve_parts waits for _LISTS_LOCK ({len(snap_done)}, {serve_blocked}, {len(serve_done)})")

# ---- 40. v1.13.22: Segmenter loudness fallback & vp_slice, voiceprint NaN guard, midnight 2B tombs & dedup, shifted call IDs, watermark, _plugin_inside
sys.modules.pop("voiceprint", None)
import numpy as _np, voiceprint as _vp
q40 = S.queue.Queue()
seg40 = S.Segmenter(q40, threshold=0.008, label="Quiet", uid="700000000000000001", vad_threshold=None)
# 200 ms preroll quiet + 200 ms quiet-to-normal voice (rms=0.015, between 1x and 3x threshold) + 800 ms silence
ch_len = int(S.SR * 0.2)
seg40.push(1000.0, _np.full(ch_len, 0.001, dtype=_np.float32))
seg40.push(1200.0, _np.full(ch_len, 0.015, dtype=_np.float32))
for k in range(5):
    seg40.push(1400.0 + k * 200.0, _np.zeros(ch_len, dtype=_np.float32))
got40 = q40.get_nowait() if not q40.empty() else None
t0_40, aud40, *_, marks40 = got40
vp40 = getattr(marks40, "vp_slice", None)
vp_ms40 = ((vp40[1] - vp40[0]) / S.SR * 1000) if vp40 else 0
check(len(got40) == 6 and isinstance(marks40, list) and len(marks40) > 0 and isinstance(marks40[0], tuple)
      and 150 <= vp_ms40 <= 250 and len(aud40) / S.SR >= 1.0,
      f"loudness fallback triggers at 0.015 RMS, preserves 6-tuple marks, and vp_slice excludes preroll + trailing silence ({len(got40)}, {vp_ms40} ms)")

# voiceprint NaN/Inf guard
emb40 = _vp.Embedder(); emb40.sess = type("F", (), {"run": lambda self, *a: [_np.array([[float("nan")] * 192])]})()
check(emb40(_np.array([float("nan")] * S.SR, dtype=_np.float32)) is None and emb40(_np.ones(S.SR, dtype=_np.float32)) is None, "Embedder rejects NaN audio and NaN model output")
per40 = _vp.Person()
per40.judge(_np.full(8, float("nan")), 5.0)
u40 = _np.array([1.0] + [0.0] * 7)
for _ in range(10):
    per40.judge(u40, 5.0)
check(len(per40.voices) == 1 and per40.print is not None, f"NaN embedding never poisons Person.voices ({len(per40.voices)})")

# midnight-crossing Writer.replace writes per-day tombstones
r40 = root / "r40"; r40.mkdir()
S.ROOT, S.TRANSCRIPTS = r40, r40 / "transcripts"; S.TRANSCRIPTS.mkdir(); S._day_cache.clear()
t_d1 = int(S.dt.datetime(2026, 11, 20, 23, 59, 59, 500000).timestamp() * 1000)
t_d2 = int(S.dt.datetime(2026, 11, 21, 0, 0, 0, 400000).timestamp() * 1000)
h40 = S.Hub("m"); w40 = S.Writer(h40)
l1_40 = w40.write(t_d1, 0.8, ME, "Alice", "hello before midnight", {"id": "c40", "name": "G"})
l2_40 = w40.write(t_d2, 0.8, ME, "Alice", "hello after midnight", {"id": "c40", "name": "G"})
w40.replace([l1_40, l2_40], [(t_d1, t_d2 + 800, "hello across midnight")])
d1_tombs = [r for r in S._raw_day("2026-11-20") if r.get("tomb")]
d2_tombs = [r for r in S._raw_day("2026-11-21") if r.get("tomb")]
check(len(d1_tombs) == 1 and d1_tombs[0]["replaces"] == [l1_40["id"]] and S.dt.datetime.fromtimestamp(d1_tombs[0]["t"] / 1000).strftime("%Y-%m-%d") == "2026-11-20"
      and len(d2_tombs) == 1 and d2_tombs[0]["replaces"] == [l2_40["id"]] and S.dt.datetime.fromtimestamp(d2_tombs[0]["t"] / 1000).strftime("%Y-%m-%d") == "2026-11-21",
      f"midnight-crossing Writer.replace emits per-day tombstones ({d1_tombs}, {d2_tombs})")

# midnight-crossing sync_import_records dedup
res40 = S.sync_import_records({"records": [["2026-11-21", {"id": "p40000001", "t": t_d2, "end": t_d2 + 800, "user": ME, "speaker": "Alice", "text": "hello across midnight", "ch": "c40"}]]}, "peer40")
check(res40["dupes"] == 1 and res40["added"] == 0, f"sync_import_records deduplicates across midnight boundary ({res40})")

# shifted live-call start ID still resolves in merge, unmerge, and delete
t_c2 = int(S.dt.datetime(2026, 11, 21, 14, 0, 0).timestamp() * 1000)
w40.write(t_c2, 1.0, ME, "Alice", "earlier opening line", {"id": "c40b", "name": "G2"})
w40.write(t_c2 + 5000, 1.0, ME, "Alice", "second line that finished first", {"id": "c40b", "name": "G2"})
S._day_cache.clear()
real_c1 = S.day_data("2026-11-20")[1][0]["id"]
real_c2 = S.day_data("2026-11-21")[1][0]["id"]
shifted_c2 = f"2026-11-21@{t_c2 + 5000}"
m40 = S.merge_calls([real_c1, shifted_c2])
u40_res = S.unmerge_call(shifted_c2)
d40_res = S.delete_group("call", shifted_c2)
check(m40.get("ok") and u40_res.get("ok") and d40_res.get("calls") == 1, f"shifted call ID resolves in merge/unmerge/delete ({m40}, {u40_res}, {d40_res})")

# _plugin_inside rejects "."
check(S._plugin_inside(r40, ".") is None and S._plugin_inside(r40, "main.js") == "main.js", "_plugin_inside rejects '.' and accepts normal file")

# ---- 41. v1.13.23: deleted QA pruned; normal 0-line speaker people file removed; imported dead-range tomb skipped; cross-tz call lookup; locked presence startup preserves history; cycled username convergence
r41 = root / "r41"; r41.mkdir()
S.ROOT, S.TRANSCRIPTS = r41, r41 / "transcripts"; S.TRANSCRIPTS.mkdir(); S._day_cache.clear(); S._people_cache = None
t41 = int(S.dt.datetime(2026, 11, 22, 18, 0, 0).timestamp() * 1000)
h41 = S.Hub("m"); w41 = S.Writer(h41)
l41 = w41.write(t41, 1.0, ME, "Alice", "prune qa and people file", {"id": "c41", "name": "G"})
(S.TRANSCRIPTS / "2026-11-22.qa.json").write_text(json.dumps({l41["id"]: {"real": True}}), encoding="utf-8")
S._day_cache.clear()
cid41 = S.day_data("2026-11-22")[1][0]["id"]
# Successful delete prunes <day>.qa.json and removes 0-line normal speaker's people/<name>.md
h41.people_dir[ME] = {"username": "alice41", "usernames": ["alice41"], "names": ["Alice"], "nicks": []}
S.write_people_files(h41, [ME])
had_pf41 = (r41 / "people" / "alice41.md").exists()
S.delete_group("call", cid41); S._day_cache.clear()
qa_after41 = json.loads((S.TRANSCRIPTS / "2026-11-22.qa.json").read_text(encoding="utf-8"))
S.write_people_files(h41, [ME])
check(had_pf41 and not (r41 / "people" / "alice41.md").exists() and l41["id"] not in qa_after41,
      f"successful delete prunes qa.json and removes 0-line speaker people file ({had_pf41}, {(r41 / 'people' / 'alice41.md').exists()}, {qa_after41})")
# Imported tombstone in deleted range without live local target is skipped
res_tomb41 = S.sync_import_records({"records": [["2026-11-22", {"tomb": True, "t": t41, "replaces": ["other99999"], "ch": "c41"}]]}, "peer41")
check(res_tomb41["added"] == 0, f"imported tombstone in deleted range with no live local target is skipped ({res_tomb41})")
# Cross-timezone call lookup resolves adjacent-day label for the same epoch
w41.write(t41 + 3600000, 1.0, ME, "Alice", "tz call", {"id": "c41b", "name": "G"})
S._day_cache.clear()
tz_real = S.day_data("2026-11-22")[1][0]["id"]
tz_other_day = f"2026-11-21@{t41 + 3600000}"
check(S._call_lookup()(tz_other_day)["id"] == tz_real and S._call_resolver()(tz_other_day) == tz_real, "cross-timezone call lookup/resolver matches adjacent day by epoch")
# Locked presence.jsonl at startup never wipes history on prune() and omits presence from sync_parts until loaded
pf41 = r41 / "presence.jsonl"
old_stint = {"id": "st41", "u": ME, "c": "c41", "g": "g41", "s": t41 - 10000, "e": t41 - 5000, "cut": False}
pf41.write_text(json.dumps(old_stint) + "\n", encoding="utf-8")
real_rl41, real_sl41 = S.read_lines, S.time.sleep
S.time.sleep = lambda *_: None
def lock_pf41(p):
    if p == pf41: raise PermissionError("locked")
    return real_rl41(p)
S.read_lines = lock_pf41
try:
    pr41 = S.Presence()
    pr41.prune(force=True)
    h41.presence = pr41
    S.HUB, prev_hub41 = h41, S.HUB
    sp_locked = S.sync_parts(["presence"])
finally:
    S.read_lines, S.time.sleep = real_rl41, real_sl41
sp_unlocked = S.sync_parts(["presence"])
S.HUB = prev_hub41
check("presence" not in sp_locked and len(sp_unlocked.get("presence") or []) == 1 and sp_unlocked["presence"][0]["id"] == "st41",
      f"locked presence.jsonl skips prune/sync until readable and preserves disk history ({sp_locked}, {sp_unlocked})")
import sync as _sy
# a username that changes and changes back: each change has its time, and the time alone doesn't make two computers differ
U41 = "111111111111111149"; t41 = []
for name41 in ("alpha", "zed", "zed", "alpha"):
    h41._learn(U41, {"u": name41}); t41.append(h41.people_dir[U41]["username_at"])
other41 = {U41: {**h41.people_dir[U41], "username": "zed", "username_at": t41[1]}}
check(t41[0] < t41[1] == t41[2] < t41[3] and _sy.merge_people(h41.people_dir, other41)[0][U41]["username"] == "alpha" and _sy.merge_people(other41, h41.people_dir)[0][U41]["username"] == "alpha", f"back to an earlier username: it stays, on both computers ({t41})")
check(S._part_hashes({"people": {U41: {"username": "a", "username_at": 1}}})["people"] == S._part_hashes({"people": {U41: {"username": "a"}}})["people"], "when a username was first seen isn't a difference to sync")
# merge_people converges on cycled username; merge_tests ignores non-numeric at
pa_41 = {ME: {"username": "alice", "usernames": ["bob", "alice"], "names": [], "nicks": [], "first": 1}}
pb_41 = {ME: {"username": "bob", "usernames": ["alice", "bob"], "names": [], "nicks": [], "first": 1}}
ma_41, _ = _sy.merge_people(pa_41, pb_41)
mb_41, _ = _sy.merge_people(pb_41, pa_41)
mt_41, _ = _sy.merge_tests({}, {"tests": {ME: {"at": 10}}, "cleared": {}}, {"tests": {ME: {"at": None}}, "cleared": {ME: True}})
check(ma_41[ME]["username"] == mb_41[ME]["username"] and mt_41[ME]["at"] == 10, f"merge_people converges on cycle and merge_tests ignores bad at ({ma_41[ME]['username']}, {mb_41[ME]['username']}, {mt_41})")

print("\nFAILED: " + "; ".join(fails) if fails else "\nPASS")
sys.exit(1 if fails else 0)
