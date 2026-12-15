use ko_sys::event::Wake;
use std::io;
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::{Duration, Instant};
use vstd::prelude::*;

pub const PATIENCE: Patience = Patience {
    deadline: Duration::from_secs(5),
    retry: Duration::from_millis(10),
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Patience {
    pub(crate) deadline: Duration,
    pub(crate) retry: Duration,
}

pub(crate) fn cancelled_error() -> io::Error {
    io::Error::other("cancelled")
}

pub(crate) fn connect(
    socket: &Path,
    patience: Patience,
    cancel: Option<&Wake>,
) -> io::Result<UnixStream> {
    let deadline = Instant::now() + patience.deadline;
    loop {
        if cancel.is_some_and(Wake::is_set) {
            return Err(cancelled_error());
        }
        match ko_sys::sock::connect_blocking(socket) {
            Err(error)
                if error.kind() == io::ErrorKind::WouldBlock && Instant::now() < deadline =>
            {
                std::thread::sleep(patience.retry);
            }
            connected => return connected,
        }
    }
}

verus! {

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Backoff {
    ms: u64,
}

impl Backoff {
    pub closed spec fn value(self) -> u64 { self.ms }

    pub open spec fn wf(self) -> bool { 100 <= self.value() <= 2000 }

    pub(crate) open spec fn nanoseconds(self) -> u64 { (self.value() * 1_000_000) as u64 }

    pub open spec fn next_value(self) -> u64 {
        if 2 * self.value() <= 2000 { (2 * self.value()) as u64 } else { 2000 }
    }

    #[cfg(any(all(target_vendor = "apple", feature = "tls"), test, verus_keep_ghost))]
    pub(crate) fn nanos(self) -> (ns: u64)
        requires self.wf(),
        ensures ns == self.nanoseconds(),
    {
        self.ms * 1_000_000
    }

    pub fn first() -> (backoff: Self)
        ensures backoff.value() == 100, backoff.wf(),
    {
        Self { ms: 100 }
    }

    pub fn after(self) -> (backoff: Self)
        requires self.wf(),
        ensures backoff.wf(), backoff.value() == self.next_value(),
    {
        let doubled = self.ms * 2;
        Self { ms: if doubled <= 2000 { doubled } else { 2000 } }
    }
}

}

impl Backoff {
    pub fn duration(self) -> Duration {
        Duration::from_millis(self.ms)
    }
}

pub(crate) fn absent(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_backoff_doubles_up_to_its_last_value() {
        let mut backoff = Backoff::first();
        let mut seen = Vec::new();
        for _ in 0..7 {
            seen.push(backoff.duration().as_millis());
            backoff = backoff.after();
        }
        assert_eq!(seen, [100, 200, 400, 800, 1600, 2000, 2000]);
    }
}
