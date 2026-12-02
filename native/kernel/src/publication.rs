use super::{Shared, Topology, Worker};
use rh_cordis::{
    Binding, Client, Context, Manifest, Offer, Plugin, Result, Runtime, State, Version, VersionReq,
    PROVIDER_SWITCHING,
};
use rh_cordis_hot::{Policy, Updates};
use std::collections::BTreeSet;
use std::sync::Arc;

/// The route and the bound provider must come from the same published profile.
/// A request that crossed a group change is rejected before invoking the worker.
pub(super) struct Endpoint {
    binding: Binding,
    expected: Arc<Worker>,
}
impl Endpoint {
    pub(super) fn new(client: &Client, id: &str, expected: Arc<Worker>) -> Self {
        Self {
            binding: client.bind(id, VersionReq::STAR),
            expected,
        }
    }
    pub(super) fn with<R>(&self, call: impl FnOnce(&Worker) -> Result<R>) -> Result<R> {
        self.binding.with::<Arc<Worker>, _>(|active| {
            if !Arc::ptr_eq(active, &self.expected) {
                return Err(PROVIDER_SWITCHING.into());
            }
            call(active)
        })
    }
}

// Assembly has validated the whole group's dependencies. These stable slots admit
// calls across successive profiles, including calls on a slot shared by many revisions.
struct Provider(Manifest, Arc<Worker>);
impl Plugin for Provider {
    fn manifest(&self) -> &Manifest {
        &self.0
    }
    fn activate(&self, ctx: &mut Context<'_>) -> Result<()> {
        ctx.provide(&self.0.id, self.1.clone())
    }
}
fn install(runtime: &mut Runtime, id: &str, worker: Option<Arc<Worker>>) -> Result<()> {
    let Some(worker) = worker else {
        return runtime.unmount(id);
    };
    let protocol = Version::new(1, 0, 0);
    let mut manifest = Manifest::new(id, protocol.clone());
    manifest.provides.push(Offer {
        id: id.into(),
        version: protocol,
        multi: false,
    });
    let provider = Arc::new(Provider(manifest, worker));
    if runtime.state(id).is_some() {
        Updates::default().stage(runtime, id, provider, Policy::Live)
    } else {
        match runtime.mount(provider)? {
            State::Active => Ok(()),
            other => {
                runtime.unmount(id)?;
                Err(format!("{id}: {other:?}"))
            }
        }
    }
}

pub(super) fn publish(
    runtime: &mut Runtime,
    live: &Shared,
    mut next: Topology,
    retiring: &mut Vec<Arc<Worker>>,
    persist: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let previous = live.read().unwrap().clone();
    let mut changed = Vec::new();
    let ids: BTreeSet<_> = previous.plugins.keys().chain(next.plugins.keys()).collect();
    for id in ids {
        let old = previous
            .plugins
            .get(id)
            .map(|_| previous.worker(id))
            .transpose()?;
        let new = next.plugins.get(id).map(|_| next.worker(id)).transpose()?;
        if !old
            .as_ref()
            .zip(new.as_ref())
            .is_some_and(|(a, b)| Arc::ptr_eq(a, b))
        {
            changed.push((id.clone(), old, new));
        }
    }
    let mut installed = 0;
    let result = (|| {
        for (id, _, new) in &changed {
            install(runtime, id, new.clone())?;
            installed += 1;
        }
        persist()
    })();
    if let Err(error) = result {
        for (id, old, _) in changed[..installed].iter().rev() {
            install(runtime, id, old.clone()).map_err(|e| format!("{error}; restore {id}: {e}"))?;
        }
        return Err(error);
    }
    next.dispatch = runtime.client();
    *live.write().unwrap() = next;
    for (id, old, _) in changed {
        if previous.plugins.get(&id).is_some_and(|p| p.lifecycle) {
            retiring.extend(old);
        }
    }
    Ok(())
}
