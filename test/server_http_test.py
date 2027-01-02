"""Who may talk to the local server, and that it stops cleanly. Starts the real server on a
free port with no speech model (offline, empty model folder) and nothing real in it.
  cd server && uv run python ../test/server_http_test.py       (SERVER=<file> tests another copy)"""
import asyncio, http.client, json, os, platform, signal, socket, subprocess, sys, tempfile, threading, time, atexit, shutil
from pathlib import Path
import websockets

HERE = Path(__file__).resolve().parent
SERVER = os.environ.get("SERVER") or str(HERE.parent / "server" / "server.py")
with socket.socket() as s:
    s.bind(("127.0.0.1", 0)); PORT = s.getsockname()[1]
OWN = f"http://127.0.0.1:{PORT}"
fails = []
def check(ok, what):
    print(("  ok   " if ok else "  FAIL ") + what, flush=True)
    if not ok:
        fails.append(what)

def get(path, **headers):
    c = http.client.HTTPConnection("127.0.0.1", PORT, timeout=20)
    try:
        c.request("GET", path, headers={k.replace("_", "-"): v for k, v in headers.items()})
        r = c.getresponse(); return r.status, dict((k.lower(), v) for k, v in r.getheaders()), r.read()
    finally:
        c.close()

async def ws(origin, host=None):
    """The first message a page from `origin` gets from the live feed; None: refused."""
    try:
        async with websockets.connect(f"ws://{host or '127.0.0.1'}:{PORT}/live", origin=origin, open_timeout=5) as w:
            return json.loads(await asyncio.wait_for(w.recv(), 5))
    except websockets.InvalidStatus:
        return None

root = Path(tempfile.mkdtemp()); atexit.register(shutil.rmtree, root, True)
(root / "transcripts").mkdir()
(root / "settings.json").write_text(json.dumps({"personality": False, "qaLinks": False}), encoding="utf-8")
(root / "transcripts").mkdir(exist_ok=True)
(root / "transcripts" / "2026-11-10.jsonl").write_text(json.dumps({"id": "a1", "t": 1794340800000, "end": 1794340801000, "user": "100000000000000012", "speaker": "Bo", "text": "hello", "ch": "900000000000000001"}) + "\n", encoding="utf-8")
now = int(time.time() * 1000)
(root / "presence.jsonl").write_text(json.dumps({"id": "s1", "u": "100000000000000012", "c": "900000000000000001", "g": "800000000000000001", "s": now - 7200000, "e": now - 3600000, "cn": "V1"}) + "\n", encoding="utf-8")
(root / "go").touch()                             # (while this is there, the slow libraries below are through at once)
for lib in ("mlx_vlm", "torch"):                  # a large library that takes a while to load, and then isn't there
    (root / "slow").mkdir(exist_ok=True); (root / "slow" / f"{lib}.py").write_text(f"import os, time; print('loading a slow library', flush=True); end = time.time() + 20\nwhile not os.path.exists({str(root / 'go')!r}) and time.time() < end: time.sleep(0.05)\nraise ImportError('not here')", encoding="utf-8")
# says so when a day's file is read on the thread that carries live audio
(root / "slow" / "sitecustomize.py").write_text('''import sys, threading
def seen(event, args):
    if event == "open" and threading.current_thread() is threading.main_thread() and str(args[0]).endswith("2026-11-10.jsonl"):
        print("day file read where live audio waits", flush=True)
sys.addaudithook(seen)
''', encoding="utf-8")
env = dict(os.environ, PYTHONPATH=str(root / "slow"), HF_HUB_OFFLINE="1", HF_HOME=str(root / "hf"), HF_HUB_CACHE=str(root / "hf"), PYTHONUTF8="1", PYTHONUNBUFFERED="1")
srv = subprocess.Popen([sys.executable, SERVER, "--port", str(PORT), "--out", str(root / "transcripts")],
                       env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8")
log = []
reader = threading.Thread(target=lambda: log.extend(iter(srv.stdout.readline, "")), daemon=True); reader.start()
try:
    end = time.time() + 40
    while time.time() < end and srv.poll() is None and not any("Dashboard:" in x for x in log):
        time.sleep(0.1)

    # reading the history never holds up live audio: not at the first status from Discord, nor after a new line
    day, uid = root / "transcripts" / "2026-11-10.jsonl", "100000000000000012"
    held = lambda: sum("where live audio waits" in x for x in log)
    async def status():
        async with websockets.connect(f"ws://127.0.0.1:{PORT}/") as w:
            await w.send(json.dumps({"type": "hello", "account": "a", "role": "main"}))
            st = json.dumps({"type": "hook-status", "s": {"role": "main", "lobby": {"at": int(time.time() * 1000), "guilds": [], "accounts": {}}}})
            await w.send(st); await asyncio.sleep(1.5)
            await w.send(st); await asyncio.sleep(0.5)            # (sent again and again while it's the newest)
            return json.loads((await asyncio.to_thread(get, "/api/voice"))[2])
    before = held(); seen = asyncio.run(status()); check(held() == before, "the first status from Discord doesn't")
    check(bool(seen.get("updatedAt")), f"and who is in voice is known from the next one ({seen.get('updatedAt')})")
    for path in (f"/api/persona/person?user={uid}", f"/api/voice/person?user={uid}", f"/api/person?id={uid}"):
        with day.open("a", encoding="utf-8") as f: f.write("\n")
        before = held(); status_, _, said = get(path, X_CT="1"); time.sleep(0.2)
        check(status_ == 200 and ("voice" not in path or json.loads(said)["sessions"] == 1) and held() == before, f"nor does {path.split('?')[0]} ({status_})")

    # the name someone uses now is the one shown, also when it is an earlier one of theirs
    people = root / "people.json"
    async def names():
        async with websockets.connect(f"ws://127.0.0.1:{PORT}/") as one, websockets.connect(f"ws://127.0.0.1:{PORT}/") as two:       # two of your accounts in their call
            for w, a in ((one, "a"), (two, "b")):
                await w.send(json.dumps({"type": "hello", "account": a, "role": "main" if a == "a" else "listener"}))
            sent = []
            async def says(w, g, n):
                sent.append(f"c{len(sent)}"); end = time.time() + 15          # (the channel shows when the server has read it)
                await w.send(json.dumps({"type": "hook-status", "s": {"role": "main" if w is one else "listener", "channel": {"id": sent[-1]}, "accounts": {uid: {"u": "bo", "g": g, "n": n}}}}))
                while sent[-1] not in [(a.get("channel") or {}).get("id") for a in json.loads((await asyncio.to_thread(get, "/api/state"))[2])["accounts"]] and time.time() < end:
                    await asyncio.sleep(0.02)
                p = next(p for p in json.loads((await asyncio.to_thread(get, "/api/people"))[2]) if p["id"] == uid); return p["display"], p["nick"]
            check(await says(one, "Bo", "B") == ("Bo", "B") and await says(one, "Bobby", "Rob") == ("Bobby", "Rob") and await says(two, "Bobby", "Rob") == ("Bobby", "Rob"), "a new name is the one shown")
            check(await says(one, "Bo", "B") == ("Bo", "B"), "so is an earlier one they go back to")
            before = people.stat().st_mtime_ns
            check([await says(w, *s) for w, s in ((two, ("Bobby", "Rob")), (one, ("Bo", "B"))) * 2] == [("Bo", "B")] * 4 and people.stat().st_mtime_ns == before,
                  "a window that still says the other one for a while doesn't change it back and forth")
            check(await says(two, "Bo", "B") == ("Bo", "B") and json.loads(people.read_text(encoding="utf-8"))[uid]["names"] == ["Bobby", "Bo"], "and every name they have used is kept once")
    asyncio.run(names())

    loading = lambda: sum("loading a slow library" in x for x in log)
    if sys.platform == "darwin" and platform.machine() == "arm64":       # (elsewhere it has to load it to know)
        before = loading(); t0 = time.time(); info = json.loads(get("/api/persona/info")[2]); took = time.time() - t0; time.sleep(0.2)
        check(info["localAvailable"] and loading() == before and took < 2, f"opening the dashboard doesn't load the reading model's library ({took:.1f} s)")
    for path, lib in (("/api/persona/start?day=2026-11-10", "the reading model's library"), ("/api/models", "a speech library")):
        (root / "go").unlink(); said = loading(); slow = threading.Thread(target=get, args=(path,), kwargs={"X_CT": "1"}); slow.start()
        end = time.time() + 10
        while sum("loading a slow library" in x for x in log) <= said and time.time() < end:
            time.sleep(0.02)
        t0 = time.time(); status, _, _ = get("/api/settings"); took = time.time() - t0
        check(status == 200 and took < 1.5 and slow.is_alive(), f"while {lib} loads, the rest goes on ({took:.1f} s)"); (root / "go").touch(); slow.join()

    # the live feed: this server's own page and the app only
    check(asyncio.run(ws(OWN)) is not None, "the dashboard gets the live feed")
    check(asyncio.run(ws(f"http://localhost:{PORT}", "localhost")) is not None, "and as localhost")
    check(asyncio.run(ws(None)) is not None, "the app (no Origin) gets it")
    for o in ("http://localhost:3000", "http://127.0.0.1:3000", "http://127.0.0.1", f"https://127.0.0.1:{PORT}", "https://discord.com", "null",
              f"http://127.0.0.1.evil.example:{PORT}"):
        check(asyncio.run(ws(o)) is None, f"a page from {o} doesn't")
    check(asyncio.run(ws(f"http://localhost:{PORT}")) is None, "nor one whose address isn't the one it connects to")

    # requests
    check(get("/api/calls")[0] == 200, "the app can read calls")
    check(get("/api/calls", Sec_Fetch_Site="same-origin")[0] == 200, "the dashboard can read calls")
    check(get("/api/calls", Sec_Fetch_Site="none")[0] == 200, "an address typed in the browser works")
    for site in ("same-site", "cross-site"):          # another localhost port; another website
        for p in ("/api/calls", "/api/state", "/api/people", "/api/day?d=2026-11-10", "/api/settings", "/api/search?q=hello"):
            check(get(p, Sec_Fetch_Site=site)[0] == 403, f"a {site} page can't read {p}")
        check(get("/api/qa?day=2026-11-10", Sec_Fetch_Site=site)[0] == 403, f"a {site} page can't start paid work")
        check(get("/plugins/example-questions/main.js", Sec_Fetch_Site=site)[0] == 403, f"a {site} page can't load plugin files")
        check(get("/", Sec_Fetch_Site=site)[0] == 200, f"a {site} link to the dashboard opens it")
    check(get("/api/names", Origin="http://localhost:3000")[0] == 403, "a request from another origin is refused without Sec-Fetch-Site too")
    for host in ("evil.example", f"127.0.0.1.evil.example:{PORT}", f"localhost.evil.example:{PORT}", "127.0.0.1:3000", "localhost:3000", "127.0.0.1", "localhost"):
        check(get("/api/state", Host=host)[0] == 403, f"addressed as {host}: refused")
    check(get("/api/state", Host="127.0.0.1:3000", Origin="http://127.0.0.1:3000")[0] == 403, "wrong-port Host + matching Origin: refused")
    check(get("/api/state", Host=f"LOCALHOST:{PORT}")[0] == 200, "however its own name is written")
    check(get("/api/plugins/enable?id=example-questions&on=1")[0] == 403 and get("/plugins/example-questions/main.js")[0] == 404, "a plugin can't be turned on without X-CT: 1")
    check(get("/api/settings?key=boost&value=high")[0] == 403, "/api/settings write without X-CT: 1 is refused")
    check(get("/api/qa?days=2026-11-10")[0] == 403, "/api/qa without X-CT: 1 is refused")
    check(get("/api/qa?days=2026-11-10", X_CT="1")[0] == 200, "/api/qa with X-CT: 1 succeeds")
    check(get("/plugins/example-questions/main.js")[0] == 404, "disabled plugin files return 404")
    check(get("/api/plugins/enable?id=example-questions&on=1", X_CT="1")[0] == 200, "enabling example-questions succeeds")
    check(get("/plugins/example-questions/main.js")[0] == 200, "enabled plugin files are served")
    for p in ("..%2F..%2FVERSION", "../../VERSION", "..%5C..%5CVERSION", "plugin.json.bak", "main.py"):
        check(get("/plugins/example-questions/" + p)[0] in (400, 403, 404), f"nothing outside an enabled plugin is served ({p})")
    check(get("/api/plugins/enable?id=example-questions&on=0", X_CT="1")[0] == 200, "disabling example-questions succeeds")
    check(get("/plugins/example-questions/main.js")[0] == 404, "re-disabled plugin files return 404 again")
    check(get("/api/sync/parts?names=qa,merges,archive,study", X_CT="1")[0] == 200, "/api/sync/parts without peer runs off-thread and returns 200")
    h = get("/")[1]
    check(h.get("x-frame-options") == "SAMEORIGIN" and h.get("cross-origin-resource-policy") == "same-origin", "the page can't be framed or embedded by others")
    check(h.get("connection") == "close" and get("/api/calls", Sec_Fetch_Site="cross-site")[1].get("connection") == "close", "each answer says the connection ends with it")
    check(h.get("access-control-allow-origin") is None, "nothing is opened to other origins")

    # odd addresses are refused, not an error inside the server
    for p in ("/api/qa?t0=%C2%B2&day=2026-11-10", "/api/qa?day=2026-11-10&parts=2026-11-10~%C2%B2~5~c", "/api/persona?day=2026-11-10&t0=%C2%B2&t1=1", "/plugins/" + "x" * 5000 + "/main.js", "/plugins/%00/main.js"):
        try:
            code, _, body = get(p, X_CT="1")
        except Exception as e:
            code, body = type(e).__name__, b""
        check(isinstance(code, int) and code < 500 and b"Traceback" not in body, f"an odd address ({p[:40]}) gets an answer ({code})")
    check(not any("Traceback" in x for x in log), "and no error in the log")

    # half an emoji in a name (cut by whoever sent it) mustn't break the live state for everyone
    async def half():
        async with websockets.connect(f"ws://127.0.0.1:{PORT}", open_timeout=5) as w:
            await w.send('{"type": "track-audio", "user": "100000000000000011", "name": "Ana \\ud83d", "t": 1, "pcm": "AAAA"}')
            for _ in range(50):
                await asyncio.sleep(0.1)
                if (root / "names.json").exists():
                    break
    asyncio.run(half())
    st, _, body = get("/api/names")
    check(st == 200 and json.loads(body).get("100000000000000011", "").startswith("Ana "), f"names still load after half an emoji ({st})")
    check((root / "names.json").exists() and "Ana" in (root / "names.json").read_text(encoding="utf-8"), "and are saved")

    # every open window hears of a delete, an archived call or a merge made in another
    def ask(p):
        c = http.client.HTTPConnection("127.0.0.1", PORT, timeout=5); c.request("POST", p, headers={"X-CT": "1"}); return json.loads(c.getresponse().read())
    async def told(p):
        async with websockets.connect(f"ws://127.0.0.1:{PORT}/live", origin=OWN) as w:
            await asyncio.sleep(0.2); await asyncio.to_thread(ask, p)
            try:
                while True:
                    m = json.loads(await asyncio.wait_for(w.recv(), 3))
                    if m.get("type") == "sync": return m
            except asyncio.TimeoutError:
                return None
    call = json.loads(get("/api/calls")[2])[0]["id"]
    from urllib.parse import quote
    check(asyncio.run(told(f"/api/archive?kind=call&key={quote(call)}&on=0")) is not None, "archiving is told to other windows")
    m = asyncio.run(told(f"/api/delete?kind=call&key={quote(call)}"))
    check(bool(m and m["deleted"]) and json.loads(get("/api/calls")[2]) == [], f"a delete too, so they drop the lines ({m})")

    # Ctrl-C ends it as cleanly as the app's own stop, even with a program holding a connection it never uses
    if os.name != "nt":
        idle = socket.create_connection(("127.0.0.1", PORT))
        async def stop():
            async with websockets.connect(f"ws://127.0.0.1:{PORT}/live", origin=OWN):
                srv.send_signal(signal.SIGINT)
                await asyncio.sleep(0.2)
        asyncio.run(stop())
        try:
            srv.wait(20)
        except subprocess.TimeoutExpired:
            pass
        reader.join(3)
        check(srv.poll() == 0 and any("Server stopped." in x for x in log), f"Ctrl-C finishes the pending work first (exit {srv.poll()})")
finally:
    if srv.poll() is None:
        srv.kill()
print("PASS" if not fails else f"{len(fails)} FAILED\n" + "".join(log[-15:]))
sys.exit(1 if fails else 0)
