use std::fmt;

use crate::tools::{Call, Metadata, Operation, Rejection, Ticket};

use super::*;

#[derive(Debug)]
pub(super) enum Exchange {
    Idle,
    Sending { job: Job, prefix: SecretRecord },
    Reading { job: Job, bytes: Vec<u8> },
    Complete { ticket: Ticket, outcome: Outcome },
    Poisoned,
}

type Outcome = Result<Metadata, Rejection>;

#[derive(Debug)]
pub(super) struct Job {
    ticket: Ticket,
    sequence: NonZeroU64,
    deadline: Instant,
    expected: Expected,
}

#[derive(Debug)]
enum Expected {
    Enroll(wire::ServiceName),
    Auth(wire::Service),
}

pub(super) struct SecretRecord(Queue);

impl fmt::Debug for SecretRecord {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str("SecretRecord(..)")
    }
}

#[derive(Debug)]
pub(crate) enum Dispatch {
    Live,
    Pending,
    Stale,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Progress {
    Write,
    Paused,
    Cancelled,
    Idle,
}

impl Link {
    pub(crate) fn catalog_idle(&self) -> bool {
        matches!(
            self.state,
            State::Ready {
                exchange: Exchange::Idle,
                ..
            }
        )
    }

    pub(crate) fn begin_catalog(&mut self, call: Call) -> io::Result<()> {
        let State::Ready {
            exchange: exchange @ Exchange::Idle,
            ..
        } = &mut self.state
        else {
            return Err(io::ErrorKind::InvalidData.into());
        };
        let sequence = self
            .sequence
            .checked_add(1)
            .and_then(NonZeroU64::new)
            .ok_or(io::ErrorKind::InvalidData)?;
        *exchange = Exchange::begin(call, sequence)?;
        self.sequence = sequence.get();
        Ok(())
    }

    pub(crate) fn send_catalog(
        &mut self,
        mut verify: impl FnMut(Ticket) -> io::Result<Dispatch>,
    ) -> io::Result<Progress> {
        let State::Ready {
            exchange: exchange @ Exchange::Sending { .. },
            ..
        } = &mut self.state
        else {
            return Ok(Progress::Idle);
        };
        let Exchange::Sending { job, mut prefix } = std::mem::replace(exchange, Exchange::Poisoned)
        else {
            return Err(io::ErrorKind::InvalidData.into());
        };
        loop {
            job.check_deadline()?;
            match verify(job.ticket)? {
                Dispatch::Pending => {
                    *exchange = Exchange::Sending { job, prefix };
                    return Ok(Progress::Paused);
                }
                Dispatch::Stale if prefix.0.written() == 0 => {
                    *exchange = Exchange::Idle;
                    return Ok(Progress::Cancelled);
                }
                Dispatch::Stale => {
                    return Err(io::Error::other(
                        "dashboard storage request was partially sent",
                    ));
                }
                Dispatch::Live => job.check_deadline()?,
            }
            if !prefix.0.is_empty() {
                flush(&self.stream, &mut prefix.0)?;
                if prefix.0.is_empty() {
                    continue;
                }
            } else {
                match sock::send(self.stream.as_fd(), b"\n") {
                    Ok(1) => {
                        *exchange = Exchange::Reading {
                            job,
                            bytes: Vec::new(),
                        };
                        return Ok(Progress::Idle);
                    }
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => (),
                    Err(error) => return Err(error),
                    Ok(_) => return Err(io::ErrorKind::WriteZero.into()),
                }
            }
            *exchange = Exchange::Sending { job, prefix };
            return Ok(Progress::Write);
        }
    }

    pub(crate) fn receive_catalog(&mut self) -> io::Result<()> {
        let result = match &mut self.state {
            State::Ready { exchange, .. } => exchange.receive(&self.stream),
            State::Opening { .. } => Ok(()),
        }
        .and_then(|()| self.quiet());
        if result.is_err()
            && let State::Ready { exchange, .. } = &mut self.state
        {
            *exchange = Exchange::Poisoned;
        }
        result
    }

    pub(crate) fn take_catalog(&mut self) -> Option<(Ticket, Outcome)> {
        let State::Ready {
            exchange: exchange @ Exchange::Complete { .. },
            ..
        } = &mut self.state
        else {
            return None;
        };
        match std::mem::replace(exchange, Exchange::Idle) {
            Exchange::Complete { ticket, outcome } => Some((ticket, outcome)),
            _ => None,
        }
    }

    pub(crate) fn catalog_deadline(&self) -> Option<Instant> {
        match &self.state {
            State::Ready {
                exchange: Exchange::Sending { job, .. } | Exchange::Reading { job, .. },
                ..
            } => Some(job.deadline),
            _ => None,
        }
    }
}

impl Exchange {
    fn begin(call: Call, sequence: NonZeroU64) -> io::Result<Self> {
        let (expected, request) = match call.op {
            Operation::Enroll {
                name,
                secret,
                title,
                description,
            } => (
                Expected::Enroll(name.clone()),
                Request::Enroll {
                    sequence,
                    name,
                    secret,
                    title,
                    description,
                },
            ),
            Operation::Auth {
                credential,
                title,
                description,
            } => (
                Expected::Auth(credential.service.clone()),
                Request::Auth {
                    sequence,
                    credential,
                    title,
                    description,
                },
            ),
        };
        let mut prefix = record(&request)?;
        if prefix.bytes.pop() != Some(b'\n') {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(Self::Sending {
            job: Job {
                ticket: call.ticket,
                sequence,
                deadline: until(Duration::from_secs(10))?,
                expected,
            },
            prefix: SecretRecord(prefix),
        })
    }

    pub(super) fn receive(&mut self, stream: &UnixStream) -> io::Result<()> {
        let Self::Reading { job, bytes } = self else {
            if let Self::Sending { job, .. } = self {
                job.check_deadline()?;
            }
            return Ok(());
        };
        job.check_deadline()?;
        let outcome = match receive(stream, bytes)? {
            Input::Pending => return Ok(()),
            Input::Eof => return Err(io::ErrorKind::UnexpectedEof.into()),
            Input::Record(reply) => job.expected.validate(job.sequence, reply)?,
        };
        *self = Self::Complete {
            ticket: job.ticket,
            outcome,
        };
        Ok(())
    }

    pub(super) fn can_close(&self) -> bool {
        match self {
            Self::Poisoned => false,
            Self::Sending { prefix, .. } => prefix.0.written() == 0,
            _ => true,
        }
    }
}

impl Job {
    fn check_deadline(&self) -> io::Result<()> {
        if Instant::now() >= self.deadline {
            return Err(io::Error::other(
                "dashboard storage catalog deadline expired",
            ));
        }
        Ok(())
    }
}

impl Expected {
    fn validate(&self, wanted: NonZeroU64, reply: Reply) -> io::Result<Outcome> {
        match reply {
            Reply::Accepted {
                sequence,
                service,
                title,
                description,
            } if sequence == wanted
                && match self {
                    Expected::Enroll(name) => name == &service.name,
                    Expected::Auth(expected) => expected == &service,
                } =>
            {
                Ok(Ok(Metadata {
                    service,
                    title,
                    description,
                }))
            }
            Reply::Rejected {
                sequence,
                kind: CatalogRejection::Conflict,
            } if sequence == wanted && matches!(self, Expected::Enroll(_)) => {
                Ok(Err(Rejection::Conflict))
            }
            Reply::Rejected {
                sequence,
                kind: CatalogRejection::Credential,
            } if sequence == wanted && matches!(self, Expected::Auth(_)) => {
                Ok(Err(Rejection::Credential))
            }
            Reply::Rejected {
                sequence,
                kind: CatalogRejection::Busy,
            } if sequence == wanted => Ok(Err(Rejection::Busy)),
            _ => Err(io::ErrorKind::InvalidData.into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io::Write;
    use std::net::Shutdown;

    use super::*;

    #[test]
    fn catalog_reply_fragmentation_and_correlation() {
        let (reader, mut writer) = UnixStream::pair().unwrap();
        reader.set_nonblocking(true).unwrap();
        let mut bytes = Vec::new();
        writer
            .write_all(br#"{"type":"rejected","sequence":2,"kind":"con"#)
            .unwrap();
        assert!(matches!(
            receive::<Reply>(&reader, &mut bytes).unwrap(),
            Input::Pending
        ));
        writer.write_all(b"flict\"}\n").unwrap();
        let Input::Record(reply) = receive(&reader, &mut bytes).unwrap() else {
            panic!("expected reply")
        };
        let expected = Expected::Enroll(wire::ServiceName::try_from("example".to_owned()).unwrap());
        assert_eq!(
            expected
                .validate(NonZeroU64::MIN, reply)
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidData
        );
        let sequence = NonZeroU64::new(2).unwrap();
        assert_eq!(
            expected
                .validate(
                    sequence,
                    Reply::Rejected {
                        sequence,
                        kind: CatalogRejection::Credential
                    }
                )
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidData
        );
        assert_eq!(
            expected
                .validate(
                    sequence,
                    Reply::Rejected {
                        sequence,
                        kind: CatalogRejection::Conflict
                    }
                )
                .unwrap(),
            Err(Rejection::Conflict)
        );
        writer.write_all(b"{").unwrap();
        writer.shutdown(Shutdown::Write).unwrap();
        assert!(matches!(
            receive::<Reply>(&reader, &mut bytes).unwrap(),
            Input::Pending
        ));
        assert_eq!(
            receive::<Reply>(&reader, &mut bytes).unwrap_err().kind(),
            io::ErrorKind::UnexpectedEof
        );
    }
}
