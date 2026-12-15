use std::io;
use std::os::fd::{AsFd, AsRawFd, BorrowedFd, FromRawFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::net::UnixStream;
use std::path::Path;

#[cfg(not(target_os = "ios"))]
use crate::pid::Pid;
use crate::retry::{check, check_size, retry};

pub const SUN_PATH_MAX: usize = 103;

pub fn peer_closed(fd: BorrowedFd<'_>) -> bool {
    let mut byte = 0u8;
    // SAFETY: byte is writable for one byte, and fd is open for the borrow; MSG_PEEK consumes nothing.
    let count = unsafe {
        libc::recv(
            fd.as_raw_fd(),
            (&raw mut byte).cast(),
            1,
            libc::MSG_PEEK | libc::MSG_DONTWAIT,
        )
    };
    match count {
        0 => true,
        count if count > 0 => false,
        _ => !matches!(
            io::Error::last_os_error().kind(),
            io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
        ),
    }
}

fn set(fd: BorrowedFd<'_>, option: libc::c_int, value: usize) -> io::Result<()> {
    let value = libc::c_int::try_from(value).map_err(|_| {
        io::Error::new(io::ErrorKind::InvalidInput, "socket option value too large")
    })?;
    // SAFETY: value is a c_int, the type that SO_SNDBUF, SO_RCVBUF and SO_NOSIGPIPE take.
    check(unsafe {
        libc::setsockopt(
            fd.as_raw_fd(),
            libc::SOL_SOCKET,
            option,
            (&raw const value).cast(),
            libc::socklen_t::try_from(size_of::<libc::c_int>()).unwrap_or(4),
        )
    })?;
    Ok(())
}

pub fn send(fd: BorrowedFd<'_>, bytes: &[u8]) -> io::Result<usize> {
    #[cfg(target_os = "linux")]
    let flags = libc::MSG_NOSIGNAL;
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    // The ko_sys connect functions set SO_NOSIGPIPE at socket creation.
    let flags = 0;
    retry(|| {
        // SAFETY: fd is open for the borrow, and bytes is readable for its length.
        check_size(unsafe { libc::send(fd.as_raw_fd(), bytes.as_ptr().cast(), bytes.len(), flags) })
    })
}

fn suppress_sigpipe(fd: BorrowedFd<'_>) -> io::Result<()> {
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    set(fd, libc::SO_NOSIGPIPE, 1)?;
    #[cfg(target_os = "linux")]
    let _ = fd;
    Ok(())
}

pub fn connect_blocking(path: &Path) -> io::Result<UnixStream> {
    let socket = UnixStream::connect(path)?;
    suppress_sigpipe(socket.as_fd())?;
    Ok(socket)
}

pub fn connect_nonblocking(path: &Path) -> io::Result<UnixStream> {
    let bytes = path.as_os_str().as_bytes();
    // SAFETY: an all-zero sockaddr_un is valid.
    let mut address: libc::sockaddr_un = unsafe { std::mem::zeroed() };
    if bytes.contains(&0) || bytes.len() >= address.sun_path.len() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid socket path",
        ));
    }
    address.sun_family = libc::sa_family_t::try_from(libc::AF_UNIX).unwrap_or_default();
    for (slot, byte) in address.sun_path.iter_mut().zip(bytes) {
        *slot = libc::c_char::from_ne_bytes([*byte]);
    }
    // SAFETY: socket has no memory preconditions.
    let raw = check(unsafe { libc::socket(libc::AF_UNIX, libc::SOCK_STREAM, 0) })?;
    // SAFETY: raw is a new descriptor that nothing else owns.
    let socket = unsafe { OwnedFd::from_raw_fd(raw) };
    suppress_sigpipe(socket.as_fd())?;
    crate::fd::set_cloexec(socket.as_fd())?;
    crate::fd::set_nonblocking(socket.as_fd())?;
    let length = libc::socklen_t::try_from(size_of::<libc::sockaddr_un>()).unwrap_or(106);
    crate::retry::retry(|| {
        // SAFETY: address is a sockaddr_un of length bytes, and socket is open.
        check(unsafe {
            libc::connect(
                socket.as_raw_fd(),
                (&raw const address).cast::<libc::sockaddr>(),
                length,
            )
        })
        .map(drop)
    })?;
    Ok(UnixStream::from(socket))
}

pub fn connect_tcp(address: std::net::SocketAddr) -> io::Result<std::net::TcpStream> {
    let domain = if address.is_ipv4() {
        libc::AF_INET
    } else {
        libc::AF_INET6
    };
    let (mut v4, mut v6, raw) = crate::retry::retry(|| {
        // SAFETY: zeroed sockaddr_in and sockaddr_in6 are valid; socket has no memory preconditions.
        unsafe {
            Ok((
                std::mem::zeroed::<libc::sockaddr_in>(),
                std::mem::zeroed::<libc::sockaddr_in6>(),
                check(libc::socket(domain, libc::SOCK_STREAM, 0))?,
            ))
        }
    })?;
    // SAFETY: raw is a new descriptor with no other owner.
    let socket = unsafe { OwnedFd::from_raw_fd(raw) };
    suppress_sigpipe(socket.as_fd())?;
    crate::fd::set_cloexec(socket.as_fd())?;
    crate::fd::set_nonblocking(socket.as_fd())?;
    let (pointer, length) = match address {
        std::net::SocketAddr::V4(address) => {
            v4.sin_family = libc::sa_family_t::try_from(libc::AF_INET).unwrap_or_default();
            v4.sin_port = address.port().to_be();
            v4.sin_addr.s_addr = u32::from_ne_bytes(address.ip().octets());
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            {
                v4.sin_len = u8::try_from(size_of::<libc::sockaddr_in>()).unwrap_or_default();
            }
            (
                (&raw const v4).cast::<libc::sockaddr>(),
                size_of::<libc::sockaddr_in>(),
            )
        }
        std::net::SocketAddr::V6(address) => {
            v6.sin6_family = libc::sa_family_t::try_from(libc::AF_INET6).unwrap_or_default();
            v6.sin6_port = address.port().to_be();
            v6.sin6_addr.s6_addr = address.ip().octets();
            v6.sin6_flowinfo = address.flowinfo().to_be();
            v6.sin6_scope_id = address.scope_id();
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            {
                v6.sin6_len = u8::try_from(size_of::<libc::sockaddr_in6>()).unwrap_or_default();
            }
            (
                (&raw const v6).cast::<libc::sockaddr>(),
                size_of::<libc::sockaddr_in6>(),
            )
        }
    };
    let length = libc::socklen_t::try_from(length)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "socket address too large"))?;
    // SAFETY: pointer refers to the initialized address of length bytes for this call; socket is owned.
    let connected = check(unsafe { libc::connect(socket.as_raw_fd(), pointer, length) });
    if let Err(error) = connected
        && !matches!(
            error.raw_os_error(),
            Some(libc::EINTR | libc::EINPROGRESS | libc::EALREADY)
        )
    {
        return Err(error);
    }
    Ok(std::net::TcpStream::from(socket))
}

#[cfg(feature = "e2e")]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Buffers {
    pub send: usize,
    pub receive: usize,
}

#[cfg(feature = "e2e")]
pub fn buffers(fd: BorrowedFd<'_>) -> io::Result<Buffers> {
    let mut send: libc::c_int = 0;
    let mut receive: libc::c_int = 0;
    get(
        fd,
        OptionKey::new(libc::SOL_SOCKET, libc::SO_SNDBUF),
        &mut send,
    )?;
    get(
        fd,
        OptionKey::new(libc::SOL_SOCKET, libc::SO_RCVBUF),
        &mut receive,
    )?;
    Ok(Buffers {
        send: usize::try_from(send).map_err(|_| io::Error::from(io::ErrorKind::InvalidData))?,
        receive: usize::try_from(receive)
            .map_err(|_| io::Error::from(io::ErrorKind::InvalidData))?,
    })
}

pub fn set_send_buffer(fd: BorrowedFd<'_>, bytes: usize) -> io::Result<()> {
    set(fd, libc::SO_SNDBUF, bytes)
}

pub fn set_receive_buffer(fd: BorrowedFd<'_>, bytes: usize) -> io::Result<()> {
    set(fd, libc::SO_RCVBUF, bytes)
}

#[derive(Debug, Clone, Copy)]
struct OptionKey<T> {
    level: libc::c_int,
    option: libc::c_int,
    ty: std::marker::PhantomData<T>,
}

impl<T> OptionKey<T> {
    const fn new(level: libc::c_int, option: libc::c_int) -> Self {
        Self {
            level,
            option,
            ty: std::marker::PhantomData,
        }
    }
}

#[cfg(target_vendor = "apple")]
const PEER_CREDENTIALS: OptionKey<libc::xucred> =
    OptionKey::new(libc::SOL_LOCAL, libc::LOCAL_PEERCRED);
#[cfg(target_os = "linux")]
const PEER_CREDENTIALS: OptionKey<libc::ucred> =
    OptionKey::new(libc::SOL_SOCKET, libc::SO_PEERCRED);
#[cfg(target_os = "macos")]
const PEER_PID: OptionKey<libc::pid_t> = OptionKey::new(libc::SOL_LOCAL, libc::LOCAL_PEERPID);

fn get<T>(fd: BorrowedFd<'_>, key: OptionKey<T>, value: &mut T) -> io::Result<()> {
    let mut len = libc::socklen_t::try_from(size_of::<T>())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "socket option too large"))?;
    // SAFETY: the private typed constants pair level and option with T;
    // value is writable for len bytes.
    check(unsafe {
        libc::getsockopt(
            fd.as_raw_fd(),
            key.level,
            key.option,
            std::ptr::from_mut(value).cast(),
            &mut len,
        )
    })?;
    Ok(())
}

#[cfg(target_vendor = "apple")]
pub fn peer_uid(fd: BorrowedFd<'_>) -> io::Result<u32> {
    // SAFETY: an all-zero xucred is valid.
    let mut credentials: libc::xucred = unsafe { std::mem::zeroed() };
    get(fd, PEER_CREDENTIALS, &mut credentials)?;
    if credentials.cr_version != libc::XUCRED_VERSION {
        return Err(io::Error::from_raw_os_error(libc::EPROTO));
    }
    Ok(credentials.cr_uid)
}

#[cfg(target_os = "linux")]
fn credentials(fd: BorrowedFd<'_>) -> io::Result<libc::ucred> {
    let mut credentials = libc::ucred {
        pid: 0,
        uid: 0,
        gid: 0,
    };
    get(fd, PEER_CREDENTIALS, &mut credentials)?;
    Ok(credentials)
}

#[cfg(target_os = "linux")]
pub fn peer_uid(fd: BorrowedFd<'_>) -> io::Result<u32> {
    Ok(credentials(fd)?.uid)
}

pub fn uid() -> u32 {
    // SAFETY: getuid has no preconditions.
    unsafe { libc::getuid() }
}

#[cfg(target_os = "macos")]
pub fn peer_pid(fd: BorrowedFd<'_>) -> io::Result<Option<Pid>> {
    let mut pid: libc::pid_t = 0;
    get(fd, PEER_PID, &mut pid)?;
    Ok(Pid::new(i64::from(pid)))
}

#[cfg(target_os = "linux")]
pub fn peer_pid(fd: BorrowedFd<'_>) -> io::Result<Option<Pid>> {
    Ok(Pid::new(i64::from(credentials(fd)?.pid)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::fd::AsFd;
    use std::os::unix::net::UnixListener;

    #[cfg(not(target_os = "ios"))]
    const SIGPIPE_CHILD_DONE: &str = "sigpipe-child-done";

    #[cfg(not(target_os = "ios"))]
    #[test]
    fn socket_writes_after_peer_close_do_not_raise_sigpipe() {
        use crate::pid::{Exit, Waited};
        use crate::signal::Signal;
        use std::io::Read;
        use std::time::{Duration, Instant};

        let exe = std::env::current_exe().unwrap();
        let (mut output, writer) = io::pipe().unwrap();
        let child = crate::spawn::program(
            &exe,
            &[
                "--ignored",
                "--exact",
                "sock::tests::write_after_peer_close",
                "--nocapture",
            ],
            &[(writer.as_fd(), 1)],
            crate::spawn::Env::Inherit,
            None,
        )
        .unwrap();
        drop(writer);
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let status = child.try_wait().unwrap();
            if status != Waited::Running {
                assert_eq!(status, Waited::Ended(Exit::Exited(0)));
                break;
            }
            if Instant::now() >= deadline {
                child.signal(Signal::Kill).unwrap();
                panic!("the socket write test did not exit");
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        crate::fd::set_nonblocking(output.as_fd()).unwrap();
        let mut stdout = String::new();
        output.read_to_string(&mut stdout).unwrap();
        assert!(stdout.contains(SIGPIPE_CHILD_DONE), "{stdout}");
    }

    #[cfg(not(target_os = "ios"))]
    #[test]
    #[ignore = "changes SIGPIPE disposition in a separate process"]
    fn write_after_peer_close() {
        use crate::signal::{Signal, Signals};
        use std::io::Write;
        use std::net::TcpListener;
        use std::os::unix::fs::DirBuilderExt;
        use std::path::PathBuf;
        use std::time::{Duration, Instant, SystemTime};

        #[derive(Debug)]
        struct Scratch(PathBuf);

        impl Drop for Scratch {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }

        fn check_write(socket: BorrowedFd<'_>) {
            let deadline = Instant::now() + Duration::from_secs(2);
            while !peer_closed(socket) {
                assert!(Instant::now() < deadline, "the peer did not close");
                std::thread::sleep(Duration::from_millis(2));
            }
            loop {
                match send(socket, b"x") {
                    Err(error) if error.kind() == io::ErrorKind::BrokenPipe => break,
                    Err(error) if error.kind() != io::ErrorKind::ConnectionReset => {
                        panic!("unexpected write error: {error}");
                    }
                    _ => assert!(Instant::now() < deadline, "the write did not fail"),
                }
            }
        }

        drop(Signals::install(&[Signal::Pipe]).unwrap());
        {
            let stamp = SystemTime::UNIX_EPOCH.elapsed().unwrap().as_nanos();
            let dir = PathBuf::from(format!("/tmp/ko-sigpipe-{}-{stamp}", std::process::id()));
            std::fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
            let scratch = Scratch(dir);
            let path = scratch.0.join("socket");
            let listener = UnixListener::bind(&path).unwrap();
            let nonblocking = connect_nonblocking(&path).unwrap();
            let blocking = connect_blocking(&path).unwrap();
            for fd in [nonblocking.as_fd(), blocking.as_fd()] {
                drop(listener.accept().unwrap());
                check_write(fd);
            }
        }
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let socket = connect_tcp(listener.local_addr().unwrap()).unwrap();
        drop(listener.accept().unwrap());
        check_write(socket.as_fd());
        writeln!(io::stdout().lock(), "{SIGPIPE_CHILD_DONE}").unwrap();
    }

    #[test]
    fn tcp_connect_reaches_ipv4_and_ipv6_and_reports_refusal() {
        use crate::fd::{Waited, Want};
        use std::net::TcpListener;
        for address in ["127.0.0.1:0", "[::1]:0"] {
            let listener = TcpListener::bind(address).unwrap();
            let socket = connect_tcp(listener.local_addr().unwrap()).unwrap();
            assert_eq!(
                crate::fd::wait(
                    socket.as_fd(),
                    Want::Write,
                    None,
                    Some(std::time::Duration::from_secs(5))
                )
                .unwrap(),
                Waited::Ready
            );
            assert_eq!(socket.take_error().unwrap().map(|error| error.kind()), None);
            let (peer, _) = listener.accept().unwrap();
            assert_eq!(peer.peer_addr().unwrap(), socket.local_addr().unwrap());
        }
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        drop(listener);
        let refused = match connect_tcp(address) {
            Err(error) => error,
            Ok(socket) => {
                assert_eq!(
                    crate::fd::wait(
                        socket.as_fd(),
                        Want::Write,
                        None,
                        Some(std::time::Duration::from_secs(5))
                    )
                    .unwrap(),
                    Waited::Ready
                );
                socket.take_error().unwrap().unwrap()
            }
        };
        assert_eq!(refused.kind(), io::ErrorKind::ConnectionRefused);
    }

    #[test]
    fn a_socketpair_peer_is_this_user_and_this_process() {
        let (a, _b) = UnixStream::pair().unwrap();
        assert_eq!(peer_uid(a.as_fd()).unwrap(), uid());
        assert_eq!(peer_pid(a.as_fd()).unwrap(), None);
        set_send_buffer(a.as_fd(), 1 << 20).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn so_peercred_names_the_process_that_made_the_socketpair() {
        let (a, _b) = UnixStream::pair().unwrap();
        let credentials = credentials(a.as_fd()).unwrap();
        assert_eq!(credentials.uid, uid());
        assert_eq!(u32::try_from(credentials.pid).unwrap(), std::process::id());
    }

    #[test]
    fn a_nonblocking_connect_reaches_a_listener_and_refuses_a_missing_path() {
        let dir = std::path::PathBuf::from(format!("/tmp/ko-sock-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("socket");
        let listener = UnixListener::bind(&path).unwrap();
        let socket = connect_nonblocking(&path).unwrap();
        let (accepted, _) = listener.accept().unwrap();
        assert_eq!(peer_uid(accepted.as_fd()).unwrap(), uid());
        assert_eq!(peer_uid(socket.as_fd()).unwrap(), uid());
        assert_eq!(
            connect_nonblocking(&dir.join("absent")).unwrap_err().kind(),
            io::ErrorKind::NotFound
        );
        assert_eq!(
            connect_nonblocking(&dir.join("x".repeat(200)))
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidInput
        );
        std::fs::remove_dir_all(dir).unwrap();
    }
}
