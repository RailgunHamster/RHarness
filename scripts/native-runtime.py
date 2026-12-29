"""Build, run or exercise the Rust host and the C# / C ABI event implementations."""
import argparse
import concurrent.futures
from contextlib import contextmanager
import hashlib
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import threading
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
NATIVE = ROOT / "native"
WINDOWS = sys.platform == "win32"
BIN = NATIVE / "target" / "debug"
HOST = BIN / ("rharness-kernel.exe" if WINDOWS else "rharness-kernel")
APP = NATIVE / "plugins/EventReader/bin/Release/net10.0" / ("RHarness.EventReader.exe" if WINDOWS else "RHarness.EventReader")
MODELS = NATIVE / "plugins/ModelProfiles/bin/Release/net10.0" / ("RHarness.ModelProfiles.exe" if WINDOWS else "RHarness.ModelProfiles")
ASSISTANT = NATIVE / "plugins/Assistant/bin/Release/net10.0" / ("RHarness.Assistant.exe" if WINDOWS else "RHarness.Assistant")
DLL = BIN / ("rharness_event_reader.dll" if WINDOWS else
             "librharness_event_reader.dylib" if sys.platform == "darwin" else "librharness_event_reader.so")
BASE = "/orchestrator/standalone/"


def build():
    build_drivers()
    subprocess.run(["cargo", "build", "--workspace", "--locked"], cwd=NATIVE, check=True)
    for name in ["EventReader", "ModelProfiles", "Assistant"]:
        subprocess.run(["dotnet", "build", f"plugins/{name}/{name}.csproj", "-c", "Release", "--nologo"],
                       cwd=NATIVE, check=True)
    install_drivers(ASSISTANT.parent)


def build_drivers():
    subprocess.run(["pnpm.cmd" if WINDOWS else "pnpm", "exec", "tsdown", "--config", "native/drivers/tsdown.config.ts"],
                   cwd=ROOT, check=True)


def install_drivers(destination):
    (destination / "drivers").mkdir(exist_ok=True)
    shutil.copy2(ROOT / ".artifacts/native-drivers/evaluate.mjs", destination / "drivers/evaluate.mjs")


def plugin(program, revision, native=False, args=()):
    return {"id": "assistant.events", "revision": revision, "program": str(program), "native": native,
            "args": list(args), "routes": {BASE + "assistant/events": "events.recent"}}


def write_profile(path, *plugins, session_port=None, models_app=MODELS, event_app=APP, chat_app=ASSISTANT):
    temp = path.with_suffix(".tmp")
    models = {"id": "models.profiles", "revision": "1", "program": str(models_app), "routes": {
        BASE + "native/model-profiles": "models.configured", BASE + "native/model-profiles/active": "models.active"}}
    ingress = {"id": "assistant.event-ingress", "revision": "1", "program": str(event_app),
               "args": ["--publish"], "routes": {"POST " + BASE + "assistant/events": "events.publish"}}
    chat_route = BASE + "native/assistant/messages"
    chat = {"id": "assistant.chat", "revision": "1", "program": str(chat_app),
            "routes": {chat_route: "assistant.history"}}
    feeds = []
    if session_port:
        chat["args"] = ["--session-port", str(session_port)]
        chat["routes"]["POST " + chat_route] = "assistant.send"
        feeds.append({"id": "assistant.notice-feed", "revision": "1", "program": str(chat_app),
                      "args": ["--notice-port", str(session_port)],
                      "routes": {BASE + "personal-notices": "notices.read"}})
    console = {"id": "operator.console", "revision": "1", "program": str(chat_app), "args": ["--console"],
               "routes": {"/": "ui.home", "/runtime.css": "ui.style", "/runtime.js": "ui.script"}}
    save = "POST " + BASE + "workspace/save"
    workspace_args = ["--workspace"] + (["--session-port", str(session_port)] if session_port else [])
    workspace = {"id": "workspace.records", "revision": "1", "program": str(chat_app), "args": workspace_args,
                 "routes": {BASE + "workspace": "workspace.read", save: "workspace.save",
                            "POST " + BASE + "workspace/decide": "workspace.decide"},
                 "bodyLimits": {save: 1024 * 1024}}
    discovery = {"id": "news.discovery", "revision": "2", "program": str(chat_app),
                 "args": ["--discovery"], "lifecycle": True,
                 "routes": {BASE + "discovery": "discovery.status", BASE + "discovery/config": "discovery.settings",
                            "POST " + BASE + "discovery/config": "discovery.configure",
                            "POST " + BASE + "discovery/inspect": "discovery.inspect",
                            "POST " + BASE + "discovery/history": "discovery.history",
                            "POST " + BASE + "discovery/frame": "discovery.frame",
                            "POST " + BASE + "discovery/recapture": "discovery.recapture",
                            "POST " + BASE + "discovery/recheck": "discovery.recheck",
                            "POST " + BASE + "discovery/run": "discovery.run",
                            "POST " + BASE + "discovery/preview": "discovery.preview",
                            "POST " + BASE + "discovery/trial": "discovery.trial",
                            BASE + "bridge/directories": "directories.browse"},
                 "bodyLimits": {"POST " + BASE + "discovery/config": 64 * 1024}}
    catalog = {"id": "conversations.reader", "revision": "1", "program": str(chat_app), "args": ["--conversations"],
               "routes": {BASE + "conversations": "conversations.read", BASE + "conversations/*": "conversations.read"}}
    temp.write_text(json.dumps({"version": 1, "plugins": [*plugins, ingress, models, chat, console, workspace, discovery, catalog, *feeds]}), encoding="utf-8")
    temp.replace(path)


def pack(destination, session_port):
    destination = destination.resolve()
    if destination.exists():
        raise FileExistsError(f"Choose a new release directory: {destination}")
    destination.parent.mkdir(parents=True, exist_ok=True)
    build_drivers()
    subprocess.run(["cargo", "build", "--release", "--workspace", "--locked"], cwd=NATIVE, check=True)
    release = NATIVE / "target/release"
    with tempfile.TemporaryDirectory(prefix="rh-package-", dir=destination.parent) as staging:
        root = Path(staging) / "runtime"
        root.mkdir()
        shutil.copy2(release / HOST.name, root / HOST.name)
        for name in ["EventReader", "ModelProfiles", "Assistant"]:
            subprocess.run(["dotnet", "publish", f"plugins/{name}/{name}.csproj", "-c", "Release",
                            "--use-current-runtime", "--self-contained", "false", "--artifacts-path",
                            Path(staging) / "build", "-o", root / name],
                           cwd=NATIVE, check=True)
        install_drivers(root / "Assistant")
        (root / "abi").mkdir()
        shutil.copy2(release / DLL.name, root / "abi" / DLL.name)
        event_app = Path("EventReader") / APP.name
        write_profile(root / "profile.json", plugin(event_app, "1"), session_port=session_port,
                      event_app=event_app, models_app=Path("ModelProfiles") / MODELS.name,
                      chat_app=Path("Assistant") / ASSISTANT.name)
        root.rename(destination)
    print(f"Packaged {destination}")


def read(url, path, headers=None, body=None):
    data = None if body is None else json.dumps(body, ensure_ascii=False).encode()
    req = urllib.request.Request(url + BASE + path, data=data, headers={"x-orchestrator-request": "1"} if headers is None else headers)
    with urllib.request.urlopen(req, timeout=15) as response:
        return json.load(response)


def until(predicate):
    limit = time.monotonic() + 15
    while time.monotonic() < limit:
        if predicate():
            return
        time.sleep(0.05)
    raise TimeoutError("Expected runtime state was not reached")


@contextmanager
def supervised(args, **options):
    process = subprocess.Popen(args, stdin=subprocess.PIPE, **options)
    try:
        yield process
    finally:
        process.stdin.close()
        try:
            process.wait(timeout=15)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
            raise
        finally:
            if process.stdout:
                process.stdout.close()


def verify_session():
    with tempfile.TemporaryDirectory(prefix="rh-native-session-") as folder:
        state = Path(folder)
        profile = state / "profile.json"
        environment = dict(os.environ, RHARNESS_PRIVATE_PACK_DIR=str(state / "empty-pack"),
                           RHARNESS_STICKERS_DIR=str(state / "stickers"), RHARNESS_FEISHU_CRED=str(state / "no-credentials"))
        service = ["node", NATIVE / "tests/session-service.mjs", state]
        with supervised(service, cwd=state, env=environment):
            until(lambda: (state / "session-port").exists())
            session_port = int((state / "session-port").read_text())
            write_profile(profile, plugin(APP, "1"), session_port=session_port)
            with supervised([HOST, profile, state, "0", "--parent-stdin"], stdout=subprocess.PIPE, text=True) as kernel:
                url = kernel.stdout.readline().strip()
                initial = read(url, "discovery/config")
                assert isinstance(initial["revision"], str)
                sources = dict(initial["sources"], enabled=False, platforms=[{"provider": "dsh"}, {"provider": "codex"},
                               {"provider": "antigravity"}], noteFolders=[str(state)])
                read(url, "discovery/config", body={"revision": initial["revision"], "sources": sources})
                same_node = read(f"http://127.0.0.1:{session_port}", "discovery/config")
                assert same_node["sources"]["noteFolders"] == [str(state)] and len(same_node["sources"]["platforms"]) == 3
                notes = state / "fixture-notes"
                notes.mkdir()
                (notes / "topic.md").write_text("A note about reusable local model tooling.", encoding="utf-8")
                preview = read(url, "discovery/inspect", body={"provider":"curated-notes","format":"notes","root":str(notes)})
                assert preview["files"] == preview["messages"] == 1 and "tooling" not in json.dumps(preview)
                try:
                    read(url, "discovery/config", body={"revision": initial["revision"], "sources": sources})
                    raise AssertionError("Stale discovery configuration accepted")
                except urllib.error.HTTPError as error:
                    assert error.code == 409
                path = "native/assistant/messages"
                sent = read(url, path, body={"text": "集成测试"})
                assert sent["message"]["text"] == "集成测试"
                feed_event = read(url, "assistant/events", body={"source":"fixture","key":"progress",
                                  "title":"工单进度","text":"运行中"})
                source_ids = {i["id"] for i in read(url, "personal-notices")["items"]}
                assert feed_event["id"] in source_ids
                until(lambda: (state / "turn-started").exists())
                # Replace the actual chat plugin while the existing model call is still in flight.
                manifest = json.loads(profile.read_text())
                chat = next(p for p in manifest["plugins"] if p["id"] == "assistant.chat")
                chat["revision"] = "2"
                staged = profile.with_suffix(".tmp")
                staged.write_text(json.dumps(manifest), encoding="utf-8")
                staged.replace(profile)
                until(lambda: any(p["id"] == "assistant.chat" and p["revision"] == "2"
                                  for p in read(url, "native/status")["plugins"]))
                (state / "turn-can-finish").touch()
                until(lambda: any(m["text"] == "原会话已完成" for m in read(url, path)["messages"]))
                messages = read(url, path)["messages"]
                assert len([m for m in messages if m["id"] == sent["message"]["id"]]) == 1
                assert any(m["id"] == sent["message"]["id"] for m in read(f"http://127.0.0.1:{session_port}", "assistant/messages")["messages"])
            foreign = state / "other-node"
            foreign.mkdir()
            with sqlite3.connect(foreign / "orchestrator.sqlite") as db:
                db.execute("CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT)")
                db.execute("INSERT INTO kv VALUES('device-group-identity',?)", (json.dumps({"deviceId":"other"}),))
            db.close()
            with supervised([HOST, profile, foreign, "0", "--parent-stdin"], stdout=subprocess.PIPE, text=True) as kernel:
                url = kernel.stdout.readline().strip()
                try:
                    read(url, path, body={"text":"wrong node"})
                    raise AssertionError("Accepted a message for a different node")
                except urllib.error.HTTPError as error:
                    assert error.code == 503 and "identities" in str(json.load(error))
        print("PASS: a normal assistant turn retained its driver, message ID and reply across a C# reload; mismatched nodes refused dispatch.")


def verify_discovery():
    entered = threading.Event()
    release = threading.Event()
    conversations, queries = [], []
    today = datetime.now(timezone.utc).isoformat()

    class Driver(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, payload):
            raw = json.dumps(payload).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_POST(self):
            assert self.path == "/api/chat"
            if self.headers.get("Transfer-Encoding", "").lower() == "chunked":
                chunks = []
                while (size := int(self.rfile.readline().split(b";")[0].strip(), 16)):
                    chunks.append(self.rfile.read(size))
                    self.rfile.readline()
                self.rfile.readline()
                raw = b"".join(chunks)
            else:
                raw = self.rfile.read(int(self.headers["Content-Length"]))
            request = json.loads(raw)
            assert request["model"] == "fixture" and not request.get("tools")
            supplied = json.loads(request["messages"][-1]["content"])
            conversations.append(supplied)
            if "history" in supplied:
                entered.set()
                assert release.wait(14)
                result = {"topics": [{"query": "Fixture update", "why": "Recent tooling change"}]}
            else:
                result = {"picks": [{"index": 0, "event": "fixture-update", "evidence": "supports offline projects",
                                     "reason": "Matches the current project", "nextStep": "Try the release"}]}
            self.reply({"message": {"content": json.dumps(result)}})

        def do_GET(self):
            queries.append(self.path)
            self.reply({"results": [{"title": "Fixture supports offline projects", "content": "Fixture supports offline projects",
                                     "url": "https://fixture.example/update", "publishedDate": today}]})

    with tempfile.TemporaryDirectory(prefix="rh-independent-discovery-") as folder, ThreadingHTTPServer(("127.0.0.1", 0), Driver) as fixture:
        threading.Thread(target=fixture.serve_forever, daemon=True).start()
        state = Path(folder)
        profile = state / "profile.json"
        sources = state / "transcripts"
        sources.mkdir()
        record = {"role": "user", "at": today, "text": "Follow offline Fixture releases.\npassword: not-for-the-model"}
        (sources / "chat.jsonl").write_text(json.dumps(record), encoding="utf-8")
        with sqlite3.connect(state / "orchestrator.sqlite") as db:
            db.execute("CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT NOT NULL)")
            model = {"eval": {"defaultModel": {"provider": "ollama-local", "model": "fixture"}}, "id": "test"}
            db.execute("INSERT INTO kv VALUES(?,?)", ("model-profiles-config", json.dumps({"activeProfileId":"test","profiles":[model]})))
        db.close()
        endpoint = "http://127.0.0.1:" + str(fixture.server_port)
        env = dict(os.environ, RHARNESS_OLLAMA_URL=endpoint, SEARXNG_URL=endpoint, TAVILY_API_KEY="",
                   RHARNESS_PROACTIVE_DISCOVERY="0")
        write_profile(profile, plugin(APP, "1"))
        try:
            with supervised([HOST, profile, state, "0", "--parent-stdin"], env=env, stdout=subprocess.PIPE, text=True) as kernel:
                url = kernel.stdout.readline().strip()
                initial = read(url, "discovery/config")
                selected = dict(initial["sources"], enabled=True, notify=True, includePersonalAssistant=False,
                                platforms=[{"provider":"custom", "format":"messages", "root":str(sources)}])
                read(url, "discovery/config", body={"revision":initial["revision"], "sources":selected})
                read(url, "discovery/run", body={})
                assert entered.wait(8), read(url, "discovery")
                manifest = json.loads(profile.read_text())
                target = next(p for p in manifest["plugins"] if p["id"] == "news.discovery")
                target["revision"] = "3"
                temp = profile.with_suffix(".next")
                temp.write_text(json.dumps(manifest))
                temp.replace(profile)
                until(lambda: any(p["id"] == "news.discovery" and p["revision"] == "3"
                                  for p in read(url, "native/status")["plugins"]))
                assert read(url, "discovery/run", body={})["running"]
                release.set()
                until(lambda: not read(url, "discovery")["running"])
                result = read(url, "discovery")
                assert len(result["candidates"]) == 1, result
                assert len(queries) == 1 and len(conversations) == 2
                assert conversations[0] == {"history":["Follow offline Fixture releases."]}
                with sqlite3.connect(state / "orchestrator.sqlite") as db:
                    assert len(json.loads(db.execute("SELECT value FROM kv WHERE key='clawfeed-plugin-notifications'").fetchone()[0])) == 1
                db.close()
        finally:
            release.set()
            fixture.shutdown()
    print("PASS: C# completed a discovery scan through local model and search drivers across a live replacement, exactly once.")


def verify():
    with tempfile.TemporaryDirectory(prefix="rh-native-") as folder:
        state = Path(folder)
        profile = state / "profile.json"
        db = sqlite3.connect(state / "assistant-events.sqlite")
        try:
            db.execute("CREATE TABLE events(id TEXT PRIMARY KEY, origin TEXT, at TEXT, data TEXT, delivery TEXT)")
            sample = {"id":"receipt-1", "title":"备份完成", "data":{"files":3}}
            db.execute("INSERT INTO events VALUES (?, ?, ?, ?, ?)", ("receipt-1", "test", "2026-12-01", json.dumps(sample), "none"))
            db.commit()
        finally:
            db.close()
        with sqlite3.connect(state / "orchestrator.sqlite") as catalog:
            catalog.execute("CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT NOT NULL)")
            config = {"activeProfileId":"home","profiles":[{"id":"home","assistant":{"defaultModel":{
                "provider":"existing-account","model":"existing-model","apiKey":"should-never-leave-node"}}}]}
            catalog.execute("INSERT INTO kv VALUES ('model-profiles-config',?)",(json.dumps(config),))
            catalog.execute("INSERT INTO kv VALUES ('device-group-identity',?)", (json.dumps({"deviceId":"node-test"}),))
        catalog.close()
        write_profile(profile, plugin(APP, "csharp-1"))
        process = subprocess.Popen([HOST, profile, state, "0", "--parent-stdin"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        try:
            url = process.stdout.readline().strip()
            assert url.startswith("http://127.0.0.1:")
            assert read(url, "discovery")["processorAvailable"] and read(url, "discovery/config")["processorAvailable"]
            catalog = read(url, "conversations?scope=personal")["conversations"]
            assert len(catalog) == 1 and catalog[0]["id"] == "assistant:main"
            href = catalog[0]["href"]
            with urllib.request.urlopen(urllib.request.Request(url + href + "?format=markdown",
                    headers={"x-orchestrator-request":"1"})) as page:
                assert page.headers.get_content_type() == "text/markdown" and "个人助理" in page.read().decode()
            (state / "example-notes").mkdir()
            from urllib.parse import quote
            assert "example-notes" in [d["name"] for d in read(url, "bridge/directories?path=" + quote(str(state)))["folders"]]
            for path, mime, content in [("/", "text/html", "个人助理"), ("/runtime.js", "text/javascript", "textContent"),
                                        ("/runtime.css", "text/css", "color-scheme: light")]:
                with urllib.request.urlopen(url + path, timeout=3) as asset:
                    assert asset.headers.get_content_type() == mime and content in asset.read().decode()
                    assert "frame-ancestors 'none'" in asset.headers["Content-Security-Policy"]
            events = lambda: read(url, "assistant/events")
            status = lambda: read(url, "native/status")
            assert status()["core"] == {"name": "rh-cordis", "version": "0.1.1"}
            assert all(p["state"] == "Active" and p["manifest"]["id"] == p["id"] for p in status()["plugins"])
            def unchanged_pids():
                return {p["id"]: p["pid"] for p in status()["plugins"] if p["id"] != "assistant.events"}
            original_pids = unchanged_pids()
            def revision():
                return next(p["revision"] for p in status()["plugins"] if p["id"] == "assistant.events")
            assert events() == {"items":[sample]}
            draft = {"base":0,"kind":"document","title":"版本草稿","text":"记录" * 30000}
            saved_draft = read(url, "workspace/save", body=draft)
            doc_id = saved_draft["id"]
            assert read(url, "workspace?id=" + doc_id)["text"] == draft["text"]
            assert read(url, "workspace/save", body=dict(draft, id=doc_id, base=1, text="修改"))["revision"] == 2
            try:
                read(url, "workspace/save", body=dict(draft, id=doc_id, base=1))
                raise AssertionError("Stale edit succeeded")
            except urllib.error.HTTPError as error:
                assert error.code == 409
            assert read(url, "workspace?id=" + doc_id + "&revision=1")["text"] == draft["text"]
            action = {"id":"8cfbea0d-e245-4efb-94ac-31c2ad2aede2","owner":"claw-assistant-main","revision":1,
                      "title":"确认日历","kind":"action","tool":"calendar_add","text":json.dumps({"summary":"会议"}),
                      "state":"review","at":"2026-12-02T12:00:00Z","evidence":[],"origin":{"messageId":"m1","conversation":"test"}}
            with sqlite3.connect(state / "workspace-records.sqlite") as ledger:
                ledger.execute("INSERT INTO revisions VALUES(?,?,?,?)",(action["id"],1,action["owner"],json.dumps(action)))
            ledger.close()
            assert read(url,"workspace?view=pending")["items"][0]["subject"] == "会议"
            assert read(url,"workspace/decide",body={"id":action["id"],"revision":1,"approve":False})["state"] == "dismissed"
            inbox = read(url,"workspace?view=pending&cards=1")
            assert not inbox["items"] and inbox["dismissed"][0]["origin"]["messageId"] == "m1" and not inbox["canApprove"]
            profiles = read(url, "native/model-profiles")
            assert profiles["activeProfileId"] == "home" and profiles["selections"][0]["provider"] == "existing-account"
            assert read(url, "native/model-profiles/active")["assistant"]["model"] == "existing-model"
            assert "should-never-leave-node" not in json.dumps(profiles)
            try:
                read(url, "assistant/events", {})
                raise AssertionError("Unguarded event reader")
            except urllib.error.HTTPError as error:
                assert error.code == 403
            write_profile(profile, plugin(DLL, "rust-2", native=True))
            until(lambda: revision() == "rust-2")
            assert events() == {"items":[sample]}
            write_profile(profile, plugin(state / "missing-plugin", "broken"))
            until(lambda: bool(status()["reloadError"]))
            assert events() == {"items":[sample]}
            cyclic = plugin(APP, "cycle")
            cyclic["requires"] = ["assistant.events"]
            write_profile(profile, cyclic)
            until(lambda: "dependency cycle" in (status()["reloadError"] or ""))
            assert revision() == "rust-2" and events() == {"items":[sample]}
            slow = Path(__file__).resolve().parents[1] / "native/tests/drain-worker.py"
            write_profile(profile, plugin(sys.executable, "python-3", args=["-u", str(slow)]))
            until(lambda: revision() == "python-3")
            (state / "crash-once").touch()
            try:
                events()
                raise AssertionError("Plugin crash was hidden")
            except urllib.error.HTTPError as error:
                assert error.code == 503
            until(lambda: any(p["id"] == "assistant.events" and p["running"] for p in status()["plugins"]))
            with concurrent.futures.ThreadPoolExecutor() as pool:
                flight = pool.submit(events)
                until(lambda: (state / "entered").exists())
                # The first slot switches privately. A later busy slot times out and rolls the group back.
                staged = profile.with_suffix(".candidate")
                write_profile(staged, plugin(APP, "blocked-group"))
                batch = json.loads(staged.read_text(encoding="utf-8"))
                next(p for p in batch["plugins"] if p["id"] == "assistant.chat")["revision"] = "unpublished-chat"
                staged.write_text(json.dumps(batch), encoding="utf-8")
                staged.replace(profile)
                until(lambda: "provider switch timed out" in (status()["reloadError"] or ""))
                assert revision() == "python-3" and unchanged_pids() == original_pids
                assert "messages" in read(url, "native/assistant/messages")
                write_profile(profile, plugin(APP, "csharp-4"))
                until(lambda: any(p["id"] == "assistant.events" and p["switching"] for p in status()["plugins"]))
                assert revision() == "python-3"
                assert read(url, "discovery")["processorAvailable"]
                try:
                    events()
                    raise AssertionError("Admitted a new call during handover")
                except urllib.error.HTTPError as error:
                    assert error.code == 503 and "switching" in error.read().decode()
                (state / "finish").touch()
                assert flight.result(timeout=10) == {"generation":"python-3"}
                until(lambda: revision() == "csharp-4")
                assert events() == {"items":[sample]}
            assert unchanged_pids() == original_pids
            item = {"source": "机器🖥", "key": "job/7", "title": "备份失败", "text": "校验失败", "severity": "critical",
                    "type": "backup", "data": {"attempt": 1}, "origin": "untrusted", "at": "2026-12-02T02:03:04Z"}
            for headers, body, expected in [
                ({"x-orchestrator-request": "1", "Forwarded":"for=192.0.2.1"}, item, 403),
                (None, dict(item, severity="other"), 400),
                (None, dict(item, at="2026-02-30T12:30:01Z"), 400),
                (None, dict(item, text="a" * 40000), 413),
            ]:
                try:
                    read(url, "assistant/events", headers, body=body)
                    raise AssertionError("Invalid ingress request succeeded")
                except urllib.error.HTTPError as error:
                    assert error.code == expected, (expected, error.code)
            saved = read(url, "assistant/events", body=item)
            identifier = json.dumps(["node-test", item["source"], item["key"]], ensure_ascii=False, separators=(",", ":"))
            assert saved["id"] == hashlib.sha256(identifier.encode()).hexdigest()
            assert saved["origin"] == "node-test" and saved["data"] == item["data"]
            assert read(url, "assistant/events", body=dict(item, title="different on retry")) == saved
            assert events()["items"] == [saved, sample]
            with sqlite3.connect(state / "assistant-events.sqlite") as receipts:
                assert receipts.execute("SELECT delivery FROM events WHERE id=?", (saved["id"],)).fetchall() == [("pending",)]
            receipts.close()
            print("PASS: durable events, deduplication, critical outbox, model selections, request guards, cross-language hot swap and in-flight drain.")
        finally:
            process.stdin.close()
            process.wait(timeout=12)
            process.stdout.close()
        write_profile(profile, plugin(state / "not-installed", "invalid-at-restart"))
        with supervised([HOST, profile, state, "0", "--parent-stdin"], stdout=subprocess.PIPE, text=True) as fresh:
            restarted = fresh.stdout.readline().strip()
            assert read(restarted, "native/status")["reloadError"]
            assert read(restarted, "assistant/events")["items"] == [saved, sample]
        print("PASS: a cold start with a broken candidate restored the last validated profile and its persisted receipt.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["build", "check", "serve", "pack"])
    parser.add_argument("--state-dir", type=Path)
    parser.add_argument("--port", type=int, default=4328)
    parser.add_argument("--profile", type=Path)
    parser.add_argument("--session-port", type=int, help="use this node's existing assistant and model drivers for text messages")
    parser.add_argument("--output", type=Path, help="new directory for a platform-specific release")
    args = parser.parse_args()
    if args.session_port is not None and not 0 < args.session_port <= 65535:
        parser.error("invalid session port")
    if args.action == "pack":
        if args.output is None:
            parser.error("pack requires --output")
        pack(args.output, args.session_port)
        return
    build()
    if args.action == "check":
        verify()
        verify_discovery()
        verify_session()
    elif args.action == "serve":
        if not args.state_dir or not args.state_dir.is_dir():
            parser.error("serve requires --state-dir pointing to an existing node directory")
        path = args.profile
        if path is None:
            key = hashlib.sha256(str(args.state_dir.resolve()).encode()).hexdigest()[:12]
            path = BIN / f"profile-{key}-{args.port}.json"
            write_profile(path, plugin(APP, "csharp-1"), session_port=args.session_port)
        elif args.session_port:
            parser.error("--session-port applies to the generated profile")
        os.execl(str(HOST), str(HOST), str(path.resolve()), str(args.state_dir.resolve()), str(args.port))


if __name__ == "__main__":
    main()
