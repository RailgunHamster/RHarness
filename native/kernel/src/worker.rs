use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::Duration;

pub const LIMIT: usize = 2 * 1024 * 1024;
type Result<T> = std::result::Result<T, String>;
type Job = (Value, mpsc::Sender<()>, mpsc::Sender<Result<Value>>);

pub fn frame(reader: &mut impl BufRead) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    reader
        .take(LIMIT as u64 + 1)
        .read_until(b'\n', &mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() > LIMIT || bytes.pop() != Some(b'\n') {
        return Err("Invalid or oversized plugin frame".into());
    }
    Ok(bytes)
}

pub struct Worker {
    jobs: mpsc::SyncSender<Job>,
    process: Arc<Mutex<Child>>,
    connected: Arc<AtomicBool>,
}
impl Worker {
    pub fn start(program: &Path, args: &[String], cwd: &Path, state: &Path) -> Result<Self> {
        let mut child = Command::new(program)
            .args(args)
            .current_dir(cwd)
            .env("RHARNESS_STATE_DIR", state)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .map_err(|e| e.to_string())?;
        let mut input = child.stdin.take().ok_or("No worker input")?;
        let mut output = BufReader::new(child.stdout.take().ok_or("No worker output")?);
        let process = Arc::new(Mutex::new(child));
        let (jobs, recv) = mpsc::sync_channel::<Job>(32);
        let connected = Arc::new(AtomicBool::new(true));
        let worker_connected = connected.clone();
        thread::spawn(move || {
            for (request, started, tx) in recv {
                if started.send(()).is_err() {
                    continue;
                }
                let response = (|| -> Result<Value> {
                    serde_json::to_writer(&mut input, &request).map_err(|e| e.to_string())?;
                    input
                        .write_all(b"\n")
                        .and_then(|_| input.flush())
                        .map_err(|e| e.to_string())?;
                    serde_json::from_slice(&frame(&mut output)?).map_err(|e| e.to_string())
                })();
                let broken = response.is_err();
                let _ = tx.send(response);
                if broken {
                    break;
                }
            }
            worker_connected.store(false, Ordering::Release);
        });
        Ok(Self {
            jobs,
            process,
            connected,
        })
    }
    pub fn call(&self, method: &str, args: Value) -> Result<Value> {
        let (status, value) = self.request(method, args)?;
        if status == 200 {
            return Ok(value);
        }
        Err(value["error"]
            .as_str()
            .unwrap_or("Plugin unavailable")
            .to_owned())
    }
    pub fn request(&self, method: &str, args: Value) -> Result<(u16, Value)> {
        let (tx, rx) = mpsc::channel();
        let (start, ready) = mpsc::channel();
        self.jobs
            .try_send((json!({"method":method,"params":args}), start, tx))
            .map_err(|e| e.to_string())?;
        ready
            .recv_timeout(Duration::from_secs(12))
            .map_err(|_| "Plugin busy or disconnected")?;
        let reply = match rx.recv_timeout(Duration::from_secs(12)) {
            Ok(v) => v?,
            Err(_) => {
                if let Ok(mut p) = self.process.lock() {
                    let _ = p.kill();
                }
                return Err("Plugin timed out or disconnected".into());
            }
        };
        if let Some(e) = reply.get("error") {
            let status = match e["status"].as_u64() {
                Some(n @ (400 | 401 | 403 | 404 | 405 | 409 | 422 | 429)) => n as u16,
                _ => 503,
            };
            return Ok((
                status,
                json!({"error":e.as_str().or_else(||e["message"].as_str()).unwrap_or("Plugin unavailable")}),
            ));
        }
        reply
            .get("result")
            .cloned()
            .map(|v| (200, v))
            .ok_or_else(|| "Missing plugin result".into())
    }
    pub fn running(&self) -> bool {
        self.connected.load(Ordering::Acquire)
            && self
                .process
                .lock()
                .ok()
                .and_then(|mut p| p.try_wait().ok())
                .is_some_and(|exit| exit.is_none())
    }
    pub fn pid(&self) -> Option<u32> {
        self.process.lock().ok().map(|p| p.id())
    }
}
impl Drop for Worker {
    fn drop(&mut self) {
        if let Ok(mut p) = self.process.lock() {
            let _ = p.kill();
            let _ = p.wait();
        }
    }
}
