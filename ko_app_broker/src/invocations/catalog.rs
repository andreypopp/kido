use std::{
    collections::BTreeMap,
    ops::Bound::{Excluded, Unbounded},
};

use ko_wire::protocol::{
    json,
    tools::{
        ToolName,
        invoke::{
            Contract, Definition, Definitions, LocalName, Operation, Query, Summaries, Summary,
        },
    },
};

use super::{Error, Peer, Router};

const MAX_TOOLS: usize = 64;
const MAX_NAMES_BYTES: usize = 4096;
const MAX_DEFINITION_BYTES: usize = 1024 * 1024;
const MAX_CONTRACT_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug)]
struct Registration {
    definition: Definition,
    definition_bytes: usize,
    contract_bytes: usize,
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
            has_capacity(peer).then(|| (peer, registration.definition.name.clone()))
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
    pub(crate) fn register(&mut self, peer: P, tools: Definitions) -> Result<(), Error> {
        let actor = &self
            .peers
            .get(&peer)
            .filter(|peer| !peer.ready)
            .ok_or(Error::Refused)?
            .actor;
        let mut names = self.names(peer)?;
        if names.len().saturating_add(tools.as_ref().len()) > MAX_TOOLS {
            return Err(Error::Busy);
        }
        let operation = Operation::Register { tools };
        let mut definition_bytes = json(&operation).len();
        let Operation::Register { tools } = operation else {
            return Err(Error::Invalid);
        };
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
            return Err(Error::Busy);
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
                return Err(Error::Conflict);
            }
            let name = ToolName::try_from(full.clone()).map_err(|_| Error::Invalid)?;
            let contract = contract(name.clone(), definition);
            let bytes = json(&contract).len();
            contract_bytes = contract_bytes.saturating_add(bytes);
            let registration = Registration {
                definition: definition.clone(),
                definition_bytes: json(definition).len(),
                contract_bytes: bytes,
            };
            names.push(name);
            additions.push((full, registration));
        }
        if contract_bytes > MAX_CONTRACT_BYTES || json(&names).len() > MAX_NAMES_BYTES {
            return Err(Error::Busy);
        }
        for (full, registration) in &additions {
            if let Some((other, existing)) = self
                .catalog
                .0
                .get(full)
                .and_then(|providers| providers.replicas.first_key_value())
                && (self
                    .peers
                    .get(other)
                    .is_none_or(|other| other.actor != *actor)
                    || !registration
                        .definition
                        .input
                        .equivalent(&existing.definition.input)
                    || !registration
                        .definition
                        .output
                        .equivalent(&existing.definition.output))
            {
                return Err(Error::Conflict);
            }
        }
        for (full, registration) in additions {
            self.catalog
                .0
                .entry(full)
                .or_insert_with(|| Providers {
                    replicas: BTreeMap::new(),
                    last: None,
                })
                .replicas
                .insert(peer, registration);
        }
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

    pub(crate) fn search(&self, query: &Query) -> Result<Summaries, Error> {
        let query = query.as_ref().to_lowercase();
        let mut summaries = Vec::new();
        for (full, providers) in &self.catalog.0 {
            let Some(definition) = self.representative(providers) else {
                continue;
            };
            if !query.is_empty()
                && !full.to_lowercase().contains(&query)
                && !definition
                    .description
                    .as_ref()
                    .to_lowercase()
                    .contains(&query)
            {
                continue;
            }
            summaries.push(Summary {
                name: ToolName::try_from(full.clone()).map_err(|_| Error::Invalid)?,
                description: definition.description.clone(),
            });
        }
        Summaries::try_from(summaries).map_err(|_| Error::Busy)
    }

    pub(crate) fn describe(&self, name: &ToolName) -> Result<Contract, Error> {
        let definition = self
            .catalog
            .0
            .get(name.as_ref())
            .and_then(|providers| self.representative(providers))
            .ok_or(Error::Unavailable)?;
        Ok(contract(name.clone(), definition))
    }

    fn representative<'a>(&self, providers: &'a Providers<P>) -> Option<&'a Definition> {
        providers.replicas.iter().find_map(|(peer, registration)| {
            self.peers.get(peer).filter(|peer| peer.ready)?;
            Some(&registration.definition)
        })
    }
}

fn contract(name: ToolName, definition: &Definition) -> Contract {
    Contract {
        name,
        description: definition.description.clone(),
        input: definition.input.clone(),
        output: definition.output.clone(),
    }
}
