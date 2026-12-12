use std::collections::VecDeque;
use std::io::{self, PipeReader, PipeWriter};
use std::os::fd::AsFd;
use std::path::Path;

use ko_sys::event::{Interest, Poll, Token};
use ko_sys::pid::{Exit, Pid, Program};
use ko_sys::signal::Signal;
use ko_sys::spawn::{self, Env};

#[derive(Debug)]
pub(crate) struct PageProgram {
    program: Program,
    lifetime: Option<PipeWriter>,
    output: Option<(PipeReader, Token)>,
    directory: crate::runtime::pane::Dir,
    tail: VecDeque<u8>,
    cut: bool,
}

impl PageProgram {
    pub(crate) fn spawn(
        argv: &[Vec<u8>],
        env: &[Vec<u8>],
        directory: crate::runtime::pane::Dir,
        cwd: &Path,
        poll: &mut Poll,
    ) -> io::Result<Self> {
        let argv = argv
            .iter()
            .map(|arg| {
                std::str::from_utf8(arg)
                    .map_err(|error| io::Error::new(io::ErrorKind::InvalidInput, error))
            })
            .collect::<io::Result<Vec<_>>>()?;
        let executable = argv
            .first()
            .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidInput))?;
        let (input, lifetime) = io::pipe()?;
        let (output, writer) = io::pipe()?;
        ko_sys::fd::set_nonblocking(output.as_fd())?;
        let program = spawn::grouped(
            Path::new(executable),
            argv.get(1..).unwrap_or_default(),
            &[(input.as_fd(), 0), (writer.as_fd(), 1), (writer.as_fd(), 2)],
            Env::Only(env),
            Some(cwd),
        )?;
        let token = poll.watch(output.as_fd(), Interest::Read);
        Ok(Self {
            program,
            lifetime: Some(lifetime),
            output: Some((output, token)),
            directory,
            tail: VecDeque::with_capacity(16384),
            cut: false,
        })
    }

    pub(crate) fn pid(&self) -> Pid {
        self.program.pid()
    }
    pub(crate) fn directory(&self) -> Option<&Path> {
        self.directory.path()
    }
    pub(crate) fn token(&self) -> Option<Token> {
        self.output.as_ref().map(|(_, token)| *token)
    }
    pub(crate) fn peek_exit(&self) -> io::Result<Option<Exit>> {
        self.program.peek_exit()
    }
    pub(crate) fn kill(&self) -> io::Result<()> {
        self.program.signal(Signal::Kill)
    }

    pub(crate) fn read(&mut self, poll: &mut Poll, budget: usize) -> io::Result<()> {
        let mut left = budget;
        let mut buffer = [0; 16384];
        while left > 0 {
            let Some((reader, _)) = &self.output else {
                break;
            };
            let count = left.min(buffer.len());
            match ko_sys::fd::read(reader.as_fd(), &mut buffer[..count]) {
                Ok(0) => {
                    self.close_output(poll);
                    break;
                }
                Ok(count) => {
                    left -= count;
                    let discarded = self.tail.len().saturating_add(count).saturating_sub(16384);
                    if discarded > 0 {
                        self.tail.drain(..discarded);
                        self.cut = true;
                    }
                    self.tail.extend(&buffer[..count]);
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                Err(error) => {
                    self.close_output(poll);
                    return Err(error);
                }
            }
        }
        Ok(())
    }

    fn close_output(&mut self, poll: &mut Poll) {
        if let Some((_, token)) = self.output.take() {
            poll.unwatch(token);
        }
    }

    pub(crate) fn finish_output(&mut self, poll: &mut Poll) -> (String, bool) {
        let _ = self.read(poll, 1024 * 1024);
        self.close_output(poll);
        (output_text(self.tail.make_contiguous(), self.cut), self.cut)
    }

    pub(crate) fn shutdown(&mut self, poll: &mut Poll) {
        self.lifetime.take();
        self.close_output(poll);
        let _ = self.program.signal(Signal::Hup);
    }

    pub(crate) fn reap(self) -> io::Result<Exit> {
        self.program.reap()
    }
}

fn output_text(bytes: &[u8], cut: bool) -> String {
    let bytes = if cut {
        bytes
            .iter()
            .position(|byte| *byte == b'\n')
            .map_or(&[][..], |index| &bytes[index + 1..])
    } else {
        bytes
    };
    String::from_utf8_lossy(bytes)
        .chars()
        .map(|ch| {
            if ch.is_control() && ch != '\n' && ch != '\t' {
                '\u{fffd}'
            } else {
                ch
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn output_is_text_not_terminal_input() {
        assert_eq!(
            output_text(b"\x1b]52;c;secret\x07\r\x1b[2J\x7f\xc2\x85\n\t", false),
            "�]52;c;secret���[2J��\n\t"
        );
        assert_eq!(output_text(b"\x82partial\nlast \xe2\x82", true), "last �");
        assert_eq!(output_text(b"partial", true), "");
    }
}
