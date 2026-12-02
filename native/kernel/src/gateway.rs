use super::Shared;
use serde_json::{json, Value};
use std::io::{BufRead, Write};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;

// The operator gateway owns this anonymous pipe. Only methods exported in the active profile can be dispatched.
fn invoke(
    topology: &Shared,
    profile_error: &super::ErrorState,
    request: &Value,
) -> Result<Value, (u16, String)> {
    let graph = topology.read().unwrap();
    if request["method"] == "gateway.status" {
        return Ok(graph.status(profile_error));
    }
    let plugin = request["plugin"].as_str().unwrap_or("");
    let method = request["method"].as_str().unwrap_or("");
    let declaration = graph
        .plugins
        .get(plugin)
        .ok_or_else(|| (404, "Unknown plugin".into()))?;
    if !declaration.routes.values().any(|name| name == method)
        && !declaration.private_methods.contains(method)
    {
        return Err((404, "Method is not exported".into()));
    }
    let endpoint = graph.endpoint(plugin).map_err(|e| (503, e))?;
    drop(graph);
    let (status, value) = endpoint
        .with(|worker| worker.request(method, request["params"].clone()))
        .map_err(|e| (503, e))?;
    if status == 200 {
        Ok(value)
    } else {
        Err((
            status,
            value["error"]
                .as_str()
                .unwrap_or("Plugin unavailable")
                .into(),
        ))
    }
}

pub(super) fn serve(topology: &Shared, error: &super::ErrorState) -> Result<(), String> {
    let (sender, receiver) = mpsc::sync_channel::<Value>(32);
    let receiver = Arc::new(Mutex::new(receiver));
    thread::scope(|scope| {
        for _ in 0..4 {
            let receiver = receiver.clone();
            scope.spawn(move || loop {
                let received = receiver.lock().unwrap().recv();
                let Ok(request) = received else { break };
                let id = &request["id"];
                let reply = match invoke(topology, error, &request) {
                    Ok(result) => json!({"id":id,"result":result}),
                    Err((status, message)) => {
                        json!({"id":id,"error":{"status":status,"message":message}})
                    }
                };
                let mut out = std::io::stdout().lock();
                if serde_json::to_writer(&mut out, &reply).is_err()
                    || out.write_all(b"\n").and_then(|_| out.flush()).is_err()
                {
                    break;
                }
            });
        }
        let mut input = std::io::stdin().lock();
        let read = (|| {
            while !input.fill_buf().map_err(|e| e.to_string())?.is_empty() {
                let frame = super::worker::frame(&mut input)?;
                let request: Value =
                    serde_json::from_slice(&frame).map_err(|_| "Invalid gateway request")?;
                if request["id"].as_u64().is_none() {
                    return Err("Missing gateway request ID".into());
                }
                sender.send(request).map_err(|_| "Gateway stopped")?;
            }
            Ok(())
        })();
        drop(sender);
        read
    })
}
