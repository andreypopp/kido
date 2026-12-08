use std::io::{self, IsTerminal};
use std::os::unix::ffi::OsStringExt;
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, ExitCode};

use clap::Args;
use clap_complete::engine::ArgValueCompleter;
use ko_client::runtimes::{self, Up};
use ko_client::wire::Caller;
use ko_config::values::RuntimeName;
use ko_server::config::variable;
use ko_shell::enter::{self, Enter, Mode, PageCommand, TokenSource};
use ko_shell::session::{self, End};
use ko_wire::ids::{InvalidId, PaneId};

use crate::{Target, assignment, complain, invoked, say, target};

fn pane_id(text: &str) -> Result<PaneId, String> {
    text.parse().map_err(|error: InvalidId| error.to_string())
}

#[derive(Debug, Args)]
pub(crate) struct EnterArgs {
    /// Where the runtime's socket is reached from here. Without it, the socket and the token
    /// file are in the runtime's directory.
    #[arg(long, value_name = "PATH", conflicts_with = "prepare")]
    socket: Option<PathBuf>,
    /// The pane that the program belongs to.
    #[arg(long, value_name = "PANE", value_parser = pane_id, add = ArgValueCompleter::new(crate::complete::panes), required_unless_present_any = ["prepare", "exec", "watch"], conflicts_with_all = ["prepare", "exec", "watch"])]
    pane: Option<PaneId>,
    /// A private file with the pane's token, which ko enter reads and removes. Without it,
    /// the token is KO_PANE_TOKEN in the environment.
    #[arg(long, value_name = "FILE", requires = "socket")]
    token_file: Option<PathBuf>,
    /// The runtime of the pane.
    #[arg(long, value_name = "NAME", add = ArgValueCompleter::new(crate::complete::runtimes), required_unless_present_any = ["exec", "watch"], conflicts_with_all = ["exec", "watch"])]
    runtime: Option<RuntimeName>,
    /// The runtime directory tag. Default: the runtime name.
    #[arg(long, value_name = "TAG", conflicts_with_all = ["exec", "watch"])]
    tag: Option<ko_config::values::RuntimeTag>,
    /// The runtime's directory, when the socket is not given. Default: a private directory
    /// of this user for the runtime.
    #[arg(long, value_name = "DIR", conflicts_with_all = ["socket", "token_file"])]
    dir: Option<PathBuf>,
    /// Make the runtime's directory ready, remove what an earlier link left in it, and print
    /// it and the version of this ko, one for each line.
    #[arg(long, conflicts_with_all = ["cwd", "env", "command", "exec", "watch"])]
    prepare: bool,
    /// Run the command of an exec session. The server's first frame names it; its frames come
    /// in on stdin, and the command's output and exit go out as frames on stdout. The end of
    /// stdin cancels the command: SIGTERM to its process group, SIGKILL after the escalation.
    #[arg(long, conflicts_with_all = ["watch", "socket", "pane", "token_file", "dir", "prepare", "cwd", "env", "command"])]
    exec: bool,
    #[arg(long, value_name = "GRACE_MS", conflicts_with_all = ["exec", "watch", "prepare"])]
    page: Option<u64>,
    #[arg(long, requires = "page")]
    direct: bool,
    /// Wait until stdin ends, then exit.
    #[arg(long, conflicts_with_all = ["exec", "socket", "pane", "token_file", "dir", "prepare", "cwd", "env", "command"])]
    watch: bool,
    /// The directory to start in.
    #[arg(long, value_name = "DIR")]
    cwd: Option<PathBuf>,
    /// A variable for the program; repeatable.
    #[arg(long = "env", value_name = "K=V", value_parser = assignment)]
    env: Vec<(String, String)>,
    /// The command, after --. Without it, the primed login shell.
    #[arg(last = true, value_name = "CMD")]
    command: Vec<String>,
}

#[derive(Debug, Args)]
pub(crate) struct RuntimeExecArgs {
    /// The runtime of the pane.
    #[arg(value_name = "NAME", add = ArgValueCompleter::new(crate::complete::runtimes))]
    name: RuntimeName,
    /// The program to run when the runtime is up, after --.
    #[arg(last = true, required = true, value_name = "ARGV")]
    argv: Vec<String>,
}

pub(crate) fn enter(args: EnterArgs) -> ExitCode {
    let EnterArgs {
        socket,
        pane,
        token_file,
        runtime,
        tag,
        dir,
        prepare,
        exec,
        page,
        direct,
        watch,
        cwd,
        env,
        command,
    } = args;
    if watch {
        session::watch();
        return ExitCode::SUCCESS;
    }
    let inherited = std::env::vars_os()
        .map(|(name, value)| variable(&name.into_vec(), &value.into_vec()))
        .collect::<Vec<_>>();
    if exec {
        return match session::run(inherited) {
            Ok(End::Reported) => ExitCode::SUCCESS,
            Ok(End::Cancelled) => ExitCode::FAILURE,
            Err(failure) => {
                complain(format_args!("ko enter: {failure}"));
                ExitCode::from(failure.status())
            }
        };
    }
    let mode = if let Some(ms) = page {
        Mode::Page {
            escalation: std::time::Duration::from_millis(ms),
            command: if direct {
                PageCommand::Direct(command)
            } else {
                PageCommand::Shell(command)
            },
        }
    } else {
        Mode::Terminal { argv: command }
    };
    let Some(runtime) = runtime else {
        return crate::fail("enter", "--runtime is required");
    };
    let tag = tag.unwrap_or_else(|| ko_config::values::RuntimeTag::new(runtime.clone(), None));
    let remote = |dir| {
        enter::remote_dir(
            &tag,
            dir,
            std::env::var("XDG_RUNTIME_DIR").ok().as_deref(),
            ko_sys::sock::uid(),
        )
    };
    if prepare {
        let remote = remote(dir);
        if let Err(error) = enter::prepare(&remote) {
            return crate::fail("enter", error);
        }
        let Some(dir) = remote.dir.to_str() else {
            return crate::fail("enter", "the runtime directory is not UTF-8");
        };
        say(dir);
        say(&ko_wire::protocol::json(&ko_wire::protocol::version()));
        return ExitCode::SUCCESS;
    }
    let Some(pane) = pane else {
        return crate::fail("enter", "--pane is required");
    };
    let (socket, token) = match (socket, token_file) {
        (Some(socket), Some(file)) => (socket, TokenSource::File(file)),
        (Some(socket), None) => (
            socket,
            TokenSource::Environment(std::env::var("KO_PANE_TOKEN").ok()),
        ),
        (None, _) => {
            let remote = remote(dir);
            (remote.socket(), TokenSource::File(remote.token_file(pane)))
        }
    };
    let Some(token) = enter::token(&token) else {
        return crate::fail("enter", "no token");
    };
    let caller = Caller {
        pane,
        token: token.clone(),
    };
    let enter = Enter {
        socket: socket.clone(),
        pane,
        token,
        runtime,
        cwd,
        env,
        mode,
    };
    match enter::run(&enter, &invoked(), &inherited) {
        Ok(ko_sys::pid::Exit::Exited(code)) => ExitCode::from(u8::try_from(code).unwrap_or(1)),
        Ok(ko_sys::pid::Exit::Signaled(signal)) => {
            ExitCode::from(u8::try_from(128 + signal).unwrap_or(1))
        }
        Err(failure) if matches!(enter.mode, Mode::Page { .. }) => {
            let status = match &failure {
                enter::Failure::Page(error) => error.status(),
                _ => 1,
            };
            complain(format_args!("ko enter: {failure}"));
            ExitCode::from(status)
        }
        Err(failure) => crate::fail_before_program("enter", failure, &socket, Some(&caller)),
    }
}

pub(crate) fn runtime_exec(args: RuntimeExecArgs, server: Option<PathBuf>) -> ExitCode {
    let RuntimeExecArgs { name, argv } = args;
    let Target { dir, caller } = target(server);
    let stop = |message: String| {
        let message = format!("runtime {name}: {message}");
        if io::stderr().is_terminal() {
            complain(format_args!("\x1b[31m{message}\x1b[0m"));
        } else {
            complain(&message);
        }
        crate::keep_failed_pane(&dir.join("socket"), caller.as_ref());
        ExitCode::FAILURE
    };
    let mut shown = || say(&format!("starting runtime {name}"));
    match runtimes::bring_up(&dir, caller.clone(), &name, &mut shown) {
        Up::Up => {}
        Up::Failed(message) => return stop(message),
        Up::StillStarting => return stop("still starting".to_owned()),
    }
    let Some((program, rest)) = argv.split_first() else {
        return stop("no program".to_owned());
    };
    let error = Command::new(program)
        .args(rest)
        .env_remove("KO_SOCKET")
        .env_remove("KO_PANE")
        .env_remove("KO_PANE_TOKEN")
        .exec();
    stop(format!("{program}: {error}"))
}
