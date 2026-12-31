"""Archived and merged calls on two computers: the real server functions of both, with the
steps of a sync round as app/desktop/sync.js runs them, and things done in between.
Whatever happens in which order, both must end with the same lists, and keep them.

  server/.venv/bin/python test/two_computers_test.py       (PEER=<folder of another version> for the second computer)
"""
import atexit, importlib.util, json, os, random, shutil, sys, tempfile, time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PEER = Path(os.environ.get("PEER") or ROOT).resolve()
OLD = PEER != ROOT
tmp = Path(tempfile.mkdtemp()); atexit.register(shutil.rmtree, tmp, True)
fails = []
def check(ok, what):
    print(("  ok   " if ok else "  FAIL ") + what)
    if not ok: fails.append(what)

def load(root, name):
    sys.path.insert(0, str(root / "server")); sys.modules.pop("sync", None)
    spec = importlib.util.spec_from_file_location(name, root / "server" / "server.py")
    m = importlib.util.module_from_spec(spec); sys.modules[name] = m; spec.loader.exec_module(m)
    sys.path.pop(0); return m
A, B = load(ROOT, "first"), load(PEER, "second")
NAME = {id(A): "aaaa", id(B): "bbbb"}
DAY = "2026-11-10"
T = int(time.mktime(time.strptime(DAY + " 12:00:00", "%Y-%m-%d %H:%M:%S")) * 1000); H = 3600000

def rec(i, t, ch="1"):
    return {"id": i, "t": t, "end": t + 1000, "user": "111111111111111111", "speaker": "Al", "text": "words number " + i,
            "ch": "90000000000000000" + ch, "chName": "V" + ch, "guild": "800000000000000001", "guildName": "G"}
cid = lambda n: f"{DAY}@{int(T + n * H)}"
FIVE = [rec(f"c{n}", T + n * H) for n in range(1, 6)]
n_dirs = 0
def fresh(a=FIVE, b=FIVE):
    global n_dirs
    for m, rs in ((A, a), (B, b)):
        n_dirs += 1
        r = tmp / str(n_dirs); m.TRANSCRIPTS = r / "transcripts"; m.TRANSCRIPTS.mkdir(parents=True)
        (m.TRANSCRIPTS / f"{DAY}.jsonl").write_text("".join(json.dumps(x) + "\n" for x in rs), encoding="utf-8")
        m._day_cache.clear(); m._sync_keys_cache.clear(); m._DELETIONS_CACHE = (None, [])
        if hasattr(m, "_SERVED"): m._SERVED.clear()

class Drop(Exception): pass
def drop(): raise Drop
def take(m, bundle, peer, mode):
    new = hasattr(m, "merged_before"); before = m.merged_before() if new and bundle["deleted"] else {}
    res = m.sync_import_records(bundle, peer)
    if res["deleted"]: m.prune_merges(before) if new else m.prune_merges()
    if hasattr(m, "sync_import_people"): m.sync_import_people(bundle["parts"])
    m.sync_import_parts(bundle["parts"], peer, mode)
def manifest(m, asker=None):
    return m.sync_manifest(m.sync_snapshot())
copy = lambda o: json.loads(json.dumps(o))

def sync_round(x, y, during={}):
    """x starts. `during`: step -> what happens at that moment."""
    at = lambda s: during.get(s, lambda: None)()
    px, py = NAME[id(x)], NAME[id(y)]
    try:
        mx, my = manifest(x), manifest(y, px); pull, push = [], []
        for d in set(mx["days"]) | set(my["days"]):
            l, r = x.sync_day_keys(d), y.sync_day_keys(d)
            pull += [q for q in y.sync_records(d) if q[0] in r - l]; push += [q for q in x.sync_records(d) if q[0] in l - r]
        names = [k for k in ("merges", "archive", "deleted") if mx["parts"][k] != my["parts"][k]]
        theirs = copy((y.sync_serve_parts(names, px) if hasattr(y, "sync_serve_parts") else y.sync_parts(names)) if names else {})
        at("served")
        gone = theirs.pop("deleted", [])
        if pull or gone or theirs: take(x, {"deleted": gone, "records": pull, "parts": theirs}, py, "pull")
        at("pulled")
        if gone:
            have = set().union(*[x.sync_day_keys(d) for d in x.jsonl_days()]); push = [q for q in push if q[0] in have]
        ours = copy(x.sync_parts(names)) if names else {}
        at("read")
        gone = ours.pop("deleted", [])
        if push or gone or ours: take(y, {"deleted": gone, "records": push, "parts": ours}, px, "push")
        at("pushed"); x.sync_commit(py, names) if hasattr(x, "sync_serve_parts") else x.sync_commit(py); at("committed")
        mx, my = manifest(x), manifest(y, px)
        same = [k for k in ("merges", "archive") if mx["parts"][k] == my["parts"][k]]; hashes = {k: mx["parts"][k] for k in same}
        at("compared")
        if same:
            for m, p in ((x, py), (y, px)):
                m.sync_settle(p, same, hashes) if hasattr(m, "sync_serve_parts") else m.sync_settle(p, same)
    except Drop:
        pass
    except OSError:
        pass                                             # (the app ends the round here, and says why)

def label(i):
    return f"{(int(i.split('@')[1]) - T) / H:g}" if "@" in i else i
def state(m):
    keys = m.archived_keys()
    return (sorted(label(k[5:]) if k.startswith("call:") else k for k in keys), sorted(sorted(label(i) for i in g) for g in m.merge_groups()))
def settle(first=None, rounds=5):
    """Rounds from both sides until nothing moves: (state of A, state of B, how many rounds it moved)."""
    seen = []
    for i in range(rounds):
        sync_round(*((A, B) if (i % 2 == 0) == (first is not B) else (B, A))); seen.append((state(A), state(B)))
    return seen
arch = lambda m, n, on=True: m.set_archived("call:" + cid(n), on)
merge = lambda m, *n: m.merge_calls([cid(i) for i in n])
split = lambda m, n: m.unmerge_call(cid(n))

def ends(what, want, first=None, old_too=True):
    seen = settle(first); a, b = seen[-1]
    ok = a == b and seen[-2] == seen[-1] and seen[-3] == seen[-1] and (a == want or (OLD and not old_too))
    check(ok, what + ("" if ok else f": {seen} wanted {want}"))

# ---- the plain cases, started from either side
for first, who in ((A, "this one starts"), (B, "the other starts")):
    fresh(); arch(A, 1); arch(B, 2); ends(f"archived on both, {who}", (["1", "2"], []), first)
    arch(A, 1, False); arch(B, 3); ends(f"taken back here, another there, {who}", (["2", "3"], []), first)
    fresh(); merge(A, 1, 2); merge(B, 4, 5); ends(f"merged on both, {who}", ([], [["1", "2"], ["4", "5"]]), first)
    split(A, 1); ends(f"split again, {who}", ([], [["4", "5"]]), first)
    fresh(); merge(A, 1, 2); merge(B, 2, 3); ends(f"merged with a call in common, {who}", ([], [["1", "2", "3"]]), first)
    fresh(); merge(A, 1, 2); settle(); split(A, 1); merge(B, 1, 3); ends(f"split here, added to there: the larger one stays, {who}", ([], [["1", "2", "3"]]), first)
    fresh(); merge(A, 1, 2, 3); settle(); merge(A, 1, 4); merge(B, 1, 5); ends(f"added to on both, {who}", ([], [["1", "2", "3", "4", "5"]]), first)
    fresh(); merge(A, 1, 2, 3); settle(); split(A, 1); merge(A, 1, 2); split(B, 1); merge(B, 2, 3)
    ends(f"split two ways: one of them stands, {who}", ([], [["1", "2"]]), first, old_too=False)

# ---- something done in the middle of a round, or a round that breaks off
STEPS = ["served", "pulled", "read", "pushed", "committed", "compared"]
for step in STEPS:
    for m, who in ((A, "here"), (B, "there")):
        for first in (A, B):
            role = "starting" if first is m else "answering"
            if OLD and (m is B or first is B): continue       # (its own edits in those moments: an old version's own bug)
            fresh(); arch(A, 1); settle(); sync_round(first, B if first is A else A, {step: lambda: (arch(m, 1, False), arch(m, 2))})
            ends(f"archive changed {who} at '{step}', {role}", (["2"], []), first)
            fresh(); merge(A, 1, 2); settle(); sync_round(first, B if first is A else A, {step: lambda: (split(m, 1), merge(m, 3, 4))})
            ends(f"merges changed {who} at '{step}', {role}", ([], [["3", "4"]]), first)
    for first in (A, B):
        if OLD and first is B: continue
        other = B if first is A else A
        for m, who in ((first, "the one that started"), (other, "the other one")):
            fresh(); arch(other, 1); arch(first, 2); sync_round(first, other, {step: drop})
            both = step in ("pushed", "committed", "compared")
            if m is first and step == "served": continue      # (it hasn't seen the other's yet)
            arch(m, 1, False); want = ["2"]
            if OLD and m is B: continue
            ends(f"broke off at '{step}', then {who} takes one back", (want, []), first, old_too=both)

# what a broken-off round left behind counts only until both are known to hold the same
fresh(); arch(A, 1); sync_round(A, B, {"pulled": drop}); arch(A, 1, False); arch(A, 2); arch(B, 2); sync_round(B, A); arch(A, 2, False)
ends("broke off, then both came to the same by themselves: a later change here stands", ([], []), A, old_too=False)
fresh(); arch(A, 1); sync_round(A, B, {"pulled": drop}); arch(B, 2); sync_round(B, A, {"pushed": drop}); arch(A, 2, False)
ends("broke off twice, once from each side: the same", (["1"], []), A, old_too=False)

if not OLD:
    for first in (A, B):                                      # the computer that answered the broken round starts the next one
        other = B if first is A else A
        fresh(); arch(other, 1); sync_round(first, other, {"pulled": drop}); arch(first, 1, False); ends("broke off, taken back, and the other computer starts the next round", ([], []), other)
        fresh(); merge(other, 1, 2); sync_round(first, other, {"pulled": drop}); split(first, 1); ends("the same for merged calls", ([], []), other)
    # a large push comes in pieces: the lists come with the last one
    fresh(); arch(B, 1)
    names = ["archive"]; take(A, {"deleted": [], "records": [], "parts": copy(B.sync_serve_parts(names, "aaaa"))}, "bbbb", "pull"); ours = copy(A.sync_parts(names)); arch(B, 1, False)
    take(B, {"deleted": [], "records": [], "parts": {}}, "aaaa", "push"); take(B, {"deleted": [], "records": [], "parts": ours}, "aaaa", "push")
    check(state(B)[0] == [], f"taken back between two pieces of a push: it stands ({state(B)[0]})")
    # a second broken round, which only moved other things
    fresh(); arch(A, 1); sync_round(A, B, {"pushed": drop}); take(A, {"deleted": [], "records": [], "parts": {}}, "bbbb", "pull"); arch(A, 1, False); ends("broke off twice: what the first one left still counts", ([], []), A)
    fresh(); arch(A, 1); sync_round(B, A, {"served": lambda: None, "pulled": drop}); manifest(A, "bbbb"); arch(A, 1, False); ends("a round that broke off right at its start changes nothing", ([], []), B)

    def new_line(m): m.append_jsonl(m.TRANSCRIPTS / f"{DAY}.jsonl", [rec("later", T + 9 * H)]); m._day_cache.clear(); m._sync_keys_cache.clear()
    for step in ("pushed", "committed", "compared"):
        fresh(); arch(A, 1); sync_round(A, B, {"pulled": drop}); arch(A, 1, False); new_line(B); sync_round(A, B, {step: drop}); arch(A, 1)
        ends(f"broke off, taken back, broke off at '{step}' with only new lines, then archived again: it stands", (["1"], []), A)
    fresh(); arch(A, 1); sync_round(A, B, {"pulled": drop}); arch(A, 1, False); sync_round(A, B, {"served": lambda: arch(A, 1)}); ends("archived again in the middle of a round that moves nothing", (["1"], []), A)
    for step in ("pulled", "read", "pushed"):
        for first in (A, B):
            fresh(); merge(first, 1, 2); sync_round(first, B if first is A else A, {"pushed": drop}); arch(first, 3); sync_round(first, B if first is A else A, {step: drop}); split(first, 1)
            ends(f"merged, broke off; archived another, broke off at '{step}'; then split: it stays split", (["3"], []), first)

# ---- one computer's change arrived but its round broke off; the other takes it back
if not OLD:
    for what, do, undo in (("merge", lambda m: merge(m, 1, 2), lambda m: split(m, 1)), ("archive", lambda m: arch(m, 1), lambda m: arch(m, 1, False))):
        back = []
        for first, other in ((A, B), (B, A)):
            for again in [None] + [(w, s) for w in (first, other) for s in STEPS]:
                fresh(); do(first); sync_round(first, other, {"pushed": drop})
                if again: sync_round(again[0], other if again[0] is first else first, {again[1]: drop})
                undo(other); end = settle(first)[-1]
                if any(x[0] or x[1] for x in end): back.append((NAME[id(first)], again and (NAME[id(again[0])], again[1]), end))
                # and done once more afterwards, it stays
                do(first); end = settle(other)[-1]
                if not all(x[0] or x[1] for x in end): back.append(("done again", NAME[id(first)], again and again[1], end))
        check(not back, f"{what} arrived in a round that broke off, taken back on the other computer: stays taken back ({len(back)} did not: {back[:1]})")

    fresh(); merge(A, 1, 2); settle(); split(B, 1); sync_round(A, B, {"pulled": drop}); merge(A, 1, 2); sync_round(A, B, {"pulled": drop})
    ends("split there, merged again here, and two rounds that never arrived: it stays merged", ([], [["1", "2"]]), A)

    for what, do, undo, want in (("merge", lambda m: merge(m, 1, 2), lambda m: split(m, 1), ([], [["1", "2"]])), ("archive", lambda m: arch(m, 1), lambda m: arch(m, 1, False), (["1"], []))):
        fresh(); do(A); sync_round(A, B, {"pushed": drop}); undo(A); sync_round(A, B, {"pushed": drop}); do(B)
        ends(f"{what} arrived, then its undoing arrived, both in rounds that broke off; done again there: it stays", want, A)
        fresh(); do(A); sync_round(A, B, {"pushed": drop}); undo(A); sync_round(B, A, {"pulled": drop}); do(A)
        ends(f"{what} arrived, undone here, fetched by the other in a round that broke off; done again here: it stays", want, A)

# ---- files that can't be written, or are damaged
if not OLD:
    for part, do, want in (("archive", lambda: arch(A, 1), (["1"], [])), ("merges", lambda: merge(A, 1, 2), ([], [["1", "2"]]))):
        fresh(); settle(); do()
        real = getattr(B, "save_archived" if part == "archive" else "save_merge_groups")
        def full(*a): raise OSError("disk full")
        setattr(B, real.__name__, full); sync_round(A, B); setattr(B, real.__name__, real)
        ends(f"the other computer couldn't save the {part} list: nothing is lost", want)
for first in (A, B):
    fresh(); arch(A, 1); arch(A, 2); merge(A, 4, 5); settle()
    A.archive_path().write_text("{", encoding="utf-8"); A.merges_path().write_text("{", encoding="utf-8"); arch(A, 5); merge(A, 1, 2)
    ends("a damaged list here is put together with the other computer's, " + ("this one starts" if first is A else "the other starts"), (sorted({"1", "2", "5"} | set(state(A)[0])), [["1", "2"], ["4", "5"]]), first)

# ---- a list that can't be taken in this time: what an earlier round left waiting isn't agreed on by it
fresh(); settle(); merge(A, 1, 2); sync_round(A, B, {"pulled": drop})
before = (A._read_json(A._base_file("bbbb"), {}) or {}).get("merges")
real, A.sync.merge_groups3 = A.sync.merge_groups3, None
try: sync_round(A, B, {"committed": drop})
finally: A.sync.merge_groups3 = real
check((A._read_json(A._base_file("bbbb"), {}) or {}).get("merges") == before, "a list skipped this time isn't taken as agreed")
ends("and it still goes across afterwards", ([], [["1", "2"]]), A)

# ---- a deleted call beside one in another channel
beside = [rec("x1", T + H), rec("x2", T + H + 60000), rec("y1", T + H - 300000, "2"), rec("y2", T + H + 300000, "2"), *FIVE[3:]]
deleted_there = []
for first in (A, B):
    fresh(beside, beside); A.delete_group("call", cid(1)); arch(B, 1); merge(B, 1, 5)
    seen = settle(first); a, b = seen[-1]
    left = [c["id"] for c in A.day_data(DAY)[1] if c["ch"].endswith("2")]
    if not OLD:
        check(a == b and "call:" + left[0] not in A.archived_now() and not any(left[0] in g for g in A.resolved_groups()),
              f"deleted here, archived and merged there: the call in the other channel is left alone ({a}, {b})")
    fresh(beside, beside); arch(A, 1); settle(first); A.delete_group("channel", A.ch_key(A.day_data(DAY)[1][1]) if A.day_data(DAY)[1][1]["ch"].endswith("1") else A.ch_key(A.day_data(DAY)[1][0]))
    arch(A, 5); seen = settle(first)
    check(seen[-1][0] == seen[-1][1] and seen[-1][0][0] == ["5"], f"a channel deleted with an archived call in it: nothing else is archived for it ({seen[-1]})")

# ---- merged and archived together
fresh(); merge(A, 1, 2); settle(); arch(A, 1); split(B, 1); ends("archived as one here, split there: both stay archived", (["1", "2"], []))
fresh(); merge(A, 1, 2); arch(A, 1); check(state(A)[0] == ["1", "2"], "archiving a merged call archives every call in it")
arch(A, 1, False); check(state(A)[0] == [], "and taking it back takes them all back")
if not OLD:
    fresh(); arch(A, 1); settle()
    for m in (A, B): m.append_jsonl(m.TRANSCRIPTS / f"{DAY}.jsonl", [rec("early", T + H - 30000)]); m._day_cache.clear()
    now = A.day_data(DAY)[1][0]["id"]
    check(now != cid(1) and "call:" + now in A.archived_now(), "an earlier line arrives: the call is still archived under its new id")
    A.set_archived("call:" + now, False); ends("and can be taken back", ([], []))

# ---- anything, in any order
seed = int(os.environ.get("SEED") or 5); runs = int(os.environ.get("RUNS") or 150); bad = []
for k in range(runs):
    rnd = random.Random(seed * 100000 + k); fresh(); log = []
    def act(m=None):
        m = m or rnd.choice((A, B)); kind = rnd.choice(("arch", "arch", "back", "merge", "merge", "split", "delete") if rnd.random() < .3 else ("arch", "back", "merge", "split"))
        n = rnd.sample(range(1, 6), 2); log.append((NAME[id(m)][0], kind, n))
        if kind == "arch": arch(m, n[0])
        elif kind == "back": arch(m, n[0], False)
        elif kind == "merge": merge(m, *n)
        elif kind == "split": split(m, n[0])
        else: m.delete_group("call", cid(n[0]))
    for _ in range(rnd.randint(1, 5)):
        for _ in range(rnd.randint(0, 3)): act()
        x, y = rnd.sample((A, B), 2); step = rnd.choice(STEPS)
        ev = {} if rnd.random() < .4 else {step: drop if rnd.random() < .5 else act}
        log.append(("round", NAME[id(x)][0], step if ev else "", ev.get(step) is drop)); sync_round(x, y, ev)
    seen = settle(rnd.choice((A, B)), 6)
    if not (seen[-1][0] == seen[-1][1] and seen[-1] == seen[-2] == seen[-3]): bad.append((k, log, seen[-3:]))
check(not bad, f"{runs} random runs: both computers end the same and stay so" + (f": {len(bad)} did not, first {bad[0]}" if bad else ""))

print("\nFAILED: " + str(len(fails)) if fails else "\nPASS")
sys.exit(1 if fails else 0)
