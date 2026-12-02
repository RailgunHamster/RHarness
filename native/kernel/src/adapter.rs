use crate::worker::{frame, LIMIT};
use libloading::{Library, Symbol};
use std::ffi::c_void;
use std::io::{BufRead, Write};
use std::path::Path;

type Sink = unsafe extern "C" fn(*mut c_void, *const u8, usize) -> i32;
type Call = unsafe extern "C" fn(*const u8, usize, *mut c_void, Sink) -> i32;

unsafe extern "C" fn reply(state: *mut c_void, bytes: *const u8, len: usize) -> i32 {
    if state.is_null() || bytes.is_null() || len == 0 || len > LIMIT {
        return -1;
    }
    // The host supplies this pointer for one synchronous call. It never crosses processes.
    let output = &mut *state.cast::<Vec<u8>>();
    if !output.is_empty() {
        return -1;
    }
    output.extend_from_slice(std::slice::from_raw_parts(bytes, len));
    0
}
pub fn run(path: &Path) -> Result<(), String> {
    // Load only the file explicitly named by the operator profile, inside this worker process.
    let lib = unsafe { Library::new(path) }.map_err(|e| e.to_string())?;
    let version: Symbol<unsafe extern "C" fn() -> u32> =
        unsafe { lib.get(b"rh_plugin_version\0") }.map_err(|e| e.to_string())?;
    if unsafe { version() } != 1 {
        return Err("Unsupported native ABI".into());
    }
    let call: Symbol<Call> = unsafe { lib.get(b"rh_plugin_call\0") }.map_err(|e| e.to_string())?;
    let mut input = std::io::stdin().lock();
    let mut output = std::io::stdout().lock();
    while !input.fill_buf().map_err(|e| e.to_string())?.is_empty() {
        let request = frame(&mut input)?;
        let mut result = Vec::<u8>::new();
        let status = unsafe {
            call(
                request.as_ptr(),
                request.len(),
                (&mut result as *mut Vec<u8>).cast(),
                reply,
            )
        };
        if status != 0 || result.is_empty() {
            return Err("Native plugin returned an invalid response".into());
        }
        // Normalize JSON before writing one transport frame (plugins may emit pretty JSON).
        let value: serde_json::Value =
            serde_json::from_slice(&result).map_err(|e| e.to_string())?;
        serde_json::to_writer(&mut output, &value).map_err(|e| e.to_string())?;
        output
            .write_all(b"\n")
            .and_then(|_| output.flush())
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}
