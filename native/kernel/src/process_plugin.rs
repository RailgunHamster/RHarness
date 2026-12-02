use super::{Plugin, Worker};
use rh_cordis::{Context, Manifest, Need, Offer, Result, Version, VersionReq};
use serde_json::json;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Adapts a product worker's stdio protocol to a service owned by RH Cordis.
pub(super) struct ProcessPlugin {
    manifest: Manifest,
    spec: Plugin,
    base: PathBuf,
    state: PathBuf,
    reusable: Option<Arc<Worker>>,
}

impl ProcessPlugin {
    pub(super) fn new(
        spec: &Plugin,
        base: &Path,
        state: &Path,
        reusable: Option<Arc<Worker>>,
    ) -> Self {
        let protocol = Version::new(1, 0, 0);
        let mut manifest = Manifest::new(
            &spec.id,
            Version::parse(&spec.revision).unwrap_or_else(|_| protocol.clone()),
        );
        manifest.provides.push(Offer {
            id: spec.id.clone(),
            version: protocol,
            multi: false,
        });
        manifest.requires = spec
            .requires
            .iter()
            .map(|id| Need {
                id: id.clone(),
                version: VersionReq::STAR,
                optional: false,
            })
            .collect();
        Self {
            manifest,
            spec: spec.clone(),
            base: base.to_owned(),
            state: state.to_owned(),
            reusable,
        }
    }

    fn start(&self) -> Result<Arc<Worker>> {
        let p = &self.spec;
        let path = self
            .base
            .join(&p.program)
            .canonicalize()
            .map_err(|e| format!("{}: {e}", p.id))?;
        let (program, args) = if p.native {
            if !p.args.is_empty() {
                return Err("Native modules take no process arguments".into());
            }
            (
                std::env::current_exe().map_err(|e| e.to_string())?,
                vec![
                    "native-worker".into(),
                    path.to_string_lossy().into_owned(),
                    p.id.clone(),
                ],
            )
        } else {
            (path, p.args.clone())
        };
        let worker = Worker::start(&program, &args, &self.base, &self.state)?;
        let meta = worker.call("describe", json!({}))?;
        let methods: BTreeSet<_> = meta["methods"]
            .as_array()
            .ok_or("No declared methods")?
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        let mut exported = p.routes.values().chain(p.private_methods.iter());
        if meta["protocol"] != 1
            || meta["id"] != p.id
            || exported.any(|m| m.starts_with("lifecycle.") || !methods.contains(m.as_str()))
            || p.lifecycle
                && !["lifecycle.tick", "lifecycle.drain"]
                    .iter()
                    .all(|m| methods.contains(m))
        {
            return Err(format!("{}: incompatible plugin contract", p.id));
        }
        Ok(Arc::new(worker))
    }
}

impl rh_cordis::Plugin for ProcessPlugin {
    fn manifest(&self) -> &Manifest {
        &self.manifest
    }
    fn activate(&self, ctx: &mut Context<'_>) -> Result<()> {
        let worker = match &self.reusable {
            Some(worker) => worker.clone(),
            None => self.start()?,
        };
        ctx.provide(&self.spec.id, worker)
    }
}
