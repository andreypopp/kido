use std::io;
use std::os::fd::AsFd;
use std::path::Path;
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use ko_sys::pid::Program;
use ko_sys::signal::Signal;
use ko_sys::{entropy, fd};
use ko_wire::protocol::tools::{DatabaseId, HostGrant};

use super::Supervisor;
use crate::ipc::until;
use crate::services::{Failure, FailureMessage, Held, Launch, Services};

#[derive(Debug)]
pub(super) enum Host {
    Off,
    Running(Services),
    Stopping {
        child: Program,
        held: Held,
        phase: Stop,
        started: bool,
    },
    Failed {
        result: io::Result<()>,
        started: bool,
    },
}

#[derive(Debug)]
pub(super) enum Stop {
    Grace(Instant),
    Killed(Instant),
    Expired { error: io::Error, killed: bool },
}

const GRACE: Duration = Duration::from_secs(5);
fn host_failure(error: FailureMessage) -> [Failure; 1] {
    [Failure::Failed {
        path: ".koapp/services".into(),
        error,
    }]
}

static STOPPED: LazyLock<[Failure; 1]> =
    LazyLock::new(|| host_failure(FailureMessage::HostStopped));
static NOT_STARTED: LazyLock<[Failure; 1]> =
    LazyLock::new(|| host_failure(FailureMessage::HostNotStarted));

impl Host {
    pub(super) fn wake(&self, now: Instant) -> Option<Instant> {
        match self {
            Self::Running(host) if host.exited().unwrap_or(true) => Some(now),
            Self::Stopping { child, phase, .. } => {
                if !matches!(phase, Stop::Expired { killed: false, .. })
                    && child.peek_exit().is_ok_and(|exit| exit.is_some())
                {
                    return Some(now);
                }
                match phase {
                    Stop::Grace(end) | Stop::Killed(end) => Some(*end),
                    Stop::Expired { .. } => None,
                }
            }
            _ => None,
        }
    }
}

impl Supervisor<'_> {
    pub(super) fn start_services(
        &mut self,
        host: &Path,
        database: &DatabaseId,
        state: &Path,
    ) -> io::Result<bool> {
        let result = (|| {
            let tools = self.tools.as_mut().ok_or(io::ErrorKind::NotConnected)?;
            let secret = HostGrant::try_from(format!("{}{}", entropy::hex(16)?, entropy::hex(16)?))
                .map_err(io::Error::other)?;
            tools.set_host(Some(secret.clone()));
            Services::start(
                &mut self.grant,
                Launch {
                    node: &self.node,
                    host,
                    socket: tools.path(),
                    state_home: state,
                    database,
                    host_grant: &secret,
                },
                Duration::from_secs(5),
                Duration::from_secs(10),
            )
        })();
        match result {
            Ok(Some(host)) => self.services = Host::Running(host),
            Ok(None) => {
                self.revoke_host();
                return Ok(false);
            }
            Err(_) => {
                self.revoke_host();
                self.services = Host::Failed {
                    result: Ok(()),
                    started: false,
                };
                self.refresh()?;
                self.grant.verify()?;
            }
        }
        Ok(true)
    }

    fn revoke_host(&mut self) {
        if let Some(tools) = &mut self.tools {
            tools.set_host(None);
        }
    }

    pub(super) fn turn_services(&mut self) -> io::Result<()> {
        if let Host::Running(host) = &mut self.services {
            let mut current = self.grant.refresh()?.is_some();
            if current && host.bootstrapping() {
                self.grant.verify()?;
                current = self.grant.refresh()?.is_some();
            }
            if host.turn(self.grant.poll(), &self.events, current).is_ok() {
                return Ok(());
            }
            self.begin_service_stop()?;
        }
        self.advance_service_stop()
    }

    fn begin_service_stop(&mut self) -> io::Result<()> {
        self.revoke_host();
        let phase = Stop::Grace(until(GRACE)?);
        if let Host::Running(host) = std::mem::replace(&mut self.services, Host::Off) {
            let started = host.started();
            let (child, held) = host.stop(self.grant.poll());
            self.services = Host::Stopping {
                child,
                held,
                phase,
                started,
            };
        }
        Ok(())
    }

    fn advance_service_stop(&mut self) -> io::Result<()> {
        let Host::Stopping { child, phase, .. } = &mut self.services else {
            return Ok(());
        };
        let exited = child.peek_exit().is_ok_and(|exit| exit.is_some());
        let now = Instant::now();
        if matches!(phase, Stop::Grace(end) if exited || now >= *end) {
            *phase = match child.signal(Signal::Kill) {
                Ok(()) => Stop::Killed(until(self.cleanup)?),
                Err(error) => Stop::Expired {
                    error,
                    killed: false,
                },
            };
        } else if exited
            && let Stop::Expired { killed, .. } = phase
            && !*killed
        {
            *killed = child.signal(Signal::Kill).is_ok();
        }
        if matches!(phase, Stop::Killed(end) if !exited && now >= *end) {
            *phase = Stop::Expired {
                error: io::ErrorKind::TimedOut.into(),
                killed: true,
            };
        }
        if exited
            && matches!(phase, Stop::Killed(_) | Stop::Expired { killed: true, .. })
            && let Host::Stopping {
                child,
                held,
                phase,
                started,
            } = std::mem::replace(&mut self.services, Host::Off)
        {
            let result = child.reap().map(drop);
            drop(held);
            self.services = Host::Failed {
                result: match phase {
                    Stop::Expired { error, .. } => Err(error),
                    _ => result,
                },
                started,
            };
        }
        Ok(())
    }

    pub(super) fn service_failures(&self) -> &[Failure] {
        match &self.services {
            Host::Running(host) => host.failures(),
            Host::Off => &[],
            Host::Failed { started, .. } | Host::Stopping { started, .. } if *started => &*STOPPED,
            Host::Failed { .. } | Host::Stopping { .. } => &*NOT_STARTED,
        }
    }

    pub(super) fn stop_services(&mut self) -> io::Result<()> {
        if matches!(self.services, Host::Running(_)) {
            self.begin_service_stop()?;
        } else {
            self.revoke_host();
        }
        match &self.services {
            Host::Off => return Ok(()),
            Host::Failed { .. } => {
                if let Host::Failed { result, .. } =
                    std::mem::replace(&mut self.services, Host::Off)
                {
                    return result;
                }
            }
            _ => (),
        }
        let mut pending = Vec::new();
        let mut failure = None;
        let mut storage = self.storage.is_some();
        loop {
            if let Err(error) = self.grant.signals().take(&mut pending) {
                failure.get_or_insert(error);
            }
            pending.clear();
            if storage
                && let Some((link, _)) = &mut self.storage
                && let Err(error) = link.receive_catalog()
            {
                storage = false;
                failure.get_or_insert(error);
            }
            self.advance_service_stop()?;
            let end = match &self.services {
                Host::Stopping {
                    phase: Stop::Grace(end) | Stop::Killed(end),
                    ..
                } => *end,
                Host::Stopping {
                    phase: Stop::Expired { error, .. },
                    ..
                } => {
                    return Err(failure.unwrap_or_else(|| io::Error::from(error.kind())));
                }
                _ => break,
            };
            let watched = self
                .storage
                .as_ref()
                .filter(|_| storage)
                .map(|(link, _)| link.as_fd());
            fd::wait(
                self.grant.signals().fd(),
                fd::Want::Read,
                watched,
                Some(end.saturating_duration_since(Instant::now())),
            )?;
        }
        let result = match std::mem::replace(&mut self.services, Host::Off) {
            Host::Failed { result, .. } => result,
            _ => Ok(()),
        };
        failure.map_or(result, Err)
    }
}
