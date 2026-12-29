use std::io::{self, Write};
use std::path::Path;
use std::process::ExitCode;
use std::time::Duration;

use ko_app_broker::{admission::Programs, supervisor};

fn main() -> ExitCode {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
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
