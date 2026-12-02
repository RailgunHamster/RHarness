use crate::worker::{frame, LIMIT};
use rh_cordis::{BytesService, Plugin, Runtime, State, VersionReq};
use rh_cordis_native::NativePlugin;
use std::io::{BufRead, Write};
use std::path::Path;
use std::sync::Arc;

// Keep a native-library crash inside its own worker. Cordis owns ABI negotiation and module lifetime.
pub fn run(path: &Path, id: &str) -> Result<(), String> {
    let plugin = unsafe { NativePlugin::load(path) }?;
    if plugin.manifest().id != id {
        return Err("Native plugin identity differs from its profile".into());
    }
    let mut runtime = Runtime::default();
    match runtime.mount(Arc::new(plugin))? {
        State::Active => (),
        state => return Err(format!("Native plugin did not activate: {state:?}")),
    }
    let service = runtime.client().bind(id, VersionReq::STAR);
    let mut input = std::io::stdin().lock();
    let mut output = std::io::stdout().lock();
    while !input.fill_buf().map_err(|e| e.to_string())?.is_empty() {
        let request = frame(&mut input)?;
        let result = service.with::<BytesService, _>(|provider| provider.call(&request))?;
        if result.len() > LIMIT || result.contains(&b'\n') {
            return Err("Invalid plugin response frame".into());
        }
        output
            .write_all(&result)
            .and_then(|_| output.write_all(b"\n"))
            .and_then(|_| output.flush())
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}
