use std::fs::{File, OpenOptions};
use std::io::{self, Read};
use std::os::fd::{AsFd, BorrowedFd};
use std::os::unix::net::UnixStream;
use std::time::{Duration, Instant};

use ko_sys::fd::{self, Queue, Waited, Want};
use ko_sys::pid::{Exit, Program};
use ko_sys::retry::retry;
use ko_sys::signal::Signals;
use ko_sys::sock;
use ko_sys::spawn::{self, Env};
use ko_wire::protocol;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{Database, parse_id};
use crate::admission::{Grant, Target, verify_session_lock};
use crate::ipc::{append_record, record, until};

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    Open { project: Target },
    Close {},
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Reply {
    Ready { database: String },
    Closed {},
}

#[derive(Debug)]
enum Input<T> {
    Pending,
    Eof,
    Record(T),
}

fn read(mut stream: &UnixStream, bytes: &mut [u8]) -> io::Result<usize> {
    retry(|| stream.read(bytes))
}

fn receive<T: Serialize + serde::de::DeserializeOwned>(
    stream: &UnixStream,
    bytes: &mut Vec<u8>,
) -> io::Result<Input<T>> {
    let mut chunk = [0; 8192];
    match read(stream, &mut chunk) {
        Ok(0) if bytes.is_empty() => Ok(Input::Eof),
        Ok(0) => Err(io::ErrorKind::UnexpectedEof.into()),
        Ok(n) => match append_record(bytes, chunk.get(..n).ok_or(io::ErrorKind::InvalidData)?)? {
            Some(line) => {
                let value = protocol::decode(line).map_err(|_| io::ErrorKind::InvalidData)?;
                bytes.clear();
                Ok(Input::Record(value))
            }
            None => Ok(Input::Pending),
        },
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => Ok(Input::Pending),
        Err(error) => Err(error),
    }
}

fn trailing(stream: &UnixStream) -> io::Result<bool> {
    match read(stream, &mut [0]) {
        Ok(0) => Ok(true),
        Ok(_) => Err(io::ErrorKind::InvalidData.into()),
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => Ok(false),
        Err(error) => Err(error),
    }
}

fn flush(stream: &UnixStream, queue: &mut Queue) -> io::Result<()> {
    queue.flush_with(|bytes| sock::send(stream.as_fd(), bytes))
}

#[derive(Debug)]
pub(crate) struct Link {
    stream: UnixStream,
    child: Program,
    state: State,
}

#[derive(Debug)]
enum State {
    Opening { open: Queue, reply: Vec<u8> },
    Ready { database: Uuid },
}

#[derive(Debug)]
pub(crate) enum Stopped {
    Reaped(io::Result<Exit>),
    Reap {
        child: Program,
        grace: Duration,
        result: io::Result<()>,
    },
}

pub(crate) fn start(grant: &Grant) -> io::Result<Link> {
    let open = record(&Request::Open {
        project: grant.project().clone(),
    })?;
    start_program(&std::env::current_exe()?, grant, open)
}

fn start_program(executable: &std::path::Path, grant: &Grant, open: Queue) -> io::Result<Link> {
    let (stream, private) = UnixStream::pair()?;
    stream.set_nonblocking(true)?;
    let null = OpenOptions::new()
        .read(true)
        .write(true)
        .open("/dev/null")?;
    let child = spawn::grouped(
        executable,
        &["--storage"],
        &[
            (null.as_fd(), 0),
            (null.as_fd(), 1),
            (null.as_fd(), 2),
            (private.as_fd(), 3),
            (grant.session_lock(), 4),
        ],
        Env::Only(&[]),
        None,
    )?;
    Ok(Link::opening(stream, child, open))
}

impl AsFd for Link {
    fn as_fd(&self) -> BorrowedFd<'_> {
        self.stream.as_fd()
    }
}

impl Link {
    pub(crate) fn opening(stream: UnixStream, child: Program, open: Queue) -> Self {
        Self {
            stream,
            child,
            state: State::Opening {
                open,
                reply: Vec::new(),
            },
        }
    }

    pub(crate) fn writing_open(&self) -> bool {
        matches!(&self.state, State::Opening { open, .. } if !open.is_empty())
    }

    pub(crate) fn advance(&mut self, live: bool) -> io::Result<bool> {
        let State::Opening { open, reply } = &mut self.state else {
            return Ok(true);
        };
        if !open.is_empty() {
            if trailing(&self.stream)? || self.child.peek_exit()?.is_some() {
                return Err(io::Error::other(
                    "dashboard storage process ended before open",
                ));
            }
            if live {
                flush(&self.stream, open)?;
            }
            return Ok(false);
        }
        match receive(&self.stream, reply)? {
            Input::Record(Reply::Ready { database }) => {
                self.state = State::Ready {
                    database: parse_id(&database)?,
                };
                self.quiet()?;
                Ok(true)
            }
            Input::Pending if self.child.peek_exit()?.is_none() => Ok(false),
            _ => Err(io::Error::other("dashboard storage did not become ready")),
        }
    }

    pub(crate) fn quiet(&self) -> io::Result<()> {
        if trailing(&self.stream)? || self.child.peek_exit()?.is_some() {
            return Err(io::Error::other("dashboard storage process ended"));
        }
        Ok(())
    }

    pub(crate) fn stop(self, signals: &Signals, timeout: Duration) -> Stopped {
        if let State::Ready {
            database: _database,
        } = self.state
        {
            let result = until(timeout).and_then(|end| self.close(signals, end));
            if result.is_ok() {
                return Stopped::Reaped(self.child.reap());
            }
            Stopped::Reap {
                child: self.child,
                grace: Duration::ZERO,
                result,
            }
        } else {
            Stopped::Reap {
                child: self.child,
                grace: timeout,
                result: Ok(()),
            }
        }
    }

    fn close(&self, signals: &Signals, deadline: Instant) -> io::Result<()> {
        let mut output = record(&Request::Close {})?;
        let mut bytes = Vec::new();
        let mut pending = Vec::new();
        let mut phase = Closing::Send;
        loop {
            remaining(deadline)?;
            signals.take(&mut pending)?;
            pending.clear();
            let exit = self.child.peek_exit()?;
            if exit.is_some_and(|exit| exit != Exit::Exited(0)) {
                return Err(io::Error::other("dashboard storage close failed"));
            }
            let want = match phase {
                Closing::Send => {
                    if exit.is_some() || trailing(&self.stream)? {
                        return Err(io::Error::other(
                            "dashboard storage process ended before close",
                        ));
                    }
                    flush(&self.stream, &mut output)?;
                    if output.is_empty() {
                        phase = Closing::Ack;
                        continue;
                    }
                    Want::Write
                }
                Closing::Ack => {
                    match receive(&self.stream, &mut bytes)? {
                        Input::Record(Reply::Closed {}) => {
                            phase = Closing::Eof;
                            continue;
                        }
                        Input::Pending => (),
                        _ => {
                            return Err(io::Error::other(
                                "missing dashboard storage close confirmation",
                            ));
                        }
                    }
                    Want::Read
                }
                Closing::Eof => {
                    if trailing(&self.stream)? {
                        phase = Closing::Exit;
                        continue;
                    }
                    Want::Read
                }
                Closing::Exit if exit.is_some() => return Ok(()),
                Closing::Exit => {
                    fd::wait(signals.fd(), Want::Read, None, Some(remaining(deadline)?))?;
                    continue;
                }
            };
            fd::wait(
                self.stream.as_fd(),
                want,
                Some(signals.fd()),
                Some(remaining(deadline)?),
            )?;
        }
    }
}

#[derive(Debug)]
enum Closing {
    Send,
    Ack,
    Eof,
    Exit,
}

fn remaining(deadline: Instant) -> io::Result<Duration> {
    let left = deadline.saturating_duration_since(Instant::now());
    if left.is_zero() {
        return Err(io::ErrorKind::TimedOut.into());
    }
    Ok(left)
}

fn next(
    stream: &UnixStream,
    mut deadline: Option<Instant>,
    timeout: Duration,
) -> io::Result<Option<Request>> {
    let mut bytes = Vec::new();
    loop {
        if let Some(deadline) = deadline {
            remaining(deadline)?;
        }
        match receive(stream, &mut bytes)? {
            Input::Eof => return Ok(None),
            Input::Record(request) => return Ok(Some(request)),
            Input::Pending => (),
        }
        if !bytes.is_empty() && deadline.is_none() {
            deadline = Some(until(timeout)?);
        }
        if fd::wait(
            stream.as_fd(),
            Want::Read,
            None,
            deadline.map(remaining).transpose()?,
        )? == Waited::TimedOut
        {
            return Err(io::ErrorKind::TimedOut.into());
        }
    }
}

fn reply(stream: &UnixStream, value: &Reply, deadline: Instant) -> io::Result<()> {
    let mut output = record(value)?;
    loop {
        remaining(deadline)?;
        flush(stream, &mut output)?;
        if output.is_empty() {
            return Ok(());
        }
        fd::wait(
            stream.as_fd(),
            Want::Write,
            None,
            Some(remaining(deadline)?),
        )?;
    }
}

pub fn run(
    stream: UnixStream,
    session_lock: File,
    startup: Duration,
    record_timeout: Duration,
) -> io::Result<()> {
    let bootstrap = until(startup)?;
    stream.peer_addr()?;
    if sock::peer_uid(stream.as_fd())? != sock::uid() {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    verify_session_lock(&session_lock)?;
    stream.set_nonblocking(true)?;
    let Some(Request::Open { project }) = next(&stream, Some(bootstrap), record_timeout)? else {
        return Err(io::ErrorKind::InvalidData.into());
    };
    if trailing(&stream)? {
        return Err(io::ErrorKind::UnexpectedEof.into());
    }
    let database = Database::open(&project)?;
    let action = (|| {
        if trailing(&stream)? {
            return Ok(false);
        }
        reply(
            &stream,
            &Reply::Ready {
                database: database.id().to_string(),
            },
            bootstrap,
        )?;
        match next(&stream, None, record_timeout)? {
            Some(Request::Close {}) => {
                trailing(&stream)?;
                Ok(true)
            }
            Some(Request::Open { .. }) => Err(io::ErrorKind::InvalidData.into()),
            None => Ok(false),
        }
    })();
    let close = database.close();
    if close.and(action)? {
        trailing(&stream)?;
        reply(&stream, &Reply::Closed {}, until(startup)?)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::net::Shutdown;
    use std::os::unix::fs::PermissionsExt;

    use crate::admission::tests::{SIGNAL_TEST, grant_fixture};
    use ko_sys::signal::Signal;
    use ko_wire::ids::Instance;

    #[test]
    fn spawned_worker_inherits_session_lock_until_exit() {
        let _signals = SIGNAL_TEST.lock().unwrap();
        let root = std::path::Path::new("/tmp")
            .canonicalize()
            .unwrap()
            .join(Instance::mint().unwrap().to_string());
        fs::create_dir(&root).unwrap();
        let executable = root.join("worker");
        fs::write(
            &executable,
            "#!/bin/sh\n: <&4 || exit 1\nprintf x >&3\nIFS= read -r line <&3\nexit 0\n",
        )
        .unwrap();
        fs::set_permissions(&executable, fs::Permissions::from_mode(0o700)).unwrap();
        for eof in [false, true] {
            let (grant, _input, _output) = grant_fixture(&root);
            let link = start_program(&executable, &grant, Queue::default()).unwrap();
            let end = until(Duration::from_secs(2)).unwrap();
            assert_eq!(
                fd::wait(
                    link.as_fd(),
                    Want::Read,
                    None,
                    Some(remaining(end).unwrap())
                )
                .unwrap(),
                Waited::Ready
            );
            let mut hello = [0];
            assert_eq!(read(&link.stream, &mut hello).unwrap(), 1);
            assert_eq!(hello, [b'x']);
            grant.stop().unwrap();
            let lock = File::open(root.join("session.lock")).unwrap();
            assert!(matches!(lock.try_lock(), Err(fs::TryLockError::WouldBlock)));
            let signals = Signals::install(&[Signal::Child]).unwrap();
            if eof {
                link.stream.shutdown(Shutdown::Write).unwrap();
            } else {
                sock::send(link.as_fd(), b"close\n").unwrap();
            }
            let mut pending = Vec::new();
            while link.child.peek_exit().unwrap().is_none() {
                fd::wait(
                    signals.fd(),
                    Want::Read,
                    None,
                    Some(remaining(end).unwrap()),
                )
                .unwrap();
                signals.take(&mut pending).unwrap();
                pending.clear();
            }
            assert_eq!(link.child.reap().unwrap(), Exit::Exited(0));
            lock.try_lock().unwrap();
        }
        fs::remove_dir_all(&root).unwrap();
    }
}
