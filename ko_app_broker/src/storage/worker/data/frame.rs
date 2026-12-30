#![deny(clippy::arithmetic_side_effects, clippy::indexing_slicing)]

use std::io::{self, Read};
use std::os::fd::AsFd;
use std::os::unix::net::UnixStream;
use std::time::{Duration, Instant};

use ko_sys::{fd::Queue, retry::retry, sock};
use ko_wire::protocol;
use serde::{Serialize, de::DeserializeOwned};

use super::invalid;

const LIMIT: usize = 16_842_752;
const CHUNK: usize = 8192;

#[derive(Debug, Default)]
pub(super) struct Input {
    frame: Vec<u8>,
    tail: Vec<u8>,
    deadline: Option<Instant>,
}

impl Input {
    pub(super) fn pending_bytes(&self) -> usize {
        self.frame.len()
    }

    pub(super) fn deadline(&self) -> Option<Instant> {
        self.deadline
    }

    fn read_chunk(&mut self, mut stream: &UnixStream) -> io::Result<bool> {
        if !self.tail.is_empty() {
            return Ok(true);
        }
        let mut chunk = [0; CHUNK];
        match retry(|| stream.read(&mut chunk)) {
            Ok(0) => Err(io::ErrorKind::UnexpectedEof.into()),
            Ok(count) => {
                self.tail
                    .extend_from_slice(chunk.get(..count).ok_or_else(invalid)?);
                Ok(true)
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => Ok(false),
            Err(error) => Err(error),
        }
    }

    pub(super) fn record<T: Serialize + DeserializeOwned>(
        &mut self,
        stream: &UnixStream,
        timeout: Duration,
    ) -> io::Result<Option<T>> {
        if self.deadline.is_some_and(|end| end <= Instant::now()) {
            return Err(io::ErrorKind::TimedOut.into());
        }
        if !self.read_chunk(stream)? {
            return Ok(None);
        }
        if self.deadline.is_none() {
            self.deadline = Some(super::super::until(timeout)?);
        }
        let end = self.tail.iter().position(|byte| *byte == b'\n');
        let count = end.map_or(self.tail.len(), |index| index.saturating_add(1));
        let total = self.frame.len().checked_add(count).ok_or_else(invalid)?;
        if total > LIMIT || (total == LIMIT && end.is_none()) {
            return Err(invalid());
        }
        self.frame.extend(self.tail.drain(..count));
        if end.is_none() {
            return Ok(None);
        }
        let bytes = std::mem::take(&mut self.frame);
        self.deadline = None;
        protocol::decode(&bytes).map(Some).map_err(|_| invalid())
    }

    pub(super) fn byte(&mut self, stream: &UnixStream) -> io::Result<Option<u8>> {
        if !self.read_chunk(stream)? {
            return Ok(None);
        }
        let byte = self.tail.first().copied().ok_or_else(invalid)?;
        self.tail.drain(..1);
        Ok(Some(byte))
    }

    pub(super) fn buffered(&self) -> bool {
        !self.tail.is_empty()
    }
}

#[derive(Debug)]
pub(super) struct Output(Queue);

impl Output {
    pub(super) fn record(value: &impl Serialize) -> io::Result<Self> {
        crate::ipc::limited_record(value, LIMIT)?
            .map(Self)
            .ok_or_else(invalid)
    }

    pub(super) fn started(&self) -> bool {
        self.0.written() != 0
    }

    pub(super) fn write(&mut self, stream: &UnixStream) -> io::Result<bool> {
        let mut attempted = false;
        self.0.flush_with(|pending| {
            if std::mem::replace(&mut attempted, true) {
                return Err(io::ErrorKind::WouldBlock.into());
            }
            let bytes = pending
                .get(..pending.len().min(CHUNK))
                .ok_or_else(invalid)?;
            sock::send(stream.as_fd(), bytes)
        })?;
        Ok(self.0.is_empty())
    }
}

pub(super) fn send(stream: &UnixStream, bytes: &[u8]) -> io::Result<usize> {
    match sock::send(stream.as_fd(), bytes) {
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => Ok(0),
        result => result,
    }
}
