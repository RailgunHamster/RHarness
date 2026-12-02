use rh_cordis_abi::{HandoverV2, HostV2, PluginV2, Slice, Write, ABI_V2};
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
const MANIFEST: &[u8] = br#"{"id":"assistant.events","version":"1.0.0","provides":[{"id":"assistant.events","version":"1.0.0"}]}"#;

unsafe extern "C" fn start(
    _: *mut c_void,
    host: *const HostV2,
    instance: *mut *mut c_void,
    handover: *mut HandoverV2,
) -> i32 {
    if host.is_null()
        || handover.is_null()
        || instance.is_null()
        || unsafe { (*host).abi_version } != ABI_V2
    {
        return -1;
    }
    unsafe {
        *instance = std::ptr::null_mut();
        *handover = HandoverV2::default();
    }
    0
}
unsafe extern "C" fn stop(_: *mut c_void) {}
unsafe extern "C" fn invoke(
    _: *mut c_void,
    service: Slice,
    input: Slice,
    write: Write,
    out: *mut c_void,
) -> i32 {
    if service.ptr.is_null()
        || service.len != b"assistant.events".len()
        || input.ptr.is_null()
        || input.len > 2 * 1024 * 1024
    {
        return -1;
    }
    std::panic::catch_unwind(|| {
        if unsafe { std::slice::from_raw_parts(service.ptr, service.len) } != b"assistant.events" {
            return -1;
        }
        let reply = match call(unsafe { std::slice::from_raw_parts(input.ptr, input.len) }) {
            Ok(v) => json!({"result":v}),
            Err(e) => json!({"error":e}),
        }
        .to_string();
        unsafe { write(out, Slice::new(reply.as_bytes())) }
    })
    .unwrap_or(-1)
}

struct Descriptor(PluginV2);
// The descriptor only contains immutable static data and stateless C callbacks.
unsafe impl Sync for Descriptor {}
static DESCRIPTOR: Descriptor = Descriptor(PluginV2 {
    abi_version: ABI_V2,
    struct_size: std::mem::size_of::<PluginV2>() as u32,
    manifest: Slice {
        ptr: MANIFEST.as_ptr(),
        len: MANIFEST.len(),
    },
    user: std::ptr::null_mut(),
    start: Some(start),
    call: Some(invoke),
    stop: Some(stop),
    release: None,
});
#[no_mangle]
pub extern "C" fn cordis_plugin_v2() -> *const PluginV2 {
    &DESCRIPTOR.0
}
