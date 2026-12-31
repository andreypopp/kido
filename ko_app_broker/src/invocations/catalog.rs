use std::{
    collections::BTreeMap,
    ops::Bound::{Excluded, Unbounded},
};

use ko_wire::protocol::{
    json,
    tools::{
        ToolName,
        invoke::{Contract, Definitions, LocalName, Operation},
    },
};

use super::{Error, Peer, Router};

const MAX_TOOLS: usize = 64;
pub(crate) const MAX_NAMES_BYTES: usize = 4096;
const MAX_DEFINITION_BYTES: usize = 1024 * 1024;
const MAX_CONTRACT_BYTES: usize = 16 * 1024 * 1024;

/// A refused registration, with a text if the kind of the error says too little.
pub(crate) type Refusal = (Error, Option<String>);

fn busy(limit: &str) -> Refusal {
    (Error::Busy, Some(limit.to_owned()))
}

#[derive(Debug)]
struct Registration {
    name: LocalName,
    definition_bytes: usize,
    contract_bytes: usize,
}

#[derive(Debug)]
pub(crate) struct RegistrationBatch<P> {
    peer: P,
    additions: Vec<(ToolName, Registration)>,
}

#[derive(Debug)]
pub(super) struct Providers<P> {
    replicas: BTreeMap<P, Registration>,
    pub(super) last: Option<P>,
}

#[derive(Debug)]
pub(super) struct Catalog<P>(BTreeMap<String, Providers<P>>);

impl<P: Copy + Ord> Catalog<P> {
    pub(super) fn new() -> Self {
        Self(BTreeMap::new())
    }

    pub(super) fn choose(
        &mut self,
        name: &ToolName,
        peers: &BTreeMap<P, Peer>,
        has_capacity: impl Fn(P) -> bool,
    ) -> Result<(&mut Providers<P>, P, LocalName), Error> {
        let providers = self.0.get_mut(name.as_ref()).ok_or(Error::Unavailable)?;
        let mut any_ready = false;
        let eligible = |(&peer, registration): (&P, &Registration)| {
            peers.get(&peer).filter(|peer| peer.ready)?;
            any_ready = true;
            has_capacity(peer).then(|| (peer, registration.name.clone()))
        };
        let provider = if let Some(last) = providers.last {
            providers
                .replicas
                .range((Excluded(last), Unbounded))
                .chain(providers.replicas.range(..=last))
                .find_map(eligible)
        } else {
            providers.replicas.iter().find_map(eligible)
        };
        let (peer, name) = provider.ok_or(if any_ready {
            Error::Busy
        } else {
            Error::Unavailable
        })?;
        Ok((providers, peer, name))
    }

    pub(super) fn retire(&mut self, peer: P) {
        self.0.retain(|_, providers| {
            providers.replicas.remove(&peer);
            !providers.replicas.is_empty()
        });
    }
}

impl<P: Copy + Ord, T: Copy + Ord> Router<P, T> {
    pub(crate) fn reserve_registration(
        &self,
        peer: P,
        tools: &Definitions,
    ) -> Result<RegistrationBatch<P>, Refusal> {
        let actor = &self
            .peers
            .get(&peer)
            .filter(|peer| !peer.ready)
            .ok_or((Error::Refused, None))?
            .actor;
        let mut names = self.names(peer).map_err(|error| (error, None))?;
        if names.len().saturating_add(tools.as_ref().len()) > MAX_TOOLS {
            return Err(busy("A service can have at most 64 tools."));
        }
        let mut definition_bytes = json(&Operation::Register {
            tools: tools.clone(),
        })
        .len();
        let mut contract_bytes = 0usize;
        for providers in self.catalog.0.values() {
            for (&owner, registration) in &providers.replicas {
                contract_bytes = contract_bytes.saturating_add(registration.contract_bytes);
                if owner == peer {
                    definition_bytes = definition_bytes
                        .saturating_add(registration.definition_bytes)
                        .saturating_add(1);
                }
            }
        }
        if definition_bytes > MAX_DEFINITION_BYTES {
            return Err(busy(
                "The tool definitions of the service are larger than 1 MiB.",
            ));
        }
        let mut additions = Vec::new();
        for definition in tools.as_ref() {
            let full = format!("{}.{}", actor.name.as_ref(), definition.name.as_ref());
            if self
                .catalog
                .0
                .get(&full)
                .is_some_and(|providers| providers.replicas.contains_key(&peer))
            {
                let text = format!("Tool \"{full}\" is registered already.");
                return Err((Error::Conflict, Some(text)));
            }
            let name = ToolName::try_from(full.clone()).map_err(|_| (Error::Invalid, None))?;
            let bytes = json(&Contract {
                name: name.clone(),
                description: definition.description.clone(),
                input: definition.input.clone(),
                output: definition.output.clone(),
            })
            .len();
            contract_bytes = contract_bytes.saturating_add(bytes);
            let registration = Registration {
                name: definition.name.clone(),
                definition_bytes: json(definition).len(),
                contract_bytes: bytes,
            };
            names.push(name.clone());
            additions.push((name, registration));
        }
        if contract_bytes > MAX_CONTRACT_BYTES {
            return Err(busy(
                "The tool definitions of all services are larger than 16 MiB.",
            ));
        }
        if json(&names).len() > MAX_NAMES_BYTES {
            return Err(busy(
                "The full names of the tools of the service are longer than 4096 bytes.",
            ));
        }
        for (name, _) in &additions {
            if let Some((other, _)) = self
                .catalog
                .0
                .get(name.as_ref())
                .and_then(|providers| providers.replicas.first_key_value())
                && self
                    .peers
                    .get(other)
                    .is_none_or(|other| other.actor != *actor)
            {
                return Err((Error::Conflict, None));
            }
        }
        Ok(RegistrationBatch { peer, additions })
    }

    pub(crate) fn confirm_registration(&mut self, batch: RegistrationBatch<P>) {
        let RegistrationBatch { peer, additions } = batch;
        for (name, registration) in additions {
            self.catalog
                .0
                .entry(name.as_ref().clone())
                .or_insert_with(|| Providers {
                    replicas: BTreeMap::new(),
                    last: None,
                })
                .replicas
                .insert(peer, registration);
        }
    }

    #[cfg(test)]
    pub(crate) fn register(&mut self, peer: P, tools: Definitions) -> Result<(), Error> {
        let batch = self
            .reserve_registration(peer, &tools)
            .map_err(|(error, _)| error)?;
        self.confirm_registration(batch);
        Ok(())
    }

    pub(crate) fn names(&self, peer: P) -> Result<Vec<ToolName>, Error> {
        if !self.peers.contains_key(&peer) {
            return Err(Error::Refused);
        }
        self.catalog
            .0
            .iter()
            .filter(|(_, providers)| providers.replicas.contains_key(&peer))
            .map(|(name, _)| ToolName::try_from(name.clone()).map_err(|_| Error::Invalid))
            .collect()
    }
}
