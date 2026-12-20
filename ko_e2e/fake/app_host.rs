use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use ko_wire::http::{self, Parsed, Policy, Status};
use ko_wire::protocol::webview::{ATTACH_LINE_MAX, AttachHost, AttachStub};
use ko_wire::protocol::{decode, json};

fn next(reader: &mut BufReader<UnixStream>) -> io::Result<Option<AttachStub>> {
    let mut line = Vec::new();
    if reader
        .take((ATTACH_LINE_MAX + 1) as u64)
        .read_until(b'\n', &mut line)?
        == 0
    {
        return Ok(None);
    }
    let line = line
        .strip_suffix(b"\n")
        .ok_or_else(|| io::Error::other("unterminated attach record"))?;
    decode(line).map(Some).map_err(io::Error::other)
}

fn send(stream: &mut UnixStream, message: AttachHost) -> io::Result<()> {
    writeln!(stream, "{}", json(&message))
}

fn reply(stream: &mut UnixStream, body: &[u8]) -> io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    stream.set_write_timeout(Some(Duration::from_secs(5)))?;
    let mut bytes = Vec::new();
    let mut scanned = 0;
    loop {
        let mut chunk = [0; 4096];
        let count = stream.read(&mut chunk)?;
        if count == 0 {
            return Ok(());
        }
        bytes.extend_from_slice(&chunk[..count]);
        match http::parse_head(&bytes, &mut scanned) {
            Parsed::Partial => {}
            Parsed::Complete { .. } => {
                return stream.write_all(&http::response(Status::Ok, &[], body, Policy::Control));
            }
            _ => return Err(io::Error::other("bad request head")),
        }
    }
}

fn tree(mut stream: UnixStream, dir: &Path, n: usize, host_socket: &Path) -> io::Result<()> {
    let mut reader = BufReader::new(stream.try_clone()?);
    let Some(record) = next(&mut reader)? else {
        return Err(io::Error::other("expected attach record"));
    };
    let AttachStub::Attach { args, .. } = &record else {
        return Err(io::Error::other("expected attach record"));
    };
    fs::write(dir.join(format!("attach-{n}.json")), json(&record))?;
    if args.first().is_some_and(|arg| arg == "drop") {
        match File::create_new(host_socket.with_extension("dropped")) {
            Ok(_) => return fs::remove_file(host_socket),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error),
        }
    }
    if args == &["hold-socket"] {
        while next(&mut reader)?.is_some() {}
        return fs::write(dir.join(format!("ended-{n}")), "");
    }
    let socket = dir.join(format!("tree-{n}.sock"));
    if socket.as_os_str().len() > 103 {
        return Err(io::Error::other(format!(
            "tree socket exceeds 103 bytes: {}",
            socket.display()
        )));
    }
    let listener = UnixListener::bind(&socket)?;
    std::thread::spawn(move || {
        let body = format!("tree {n}");
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else {
                break;
            };
            let _ = reply(&mut stream, body.as_bytes());
        }
    });
    let offer = AttachHost::Socket {
        path: socket.to_string_lossy().into_owned(),
    };
    if args == &["drain-exit"] {
        let exit = AttachHost::Exit {
            code: 4,
            message: "x".repeat(16 * 1024),
        };
        let records = format!("{}\n{}\n", json(&offer), json(&exit));
        return stream.write_all(records.as_bytes());
    }
    send(&mut stream, offer)?;
    let mut status = File::create(dir.join(format!("status-{n}")))?;
    for _ in 0..2 {
        let Some(record) = next(&mut reader)? else {
            return Ok(());
        };
        writeln!(status, "{}", json(&record))?;
    }
    for arg in args {
        let (command, value) = arg.split_once(':').unwrap_or((arg, ""));
        let record = match command {
            "drop" => continue,
            "show" => AttachHost::Show {
                path: value.to_owned().try_into().map_err(io::Error::other)?,
            },
            "hide" => AttachHost::Hide {},
            "output" => AttachHost::Output {
                data: value.to_owned(),
            },
            "exit" => {
                let (code, message) = value
                    .split_once(':')
                    .ok_or_else(|| io::Error::other("expected code and message"))?;
                AttachHost::Exit {
                    code: code.parse().map_err(io::Error::other)?,
                    message: message.to_owned(),
                }
            }
            "restart" => AttachHost::Restart {
                args: value.split(',').map(str::to_owned).collect(),
                env: BTreeMap::from([("MARK".to_owned(), "restarted".to_owned())]),
            },
            "die" => {
                let _ = writeln!(io::stderr().lock(), "fake host died");
                std::process::exit(1);
            }
            "wait" => break,
            _ => return Err(io::Error::other(format!("unknown host command {command}"))),
        };
        send(&mut stream, record)?;
    }
    while let Some(record) = next(&mut reader)? {
        writeln!(status, "{}", json(&record))?;
    }
    fs::remove_file(socket)?;
    fs::write(dir.join(format!("ended-{n}")), "")
}

pub(crate) fn run(program: &str, args: &[String]) -> io::Result<()> {
    let Some((arg, path)) = args
        .first()
        .filter(|_| args.len() == 1)
        .and_then(|arg| arg.strip_prefix("--ko-host=").map(|path| (arg, path)))
    else {
        return writeln!(
            io::stdout().lock(),
            "ARGS:{}\nMARK:{}\nOLD:{:?}",
            args.join(" "),
            std::env::var("MARK").unwrap_or_default(),
            std::env::var_os("OLD")
        );
    };
    let root = Path::new(path)
        .parent()
        .ok_or_else(|| io::Error::other("no host socket directory"))?;
    let pid = std::process::id();
    let record = root.join(format!("host-{pid}"));
    let trees = root.join(pid.to_string());
    fs::create_dir(&trees)?;
    fs::write(&record, serde_json::json!({"pid": pid, "argv": [program, arg], "env": std::env::vars().collect::<BTreeMap<_, _>>()}).to_string())?;
    let listener = UnixListener::bind(path)?;
    listener.set_nonblocking(true)?;
    let deadline = Instant::now() + Duration::from_secs(5);
    let first = loop {
        match listener.accept() {
            Ok((stream, _)) => break stream,
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                let left = deadline.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    return Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "first attach connection",
                    ));
                }
                std::thread::sleep(left.min(Duration::from_millis(10)));
            }
            Err(error) => return Err(error),
        }
    };
    first.set_nonblocking(false)?;
    listener.set_nonblocking(false)?;
    let active = Arc::new(AtomicUsize::new(0));
    for (index, stream) in std::iter::once(Ok(first))
        .chain(listener.incoming())
        .enumerate()
    {
        let stream = stream?;
        active.fetch_add(1, Ordering::SeqCst);
        let active = Arc::clone(&active);
        let trees = trees.clone();
        let host_socket = Path::new(path).to_owned();
        std::thread::spawn(move || {
            if let Err(error) = tree(stream, &trees, index + 1, &host_socket) {
                let _ = writeln!(io::stderr().lock(), "fake host: {error}");
                std::process::exit(1);
            }
            if active.fetch_sub(1, Ordering::SeqCst) == 1 {
                std::process::exit(0);
            }
        });
    }
    Ok(())
}
