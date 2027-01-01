use std::collections::HashMap;
use std::io;
use std::os::unix::net::UnixStream;
use std::sync::Arc;
use std::sync::mpsc::{Receiver, Sender, channel};

use ko_sys::event::{Interest, Poll, Token, Wake};
use ko_wire::protocol::Person;

use crate::server::{Origin, Verified};

#[derive(Debug)]
enum Entry {
    Looking(Vec<UnixStream>),
    Known(Person),
}

// The persons of other accounts. A directory service can be slow, so a thread looks each one up.
#[derive(Debug)]
pub(crate) struct Accounts {
    entries: HashMap<u32, Entry>,
    lookup: fn(u32) -> Person,
    sender: Sender<(u32, Person)>,
    receiver: Receiver<(u32, Person)>,
    wake: Arc<Wake>,
    token: Token,
}

impl Accounts {
    pub(crate) fn new(poll: &mut Poll, lookup: fn(u32) -> Person) -> io::Result<Accounts> {
        let wake = Arc::new(Wake::new()?);
        let (sender, receiver) = channel();
        Ok(Accounts {
            entries: HashMap::new(),
            lookup,
            sender,
            receiver,
            token: poll.watch(wake.fd(), Interest::Read),
            wake,
        })
    }

    pub(crate) fn token(&self) -> Token {
        self.token
    }

    /// None keeps the stream until `found`, or closes it when no thread starts.
    pub(crate) fn admit(&mut self, uid: u32, stream: UnixStream) -> Option<Verified> {
        match self.entries.get_mut(&uid) {
            Some(Entry::Known(person)) => Verified::new(stream, Origin::Account(person.clone())),
            Some(Entry::Looking(waiting)) => {
                waiting.push(stream);
                None
            }
            None => {
                let (lookup, sender, wake) =
                    (self.lookup, self.sender.clone(), Arc::clone(&self.wake));
                let started = std::thread::Builder::new().spawn(move || {
                    if sender.send((uid, lookup(uid))).is_ok() {
                        wake.wake();
                    }
                });
                if started.is_ok() {
                    self.entries.insert(uid, Entry::Looking(vec![stream]));
                }
                None
            }
        }
    }

    pub(crate) fn found(&mut self, accepted: &mut Vec<Verified>) {
        self.wake.drain();
        while let Ok((uid, person)) = self.receiver.try_recv() {
            if let Some(Entry::Looking(waiting)) = self.entries.insert(uid, Entry::Known(person)) {
                for stream in waiting {
                    accepted.extend(self.admit(uid, stream));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ko_sys::event::{Events, Mode};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    static LOOKUPS: AtomicUsize = AtomicUsize::new(0);

    fn lookup(uid: u32) -> Person {
        LOOKUPS.fetch_add(1, Ordering::SeqCst);
        ana(uid)
    }

    fn ana(_: u32) -> Person {
        Person {
            login: "ana".to_owned().try_into().unwrap(),
            name: None,
            owner: false,
        }
    }

    #[test]
    fn the_streams_of_another_account_wait_for_one_lookup() {
        let mut poll = Poll::new();
        let mut accounts = Accounts::new(&mut poll, lookup).unwrap();
        let mut peers = Vec::new();
        let mut stream = || {
            let (ours, theirs) = UnixStream::pair().unwrap();
            peers.push(theirs);
            ours
        };
        let uid = 4_000_000_000;
        assert!(accounts.admit(uid, stream()).is_none());
        assert!(accounts.admit(uid, stream()).is_none());

        let deadline = poll.timer();
        poll.start(deadline, Duration::from_secs(5), None).unwrap();
        let mut events = Events::default();
        let mut accepted = Vec::new();
        while accepted.is_empty() && poll.is_active(deadline) {
            poll.turn(Mode::Wait, &mut events).unwrap();
            if events.ready().iter().any(|r| r.token == accounts.token()) {
                accounts.found(&mut accepted);
            }
        }
        accepted.extend(accounts.admit(uid, stream()));

        let origin = Origin::Account(ana(uid));
        let origins: Vec<_> = accepted.into_iter().map(|v| v.into_parts().1).collect();
        assert_eq!(
            (origins, LOOKUPS.load(Ordering::SeqCst)),
            (vec![origin; 3], 1)
        );
    }
}
