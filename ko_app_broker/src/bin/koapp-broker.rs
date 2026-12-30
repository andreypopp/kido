use std::io::{self, Write};
use std::path::Path;
use std::process::ExitCode;
use std::time::Duration;

use ko_app_broker::{admission::Programs, storage, supervisor};

fn main() -> ExitCode {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if let [mode] = args.as_slice()
        && mode == "--storage"
    {
        return match (|| {
            let socket = ko_sys::fd::inherited(3)?;
            let lock = ko_sys::fd::inherited(4)?;
            let data = ko_sys::fd::inherited(5)?;
            storage::storage_child(
                socket.into(),
                lock.into(),
                data.into(),
                Duration::from_secs(10),
                Duration::from_secs(10),
            )
        })() {
            Ok(()) => ExitCode::SUCCESS,
            Err(_) => ExitCode::FAILURE,
        };
    }
    let [ko, node, gate, host] = args.as_slice() else {
        let _ = writeln!(io::stderr().lock(), "usage: koapp-broker KO NODE GATE HOST");
        return ExitCode::from(124);
    };
    let programs = Programs {
        ko: Path::new(ko),
        node: Path::new(node),
        gate: Path::new(gate),
    };
    match supervisor::run(
        programs,
        Path::new(host),
        Duration::from_secs(10),
        Duration::from_secs(300),
        Duration::from_secs(10),
        Duration::from_secs(5),
    ) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            let _ = writeln!(io::stderr().lock(), "koapp-broker: {error}");
            ExitCode::FAILURE
        }
    }
}
