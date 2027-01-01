use std::fs::File;
use std::io;
use std::os::fd::AsFd;
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::{Duration, Instant};

use ko_sys::event::{Interest, Token};
use ko_sys::fd;
use ko_sys::pid::{Exit, Program};
use ko_sys::signal::Signal;
use ko_sys::spawn::{self, Env};
use ko_wire::ids::Instance;
use ko_wire::protocol::{self, ServerVersion};

use crate::admission::Grant;
use crate::ipc::until;
use crate::tools::Proof;

pub(super) struct Pending {
    watch: Token,
    child: Program,
    output: UnixStream,
    bytes: Vec<u8>,
    phase: Phase,
}

impl std::fmt::Debug for Pending {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.debug_struct("Pending")
            .field("phase", &self.phase)
            .finish_non_exhaustive()
    }
}

#[derive(Debug)]
enum Phase {
    Read(Instant),
    Eof(Instant),
    Killed(Instant),
}

impl Pending {
    pub(super) fn start(grant: &mut Grant, ko: &Path, proof: Proof) -> io::Result<Self> {
        let env = grant.proof_env(proof.pane, proof.token.as_ref());
        let deadline = until(Duration::from_secs(5))?;
        let null = File::options().read(true).write(true).open("/dev/null")?;
        let (output, writer) = UnixStream::pair()?;
        output.set_nonblocking(true)?;
        let child = spawn::grouped(
            ko,
            &["api", "/version"],
            &[(null.as_fd(), 0), (writer.as_fd(), 1), (null.as_fd(), 2)],
            Env::Only(&env),
            None,
        )?;
        let watch = grant.poll().watch(output.as_fd(), Interest::Read);
        Ok(Self {
            watch,
            child,
            output,
            bytes: Vec::new(),
            phase: Phase::Read(deadline),
        })
    }

    pub(super) fn deadline(&self) -> Instant {
        match self.phase {
            Phase::Read(deadline) | Phase::Eof(deadline) | Phase::Killed(deadline) => deadline,
        }
    }

    pub(super) fn advance(
        &mut self,
        grant: &mut Grant,
        cleanup: Duration,
        obsolete: bool,
    ) -> io::Result<Option<Option<Instance>>> {
        let now = Instant::now();
        let exit = self.child.peek_exit()?;
        if matches!(self.phase, Phase::Killed(_)) {
            return if exit.is_some() {
                Ok(Some(None))
            } else if now >= self.deadline() {
                Err(io::Error::other("dashboard pane proof did not stop"))
            } else {
                Ok(None)
            };
        }
        if obsolete || now >= self.deadline() || exit.is_some_and(|exit| exit != Exit::Exited(0)) {
            self.kill(grant, cleanup)?;
            return Ok(exit.map(|_| None));
        }
        if let Phase::Read(deadline) = self.phase {
            match read_output(&self.output, &mut self.bytes) {
                Ok(true) => {
                    self.phase = Phase::Eof(deadline);
                    grant.poll().interest(self.watch, Interest::Idle);
                }
                Ok(false) => (),
                Err(_) => {
                    self.kill(grant, cleanup)?;
                    return Ok(exit.map(|_| None));
                }
            }
        }
        if exit == Some(Exit::Exited(0)) && matches!(self.phase, Phase::Eof(_)) {
            return Ok(Some(version(&self.bytes)));
        }
        Ok(None)
    }

    fn kill(&mut self, grant: &mut Grant, cleanup: Duration) -> io::Result<()> {
        if !matches!(self.phase, Phase::Killed(_)) {
            let deadline = until(cleanup)?;
            self.child.signal(Signal::Kill)?;
            grant.poll().interest(self.watch, Interest::Idle);
            self.phase = Phase::Killed(deadline);
        }
        Ok(())
    }

    pub(super) fn finish(mut self, grant: &mut Grant, cleanup: Duration) -> io::Result<()> {
        let killed = self.kill(grant, cleanup);
        grant.poll().unwatch(self.watch);
        let reaped = self.child.reap();
        killed.and(reaped.map(drop))
    }

    pub(super) fn exited_since_turn(&self) -> io::Result<bool> {
        Ok(self
            .child
            .peek_exit()?
            .is_some_and(|exit| !matches!(self.phase, Phase::Read(_)) || exit != Exit::Exited(0)))
    }
}

pub(super) fn stop(
    mut proofs: Vec<Pending>,
    grant: &mut Grant,
    cleanup: Duration,
) -> io::Result<()> {
    let mut result = Ok(());
    for proof in &mut proofs {
        result = result.and(proof.kill(grant, cleanup));
        grant.poll().unwatch(proof.watch);
    }
    let deadline = until(cleanup)?;
    let mut signals = Vec::new();
    while !proofs.is_empty() {
        grant.signals().take(&mut signals)?;
        signals.clear();
        let mut index = 0;
        while let Some(proof) = proofs.get(index) {
            if proof.child.peek_exit()?.is_some() {
                result = result.and(proofs.swap_remove(index).child.reap().map(drop));
            } else {
                index = index.saturating_add(1);
            }
        }
        if proofs.is_empty() {
            break;
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return result.and(Err(io::Error::other("dashboard pane proof did not stop")));
        }
        fd::wait(grant.signals().fd(), fd::Want::Read, None, Some(left))?;
    }
    result
}

fn read_output(output: &UnixStream, bytes: &mut Vec<u8>) -> io::Result<bool> {
    let mut chunk = [0; 8192];
    loop {
        match fd::read(output.as_fd(), &mut chunk) {
            Ok(0) => return Ok(true),
            Ok(n) => super::append(
                bytes,
                chunk.get(..n).ok_or(io::ErrorKind::InvalidData)?,
                crate::ipc::RECORD_LIMIT,
            )?,
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => return Ok(false),
            Err(error) => return Err(error),
        }
    }
}

fn version(bytes: &[u8]) -> Option<Instance> {
    protocol::decode::<ServerVersion>(bytes)
        .ok()
        .map(|reply| reply.instance)
}

#[cfg(test)]
mod tests {
    use std::io::Write;
    use std::net::Shutdown;

    use super::*;

    #[test]
    fn proof_reaps_expired_obsolete_and_failed_children() {
        use crate::admission::tests::{SIGNAL_TEST, grant_fixture};
        use std::fs;
        let _signals = SIGNAL_TEST.lock().unwrap();
        let root = Path::new("/tmp")
            .canonicalize()
            .unwrap()
            .join(Instance::mint().unwrap().to_string());
        fs::create_dir(&root).unwrap();
        let (mut grant, _keep_observer, _observer) = grant_fixture(&root);
        let cleanup = Duration::from_secs(2);
        for (command, expired, obsolete) in [
            ("exit 7", false, false),
            ("read line", true, false),
            ("read line", false, true),
        ] {
            let (output, _hold_output) = UnixStream::pair().unwrap();
            output.set_nonblocking(true).unwrap();
            let (input, _hold_input) = io::pipe().unwrap();
            let child = spawn::grouped(
                Path::new("/bin/sh"),
                &["-c", command],
                &[(input.as_fd(), 0)],
                Env::Only(&[]),
                None,
            )
            .unwrap();
            let watch = grant.poll().watch(output.as_fd(), Interest::Read);
            let deadline = until(cleanup).unwrap();
            let mut proof = Pending {
                watch,
                child,
                output,
                bytes: Vec::new(),
                phase: Phase::Read(if expired { Instant::now() } else { deadline }),
            };
            let mut signals = Vec::new();
            loop {
                grant.signals().take(&mut signals).unwrap();
                signals.clear();
                if let Some(result) = proof.advance(&mut grant, cleanup, obsolete).unwrap() {
                    assert_eq!(result, None);
                    break;
                }
                let left = deadline.saturating_duration_since(Instant::now());
                assert!(!left.is_zero());
                fd::wait(grant.signals().fd(), fd::Want::Read, None, Some(left)).unwrap();
            }
            proof.finish(&mut grant, cleanup).unwrap();
        }
        grant.stop().unwrap();
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn proof_reads_a_bounded_typed_reply_to_eof() {
        let (output, mut writer) = UnixStream::pair().unwrap();
        output.set_nonblocking(true).unwrap();
        let mut bytes = Vec::new();
        let instance = "0123456789abcdef0123456789abcdef"
            .parse::<Instance>()
            .unwrap();
        let reply = protocol::json(&ServerVersion {
            version: protocol::version(),
            instance: instance.clone(),
            status_record_limit: 1,
            status_record_byte_limit: 1,
        });
        writer.write_all(&reply.as_bytes()[..4]).unwrap();
        assert!(!read_output(&output, &mut bytes).unwrap());
        assert_eq!(version(&bytes), None);
        writer.write_all(&reply.as_bytes()[4..]).unwrap();
        assert!(!read_output(&output, &mut bytes).unwrap());
        writer.shutdown(Shutdown::Write).unwrap();
        assert!(read_output(&output, &mut bytes).unwrap());
        assert_eq!(version(&bytes), Some(instance));
        assert_eq!(
            version(br#"{"instance":"0123456789abcdef0123456789abcdef"}"#),
            None
        );

        let (output, mut writer) = UnixStream::pair().unwrap();
        let mut bytes = vec![b' '; crate::ipc::RECORD_LIMIT];
        writer.write_all(b" ").unwrap();
        assert_eq!(
            read_output(&output, &mut bytes).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
        assert_eq!(bytes.len(), crate::ipc::RECORD_LIMIT);
    }
}
