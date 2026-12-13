use ko_pane_wire::resume::{Report, ResumeDir};
use ko_sys::pid::{Pid, StartTime};

use crate::pane::{Body, Pane};
use crate::saved::SavedCommand;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Owner {
    pid: Pid,
    start: StartTime,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TerminalResume {
    owner: Owner,
    pub(crate) command: SavedCommand,
}

fn apply(
    resume: &mut Option<TerminalResume>,
    pid: u32,
    owner: Option<Owner>,
    report: Option<Report>,
) -> bool {
    let next = match (report, owner) {
        (Some(Report::Set { argv, cwd }), Some(owner)) => Some(TerminalResume {
            owner,
            command: SavedCommand { argv, cwd },
        }),
        _ if resume
            .as_ref()
            .is_some_and(|record| record.owner.pid.get().unsigned_abs() == pid) =>
        {
            None
        }
        _ => return false,
    };
    if *resume == next {
        return false;
    }
    *resume = next;
    true
}

fn expire(resume: &mut Option<TerminalResume>, session: Option<Pid>) -> bool {
    if resume.as_ref().is_some_and(|record| {
        session.and_then(|session| record.owner.pid.start_time(session)) != Some(record.owner.start)
    }) {
        *resume = None;
        true
    } else {
        false
    }
}

pub(crate) fn report(pane: &mut Pane, raw: u32, mut report: Option<Report>) -> bool {
    let session = pane.child_pid();
    let owner = if matches!(report, Some(Report::Set { .. })) {
        Pid::new(i64::from(raw))
            .zip(session)
            .and_then(|(pid, session)| pid.start_time(session).map(|start| Owner { pid, start }))
    } else {
        None
    };
    if let (Some(Report::Set { cwd, .. }), Some(owner)) = (&mut report, owner) {
        *cwd = cwd.take().or_else(|| {
            session
                .and_then(|session| owner.pid.session_cwd(session))
                .and_then(|path| path.into_os_string().into_string().ok())
                .and_then(|path| ResumeDir::try_from(path).ok())
        });
    }
    let Body::Terminal { resume, .. } = pane.body_mut() else {
        return false;
    };
    apply(resume, raw, owner, report)
}

pub(crate) fn reap(pane: &mut Pane) -> bool {
    let session = pane.child_pid();
    let Body::Terminal { resume, .. } = pane.body_mut() else {
        return false;
    };
    expire(resume, session)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ko_pane_wire::resume::ResumeArgv;
    use ko_sys::pid::{Exit, Waited};
    use ko_sys::{fd, spawn};
    use std::io::Read;
    use std::os::fd::AsFd;
    use std::path::Path;
    use std::time::{Duration, Instant};

    #[test]
    fn replacement_clear_rejection_and_owner_end() {
        let mut children = Vec::new();
        for _ in 0..2 {
            let (mut reader, output) = std::io::pipe().unwrap();
            let (input, release) = std::io::pipe().unwrap();
            let pid = spawn::program(
                Path::new("/usr/bin/perl"),
                &["-e", "use POSIX; $|=1; POSIX::setsid(); print q(x); <>;"],
                &[(input.as_fd(), 0), (output.as_fd(), 1)],
                spawn::Env::Inherit,
                None,
            )
            .unwrap();
            drop(input);
            drop(output);
            assert_eq!(
                fd::wait(
                    reader.as_fd(),
                    fd::Want::Read,
                    None,
                    Some(Duration::from_secs(5))
                )
                .unwrap(),
                fd::Waited::Ready
            );
            reader.read_exact(&mut [0]).unwrap();
            children.push((
                Owner {
                    pid,
                    start: pid.start_time(pid).unwrap(),
                },
                release,
            ));
        }
        let a = children[0].0;
        let b = children[1].0;
        let set = || {
            Some(Report::Set {
                argv: ResumeArgv::try_from(vec!["prog".into()]).unwrap(),
                cwd: None,
            })
        };
        let mut record = None;
        assert!(apply(
            &mut record,
            a.pid.get().unsigned_abs(),
            Some(a),
            set()
        ));
        assert!(apply(
            &mut record,
            b.pid.get().unsigned_abs(),
            Some(b),
            set()
        ));
        assert_eq!(record.as_ref().unwrap().owner, b);
        assert!(!apply(
            &mut record,
            a.pid.get().unsigned_abs(),
            Some(a),
            Some(Report::Clear)
        ));
        assert!(!apply(
            &mut record,
            a.pid.get().unsigned_abs(),
            Some(a),
            None
        ));
        assert!(!expire(&mut record, Some(b.pid)));
        assert!(apply(
            &mut record,
            b.pid.get().unsigned_abs(),
            Some(b),
            None
        ));
        assert_eq!(record, None);
        assert!(apply(
            &mut record,
            b.pid.get().unsigned_abs(),
            Some(b),
            set()
        ));
        let (_, release) = children.pop().unwrap();
        drop(release);
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if b.pid.try_wait().unwrap() == Waited::Ended(Exit::Exited(0)) {
                break;
            }
            assert!(Instant::now() < deadline, "owner did not exit");
            std::thread::yield_now();
        }
        assert!(expire(&mut record, Some(b.pid)));
        assert_eq!(record, None);
        let (_, release) = children.pop().unwrap();
        drop(release);
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if a.pid.try_wait().unwrap() == Waited::Ended(Exit::Exited(0)) {
                break;
            }
            assert!(Instant::now() < deadline, "owner did not exit");
            std::thread::yield_now();
        }
    }
}
