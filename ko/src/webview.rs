use std::io::{self, IsTerminal, Write};
use std::os::fd::AsFd;
use std::path::PathBuf;
use std::process::ExitCode;

use clap::{Args, Subcommand};
use ko_pane_wire::frame::OwnedWebviewPath;
use ko_pane_wire::webview::{Command, encode};

#[derive(Debug, Args)]
pub(crate) struct WebviewArgs {
    #[command(subcommand)]
    command: WebviewCommand,
}

#[derive(Debug, Subcommand)]
enum WebviewCommand {
    /// Show the page in this pane.
    Enter {
        /// The page's path, with an initial slash. Defaults to /.
        #[arg(long, value_name = "P")]
        path: Option<String>,
    },
    /// Show the terminal content of this pane.
    Leave,
    /// Serve this pane's page from a program that the panes of its session share.
    Attach {
        /// The app's part of the shared program's key.
        #[arg(long, value_name = "KEY")]
        key: String,
        /// A variable of the stub's environment that the shared program also gets.
        #[arg(long = "host-env", value_name = "NAME", value_parser = |name: &str| {
            match name {
                "PATH" | "KO_PANE" | "KO_PANE_TOKEN" | "KO_SOCKET" => {
                    Err(format!("{name} cannot be passed to the shared program"))
                }
                _ => Ok(name.to_owned()),
            }
        })]
        host_env: Vec<String>,
        /// The app's launcher: a name on PATH or an absolute path.
        #[arg(long, value_name = "NAME")]
        program: String,
        /// The app's arguments, after --.
        #[arg(last = true, value_name = "ARG")]
        args: Vec<String>,
    },
    /// Forward the pane's HTTP requests and WebSockets to a unix socket.
    Serve {
        /// The program's HTTP unix socket.
        #[arg(long, value_name = "PATH")]
        socket: PathBuf,
    },
}

pub(crate) fn run(args: WebviewArgs, server: Option<PathBuf>) -> ExitCode {
    let result = match args.command {
        WebviewCommand::Enter { path } => {
            let checked = match OwnedWebviewPath::try_from(path.unwrap_or_else(|| "/".to_owned())) {
                Ok(path) => path,
                Err(error) => return crate::fail("webview enter", error),
            };
            io::stdout()
                .lock()
                .write_all(&encode(&Command::Enter(checked)))
        }
        WebviewCommand::Leave => io::stdout().lock().write_all(&encode(&Command::Leave)),
        WebviewCommand::Attach {
            key,
            host_env,
            program,
            args,
        } => {
            let target = crate::target(server);
            let Some(caller) = target.caller else {
                let _ = crate::fail("webview attach", "requires a pane identity");
                return ExitCode::from(6);
            };
            let cwd = match std::env::current_dir() {
                Ok(cwd) => cwd,
                Err(error) => return crate::fail("webview attach", error),
            };
            let attach = ko_shell::attach::Attach {
                dir: target.dir,
                caller,
                key,
                host_env,
                program,
                args,
                cwd,
                exe: crate::invoked(),
                xdg_runtime_dir: std::env::var("XDG_RUNTIME_DIR").ok(),
                home: ko_wire::local::home(),
                env: std::env::vars_os()
                    .filter_map(|(name, value)| {
                        Some((name.into_string().ok()?, value.into_string().ok()?))
                    })
                    .collect(),
                terminal: io::stdout().is_terminal(),
            };
            return match ko_shell::attach::run(&attach) {
                Ok(exit) => {
                    if !exit.message.is_empty()
                        && let Err(error) = writeln!(io::stderr().lock(), "{}", exit.message)
                    {
                        return crate::fail("webview attach", error);
                    }
                    ExitCode::from(exit.code)
                }
                Err(error) => crate::fail("webview attach", error),
            };
        }
        WebviewCommand::Serve { socket } => {
            let target = crate::target(server);
            let Some(caller) = target.caller else {
                let _ = crate::fail("webview serve", "requires a pane identity");
                return ExitCode::from(6);
            };
            ko_client::webview::serve(
                &target.dir,
                caller,
                &socket,
                io::stdin().as_fd(),
                |status| writeln!(io::stdout().lock(), "{}", ko_wire::protocol::json(&status)),
            )
        }
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => crate::fail("webview", error),
    }
}

#[cfg(test)]
mod tests {
    use clap::{Parser, error::ErrorKind};

    #[test]
    fn attach_rejects_reserved_host_env_names() {
        for name in ["PATH", "KO_PANE", "KO_PANE_TOKEN", "KO_SOCKET"] {
            let error = crate::Cli::try_parse_from([
                "ko",
                "webview",
                "attach",
                "--key",
                "test",
                "--host-env",
                name,
                "--program",
                "example",
            ])
            .unwrap_err();
            assert_eq!(error.kind(), ErrorKind::ValueValidation);
            assert!(error.to_string().contains(name));
        }
    }
}
