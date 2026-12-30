use std::io::{self, Write};
use std::path::Path;
use std::process::ExitCode;
use std::time::Duration;

use ko_app_broker::{admission::Programs, storage, supervisor, tools::remove_abandoned};

fn main() -> ExitCode {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if let [mode, tools] = args.as_slice()
        && mode == "--storage"
    {
        return match (|| {
            let socket = ko_sys::fd::inherited(3)?;
            let lock = std::fs::File::from(ko_sys::fd::inherited(4)?);
            let data = ko_sys::fd::inherited(5)?;
            let held = lock.try_clone()?;
            let result = storage::storage_child(
                socket.into(),
                lock,
                data.into(),
                Duration::from_secs(10),
                Duration::from_secs(10),
            );
            // The end of the pane can kill the broker before it removes the tools socket.
            let removed =
                remove_abandoned(Path::new(tools), &held.metadata()?, Duration::from_secs(1));
            result.and(removed)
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
