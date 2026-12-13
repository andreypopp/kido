use std::ffi::OsString;
use std::io;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;

use ko_sys::file::is_executable;

use crate::bin_dir::{self, path_prepend_script};
use crate::prime::{self, Mode};

fn argv(path: &Path, mode: Mode) -> Vec<OsString> {
    match mode {
        Mode::Plain => {
            let name = path.file_name().unwrap_or(path.as_os_str());
            let mut dashed = OsString::from("-");
            dashed.push(name);
            vec![dashed]
        }
        Mode::Zsh | Mode::Bash => std::iter::once(path.as_os_str().to_owned())
            .chain(prime::shell_args(mode).iter().map(OsString::from))
            .collect(),
    }
}

fn login_shell(in_runtime: bool) -> PathBuf {
    ["KO_SHELL", "SHELL"]
        .into_iter()
        .filter(|name| *name != "KO_SHELL" || !in_runtime)
        .filter_map(std::env::var_os)
        .map(PathBuf::from)
        .chain(std::iter::once_with(|| ko_sys::user::login_shell().ok().flatten()).flatten())
        .find(|shell| is_executable(shell))
        .unwrap_or_else(|| PathBuf::from("/bin/sh"))
}

pub fn exec(command: &[String], exe: &Path, in_runtime: bool) -> io::Error {
    let selected = match command {
        [program]
            if matches!(
                Path::new(program)
                    .file_name()
                    .and_then(|name| name.to_str()),
                Some("bash" | "zsh")
            ) =>
        {
            let path = PathBuf::from(program);
            if path.components().count() > 1 {
                Some(path)
            } else {
                std::env::var_os("PATH").and_then(|paths| ko_sys::file::look_path(&paths, program))
            }
        }
        _ => None,
    };
    let remaining = command.split_first().filter(|_| selected.is_none());
    let path = selected.unwrap_or_else(|| login_shell(in_runtime));
    let bin_dir = bin_dir::of_exe(exe);
    let Some((program, arguments)) = remaining else {
        let zdotdir = std::env::var("ZDOTDIR").ok().filter(|dir| !dir.is_empty());
        let dotdir = zdotdir
            .clone()
            .or_else(|| std::env::var("HOME").ok())
            .unwrap_or_default();
        let mode = prime::local_mode(Path::new(&dotdir), &path);
        let (mode, add) = prime::local(zdotdir.as_deref(), bin_dir.as_deref(), mode)
            .map_or((Mode::Plain, Vec::new()), |add| (mode, add));
        let argv = argv(&path, mode);
        let mut process = Command::new(&path);
        process.envs(add);
        if let Some((first, rest)) = argv.split_first() {
            process.arg0(first).args(rest);
        }
        return process.exec();
    };
    let name = path.file_name().and_then(|name| name.to_str());
    if matches!(name, Some("bash" | "zsh" | "sh" | "dash" | "ksh")) {
        let exe = match std::path::absolute(exe) {
            Ok(exe) => exe,
            Err(error) => return error,
        };
        let script = format!(
            "{}ko_exe=$1; shift; case $(command -v -- \"$1\" 2>/dev/null) in /*) ;; *) if [ -n \"${{KO_PANE-}}\" ]; then printf '%s' '{{\"close\":\"keep\"}}' | \"$ko_exe\" api -X PATCH --input - \"/panes/$KO_PANE\" >/dev/null 2>&1; fi; printf 'ko shell: %s was not found on the login PATH\\n' \"$1\" >&2; exit 1 ;; esac; exec \"$@\"",
            bin_dir
                .as_deref()
                .map_or(String::new(), path_prepend_script)
        );
        Command::new(&path)
            .args(["-l", "-i", "-c", &script])
            .arg(&path)
            .arg(exe)
            .args(command)
            .exec()
    } else {
        Command::new(program).args(arguments).exec()
    }
}

pub fn resume(path: &Path) -> io::Error {
    fn prepare(path: &Path) -> io::Result<Command> {
        use std::io::Read;
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        let mut file = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW)
            .open(path)?;
        let meta = file.metadata()?;
        if !meta.is_file() || meta.uid() != ko_sys::sock::uid() || meta.mode() & 0o7777 != 0o600 {
            return Err(io::Error::other(
                "resume file is not an owned 0600 regular file",
            ));
        }
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)?;
        let text =
            std::str::from_utf8(&bytes).map_err(|_| io::Error::other("invalid resume file"))?;
        let text = text
            .strip_suffix('\0')
            .ok_or_else(|| io::Error::other("invalid resume file"))?;
        let (cwd, argv) = text
            .split_once('\0')
            .ok_or_else(|| io::Error::other("invalid resume file"))?;
        let cwd = if cwd.is_empty() {
            None
        } else {
            Some(
                ko_pane_wire::resume::ResumeDir::try_from(cwd.to_owned())
                    .map_err(io::Error::other)?,
            )
        };
        let argv = ko_pane_wire::resume::ResumeArgv::try_from(
            argv.split('\0').map(str::to_owned).collect::<Vec<_>>(),
        )
        .map_err(io::Error::other)?;
        std::fs::remove_file(path)?;
        if let Some(cwd) = cwd {
            std::env::set_current_dir(cwd.as_str())?;
        }
        let (first, rest) = argv
            .as_slice()
            .split_first()
            .ok_or_else(|| io::Error::other("empty resume command"))?;
        let program = if first.starts_with('/') {
            PathBuf::from(first)
        } else {
            std::env::var_os("PATH")
                .and_then(|path| ko_sys::file::look_path(&path, first))
                .ok_or_else(|| {
                    io::Error::new(
                        io::ErrorKind::NotFound,
                        "resume command was not found on PATH",
                    )
                })?
        };
        let mut command = Command::new(program);
        command.arg0(first).args(rest);
        Ok(command)
    }
    match prepare(path) {
        Ok(mut command) => command.exec(),
        Err(error) => error,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn argv_per_mode() {
        let shown = |path: &str, mode| {
            argv(Path::new(path), mode)
                .iter()
                .map(|arg| arg.to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join(" ")
        };
        assert_eq!(shown("/bin/zsh", Mode::Zsh), "/bin/zsh -l");
        assert_eq!(shown("/bin/bash", Mode::Bash), "/bin/bash --login --posix");
        assert_eq!(shown("/usr/bin/fish", Mode::Plain), "-fish");
    }
}
