mod adapter;
mod gateway;
mod process_plugin;
mod worker;

use process_plugin::ProcessPlugin;
use rh_cordis::{Lease, Runtime, State, VersionReq};
use rh_cordis_hot::{Policy, Updates};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::thread;
use std::time::{Duration, Instant};
use tiny_http::{Header, Method, Request, Response, Server};
use worker::Worker;

#[derive(Clone, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Plugin {
    id: String,
    revision: String,
    program: PathBuf,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    native: bool,
    #[serde(default)]
    lifecycle: bool,
    routes: BTreeMap<String, String>,
    #[serde(default, rename = "privateMethods")]
    private_methods: BTreeSet<String>,
    #[serde(default, rename = "bodyLimits")]
    body_limits: BTreeMap<String, usize>,
    #[serde(default)]
    requires: Vec<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Profile {
    version: u32,
    #[serde(default)]
    generation: Option<String>,
    plugins: Vec<Plugin>,
}
#[derive(Default, Clone)]
struct Topology {
    generation: Option<String>,
    plugins: BTreeMap<String, Plugin>,
    runtime: Arc<Runtime>,
    routes: BTreeMap<String, (String, String)>,
}
type WorkerLease = Lease<Arc<Worker>>;
impl Topology {
    fn worker(&self, id: &str) -> Result<WorkerLease, String> {
        self.runtime
            .client()
            .bind(id, VersionReq::STAR)
            .get::<Arc<Worker>>()
    }
    fn status(&self, error: &ErrorState) -> Value {
        let plugins:Vec<_> = self.runtime.diagnostics().into_iter().map(|diagnostic| {
            let id=&diagnostic.manifest.id;
            let worker=self.worker(id).ok();
            let spec=&self.plugins[id];
            json!({"id":id,"revision":spec.revision,"routes":spec.routes,"state":diagnostic.state,
                "manifest":diagnostic.manifest,"running":worker.as_ref().is_some_and(|w|w.running()),
                "pid":worker.and_then(|w|w.pid())})
        }).collect();
        let failure = error.read().unwrap();
        json!({"protocol":1,"core":{"name":"rh-cordis","version":"0.1.0"},"pid":std::process::id(),
            "generation":self.generation,"plugins":plugins,"reloadError":failure.as_ref().map(|f| &f.message),
            "rejectedGeneration":failure.as_ref().and_then(|f| f.generation.as_ref())})
    }
}
type Shared = Arc<RwLock<Topology>>;
struct ReloadFailure {
    message: String,
    generation: Option<String>,
}
impl ReloadFailure {
    fn for_profile(bytes: &[u8], message: String) -> Self {
        let generation = serde_json::from_slice::<Profile>(bytes)
            .ok()
            .and_then(|p| p.generation);
        Self {
            message,
            generation,
        }
    }
}
type ErrorState = Arc<RwLock<Option<ReloadFailure>>>;

fn remember(profile: &Path, backup: &Path, contents: &[u8]) -> Result<(), String> {
    if fs::read(backup).is_ok_and(|existing| existing == contents) {
        return Ok(());
    }
    let temporary = backup.with_extension(format!("pending-{}", std::process::id()));
    let write = || -> std::io::Result<()> {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)?;
        let result = (|| {
            file.set_permissions(fs::metadata(profile)?.permissions())?;
            file.write_all(contents)?;
            file.sync_all()?;
            drop(file);
            fs::rename(&temporary, backup)
        })();
        if result.is_err() {
            let _ = fs::remove_file(&temporary);
        }
        result
    };
    write().map_err(|e| format!("Could not save the active plugin profile: {e}"))
}

fn assemble(
    bytes: &[u8],
    base: &Path,
    state: &Path,
    previous: &Topology,
) -> Result<Topology, String> {
    let profile: Profile = serde_json::from_slice(bytes).map_err(|e| e.to_string())?;
    if profile.version != 1 {
        return Err("Unsupported assembly profile".into());
    }
    let mut next = Topology {
        generation: profile.generation,
        ..Topology::default()
    };
    let mut runtime = Runtime::default();
    let mut replacements = Vec::new();
    for p in profile.plugins {
        if p.id.is_empty() || p.revision.is_empty() || next.plugins.contains_key(&p.id) {
            return Err("Invalid or duplicate plugin declaration".into());
        }
        for (route, limit) in &p.body_limits {
            if !route.starts_with("POST ")
                || !p.routes.contains_key(route)
                || !(1..=1_048_576).contains(limit)
            {
                return Err(format!("Invalid body limit for {route}"));
            }
        }
        for (route, method) in &p.routes {
            let path = route.strip_prefix("POST ").unwrap_or(route);
            if !(path.starts_with("/orchestrator/standalone/") || asset_type(route).is_some())
                || route.contains('?')
                || path.contains('*') && !(path.ends_with("/*") && path.matches('*').count() == 1)
                || path == "/orchestrator/standalone/native/status"
                || method.is_empty()
                || next
                    .routes
                    .insert(route.clone(), (p.id.clone(), method.clone()))
                    .is_some()
            {
                return Err(format!("Invalid or duplicate route {route}"));
            }
        }
        // Cordis resolves required services, including providers registered later in this group.
        // A candidate runtime keeps a multi-plugin release invisible until every declaration has activated.
        let old = previous.plugins.get(&p.id).and_then(|spec| {
            let lease = previous.worker(&p.id).ok()?;
            (lease.running() && spec.requires == p.requires).then(|| (spec, Arc::clone(&lease)))
        });
        let seed = match old {
            Some((spec, worker)) => {
                if spec != &p {
                    replacements.push(Arc::new(ProcessPlugin::new(&p, base, state, None)));
                }
                ProcessPlugin::new(spec, base, state, Some(worker))
            }
            None => ProcessPlugin::new(&p, base, state, None),
        };
        runtime.mount(Arc::new(seed))?;
        next.plugins.insert(p.id.clone(), p);
    }
    if let Some(bad) = runtime
        .diagnostics()
        .into_iter()
        .find(|d| d.state != State::Active)
    {
        return Err(format!("{}: {:?}", bad.manifest.id, bad.state));
    }
    let mut updates = Updates::default();
    for plugin in replacements {
        updates.stage(&mut runtime, plugin, Policy::Live)?;
    }
    next.runtime = Arc::new(runtime);
    Ok(next)
}

fn switch_topology(live: &Shared, next: Topology, retiring: &mut Vec<WorkerLease>) {
    let mut active = live.write().unwrap();
    for (id, spec) in &active.plugins {
        if !spec.lifecycle {
            continue;
        }
        if let Ok(old) = active.worker(id) {
            if !next.worker(id).is_ok_and(|new| Arc::ptr_eq(&old, &new)) {
                retiring.push(old);
            }
        }
    }
    *active = next;
}

fn drain_background(retiring: &mut Vec<WorkerLease>) {
    retiring.retain(|worker| {
        worker.running()
            && worker
                .call("lifecycle.drain", json!({}))
                .map(|reply| reply["idle"].as_bool() == Some(false))
                .unwrap_or(false)
    });
}
fn asset_type(path: &str) -> Option<&'static str> {
    match path {
        "/" => Some("text/html; charset=utf-8"),
        "/runtime.js" => Some("text/javascript; charset=utf-8"),
        "/runtime.css" => Some("text/css; charset=utf-8"),
        _ => None,
    }
}
fn respond(req: Request, code: u16, mime: &str, body: String) {
    respond_with_link(req, code, mime, body, None);
}
fn respond_with_link(req: Request, code: u16, mime: &str, body: String, link: Option<&str>) {
    let mut response = Response::from_string(body)
        .with_status_code(code)
        .with_header(Header::from_bytes("Content-Type", mime).unwrap())
        .with_header(Header::from_bytes("X-Content-Type-Options", "nosniff").unwrap())
        .with_header(Header::from_bytes("Cross-Origin-Resource-Policy", "same-origin").unwrap())
        .with_header(Header::from_bytes("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'").unwrap())
        .with_header(Header::from_bytes("Cache-Control", "no-store").unwrap());
    if let Some(next) = link.filter(|s| {
        s.starts_with("/orchestrator/standalone/conversations/")
            && !s.contains(['\r', '\n', '<', '>'])
    }) {
        if let Ok(header) = Header::from_bytes("Link", format!("<{next}>; rel=\"next\"")) {
            response.add_header(header);
        }
    }
    let _ = req.respond(response);
}
fn send(req: Request, code: u16, data: Value) {
    respond(
        req,
        code,
        "application/json; charset=utf-8",
        data.to_string(),
    );
}
fn serve(mut req: Request, topology: &Shared, err: &ErrorState, port: u16) {
    let path = req.url().split('?').next().unwrap_or("");
    let asset = if req.method() == &Method::Get {
        asset_type(path)
    } else {
        None
    };
    let host = req
        .headers()
        .iter()
        .find(|h| h.field.equiv("Host"))
        .map(|h| h.value.as_str())
        .unwrap_or("");
    if ![format!("127.0.0.1:{port}"), format!("localhost:{port}")]
        .iter()
        .any(|h| h == host)
        || req.headers().iter().any(|h| {
            h.field.equiv("X-Forwarded-For")
                || h.field.equiv("X-Forwarded-Host")
                || h.field.equiv("Forwarded")
        })
        || (asset.is_none()
            && !req
                .headers()
                .iter()
                .any(|h| h.field.equiv("x-orchestrator-request") && h.value.as_str() == "1"))
        || req
            .headers()
            .iter()
            .any(|h| h.field.equiv("Origin") && h.value.as_str() != format!("http://{host}"))
    {
        return send(req, 403, json!({"error":"Loopback client required"}));
    }
    if req.method() != &Method::Get && req.method() != &Method::Post {
        return send(req, 405, json!({"error":"Method not supported"}));
    }
    let (path, query) = req.url().split_once('?').unwrap_or((req.url(), ""));
    let top = topology.read().unwrap();
    let post = req.method() == &Method::Post;
    if !post && path == "/orchestrator/standalone/native/status" {
        let data = top.status(err);
        drop(top);
        return send(req, 200, data);
    }
    let route = if post {
        format!("POST {path}")
    } else {
        path.to_owned()
    };
    let matched = top.routes.get_key_value(&route).or_else(|| {
        route
            .match_indices('/')
            .rev()
            .find_map(|(i, _)| top.routes.get_key_value(&format!("{}*", &route[..=i])))
    });
    let Some((pattern, (id, method))) = matched else {
        return send(req, 404, json!({"error":"Unknown route"}));
    };
    let catalog = id == "conversations.reader" && method == "conversations.read" && !post;
    let Ok(worker) = top.worker(id) else {
        return send(req, 503, json!({"error":"Plugin unavailable"}));
    };
    let method = method.clone();
    let limit = *top.plugins[id].body_limits.get(pattern).unwrap_or(&32_768);
    let mut params = json!({"query":query,"path":path});
    if catalog {
        params["local"] = json!(true);
        if let Some(header) = req
            .headers()
            .iter()
            .find(|h| h.field.equiv("Authorization"))
        {
            params["authorization"] = json!(header.value.as_str());
        }
    }
    drop(top);
    if post {
        let mut bytes = Vec::new();
        if req
            .as_reader()
            .take(limit as u64 + 1)
            .read_to_end(&mut bytes)
            .is_err()
        {
            return send(req, 400, json!({"error":"Invalid body"}));
        }
        if bytes.len() > limit {
            return send(req, 413, json!({"error":"Body too large"}));
        }
        match serde_json::from_slice(&bytes) {
            Ok(v) => params["body"] = v,
            Err(_) => return send(req, 400, json!({"error":"Invalid JSON"})),
        }
    }
    match worker.request(&method, params) {
        Ok((200, v)) if catalog && v["format"] == "markdown" => {
            respond_with_link(
                req,
                200,
                "text/markdown; charset=utf-8",
                v["body"].as_str().unwrap_or("").to_owned(),
                v["next"].as_str(),
            );
        }
        Ok((200, v)) if catalog => send(req, 200, v["body"].clone()),
        Ok((200, Value::String(content))) if asset.is_some() => {
            respond(req, 200, asset.unwrap(), content)
        }
        Ok((status, v)) => send(req, status, v),
        Err(e) => send(req, 503, json!({"error":e})),
    }
}
fn run() -> Result<(), String> {
    let args: Vec<_> = env::args().skip(1).collect();
    if args.len() == 3 && args[0] == "native-worker" {
        return adapter::run(Path::new(&args[1]), &args[2]);
    }
    let supervised = args.len() == 4 && args[3] == "--parent-stdin";
    if args.len() != 3 && !supervised {
        return Err(
            "Usage: rharness-kernel <profile.json> <existing-state-dir> <loopback-port> [--parent-stdin]".into(),
        );
    }
    let file = fs::canonicalize(&args[0]).map_err(|e| e.to_string())?;
    let base = file
        .parent()
        .ok_or("Profile needs a parent directory")?
        .to_path_buf();
    let state = fs::canonicalize(&args[1]).map_err(|e| e.to_string())?;
    let ipc = args[2] == "--stdio" && !supervised;
    let port: u16 = if ipc {
        0
    } else {
        args[2].parse().map_err(|_| "Invalid port")?
    };
    let mut last = fs::read(&file).map_err(|e| e.to_string())?;
    let mut backup_name = file.as_os_str().to_owned();
    backup_name.push(".last-good");
    let backup = PathBuf::from(backup_name);
    let activate = |contents: &[u8]| assemble(contents, &base, &state, &Topology::default());
    let (initial, mut active, diagnostic) = match activate(&last) {
        Ok(initial) => {
            remember(&file, &backup, &last)?;
            (initial, last.clone(), None)
        }
        Err(failure) => {
            let saved = fs::read(&backup).map_err(|_| failure.clone())?;
            let previous =
                activate(&saved).map_err(|old| format!("{failure}; previous profile: {old}"))?;
            (
                previous,
                saved,
                Some(ReloadFailure::for_profile(&last, failure)),
            )
        }
    };
    let topology = Arc::new(RwLock::new(initial));
    let error = Arc::new(RwLock::new(diagnostic));
    let socket = if ipc {
        None
    } else {
        let listener = Arc::new(Server::http(("127.0.0.1", port)).map_err(|e| e.to_string())?);
        let actual = listener.server_addr().to_ip().ok_or("Expected TCP")?.port();
        println!("http://127.0.0.1:{actual}");
        Some((listener, actual))
    };
    let (t, e) = (topology.clone(), error.clone());
    let stopping = Arc::new(AtomicBool::new(false));
    if supervised {
        let stop = stopping.clone();
        thread::spawn(move || {
            let mut input = std::io::stdin().lock();
            let mut byte = [0; 1];
            while matches!(input.read(&mut byte), Ok(1)) {}
            stop.store(true, Ordering::Release);
        });
    }
    let reload_stop = stopping.clone();
    let reload = thread::spawn(move || {
        let mut recovery_delay = Duration::from_secs(1);
        let mut next_recovery = Instant::now();
        let mut next_tick = Instant::now();
        let mut retiring = Vec::new();
        while !reload_stop.load(Ordering::Acquire) {
            thread::sleep(Duration::from_millis(500));
            drain_background(&mut retiring);
            let previous = t.read().unwrap().clone();
            if let Ok(bytes) = fs::read(&file) {
                if bytes != last {
                    last = bytes;
                    match assemble(&last, &base, &state, &previous).and_then(|next| {
                        remember(&file, &backup, &last)?;
                        Ok(next)
                    }) {
                        Ok(next) => {
                            switch_topology(&t, next, &mut retiring);
                            next_tick = Instant::now();
                            *e.write().unwrap() = None;
                            active.clone_from(&last);
                            recovery_delay = Duration::from_secs(1);
                            continue;
                        }
                        Err(failure) => {
                            *e.write().unwrap() = Some(ReloadFailure::for_profile(&last, failure))
                        }
                    }
                }
            }
            if Instant::now() >= next_recovery
                && previous
                    .plugins
                    .keys()
                    .any(|id| !previous.worker(id).is_ok_and(|w| w.running()))
            {
                match assemble(&active, &base, &state, &previous) {
                    Ok(next) => {
                        switch_topology(&t, next, &mut retiring);
                        next_tick = Instant::now();
                        if active == last {
                            *e.write().unwrap() = None;
                        }
                    }
                    Err(failure) => {
                        *e.write().unwrap() = Some(ReloadFailure::for_profile(&active, failure))
                    }
                }
                next_recovery = Instant::now() + recovery_delay;
                recovery_delay = (2 * recovery_delay).min(Duration::from_secs(30));
            } else if Instant::now() >= next_recovery {
                recovery_delay = Duration::from_secs(1);
            }
            if Instant::now() >= next_tick {
                // Only a published graph may start background work.
                let active = t.read().unwrap().clone();
                for p in active.plugins.values().filter(|p| p.lifecycle) {
                    if let Err(reason) = active
                        .worker(&p.id)
                        .and_then(|w| w.call("lifecycle.tick", json!({})))
                    {
                        eprintln!("{}: background tick failed: {reason}", p.id);
                    }
                }
                next_tick = Instant::now() + Duration::from_secs(3);
            }
        }
        switch_topology(&t, Topology::default(), &mut retiring);
        while !retiring.is_empty() {
            drain_background(&mut retiring);
            if !retiring.is_empty() {
                thread::sleep(Duration::from_millis(200));
            }
        }
    });
    let serving = if let Some((listener, actual)) = socket {
        thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| {
                    while !stopping.load(Ordering::Acquire) {
                        if let Ok(Some(req)) = listener.recv_timeout(Duration::from_millis(200)) {
                            serve(req, &topology, &error, actual);
                        }
                    }
                });
            }
        });
        Ok(())
    } else {
        let result = gateway::serve(&topology, &error);
        stopping.store(true, Ordering::Release);
        result
    };
    reload.join().map_err(|_| "Profile watcher failed")?;
    serving
}
fn main() {
    if let Err(err) = run() {
        eprintln!("{err}");
        std::process::exit(1);
    }
}
