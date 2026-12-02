use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use std::ffi::c_void;
use std::path::PathBuf;

fn call(input: &[u8]) -> Result<Value, String> {
    let request: Value = serde_json::from_slice(input).map_err(|e| e.to_string())?;
    match request["method"].as_str() {
        Some("describe") => {
            Ok(json!({"id":"assistant.events","protocol":1,"methods":["events.recent"]}))
        }
        Some("events.recent") => {
            let root =
                std::env::var_os("RHARNESS_STATE_DIR").ok_or("Missing node state directory")?;
            let file = PathBuf::from(root).join("assistant-events.sqlite");
            let mut items = Vec::<Value>::new();
            if file.try_exists().map_err(|e| e.to_string())? {
                let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)
                    .map_err(|e| e.to_string())?;
                let mut q = db
                    .prepare("SELECT data FROM events ORDER BY at DESC,id LIMIT 50")
                    .map_err(|e| e.to_string())?;
                let rows = q
                    .query_map([], |r| r.get::<_, String>(0))
                    .map_err(|e| e.to_string())?;
                for r in rows {
                    let row = r.map_err(|e| e.to_string())?;
                    items.push(serde_json::from_str(&row).map_err(|e| e.to_string())?);
                }
            }
            Ok(json!({"items":items}))
        }
        _ => Err("Unknown method".into()),
    }
}
#[no_mangle]
pub extern "C" fn rh_plugin_version() -> u32 {
    1
}

/// # Safety
/// The host provides an immutable input slice for the duration of this synchronous call
/// and a valid callback and context as specified in contracts/plugin.h.
#[no_mangle]
pub unsafe extern "C" fn rh_plugin_call(
    data: *const u8,
    size: usize,
    ctx: *mut c_void,
    write: unsafe extern "C" fn(*mut c_void, *const u8, usize) -> i32,
) -> i32 {
    if data.is_null() || size > 2 * 1024 * 1024 {
        return -1;
    }
    std::panic::catch_unwind(|| {
        let reply = match call(std::slice::from_raw_parts(data, size)) {
            Ok(v) => json!({"result":v}),
            Err(e) => json!({"error":e}),
        }
        .to_string();
        write(ctx, reply.as_ptr(), reply.len())
    })
    .unwrap_or(-1)
}
