use std::fs::{self, Metadata};
use std::io;
use std::os::fd::AsFd;
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::os::unix::net::UnixListener;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use ko_sys::fd::{self, Waited, Want};

use crate::ipc::until;

#[derive(Debug)]
pub(super) struct Socket {
    pub(super) listener: UnixListener,
    directory: PathBuf,
    parent: Identity,
    pub(super) path: PathBuf,
    node: Option<Identity>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Identity {
    device: u64,
    inode: u64,
}

impl From<&Metadata> for Identity {
    fn from(meta: &Metadata) -> Self {
        Self {
            device: meta.dev(),
            inode: meta.ino(),
        }
    }
}

fn private_directory(path: &Path) -> io::Result<Identity> {
    let meta = path.symlink_metadata()?;
    if !meta.is_dir() || meta.uid() != ko_sys::sock::uid() || meta.mode() & 0o7777 != 0o700 {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(Identity::from(&meta))
}

fn socket_node(meta: &Metadata) -> bool {
    meta.file_type().is_socket() && meta.uid() == ko_sys::sock::uid()
}

/// Removes the session's socket when nothing listens on it. The caller holds the session lock,
/// so no other broker can bind the path meanwhile.
///
/// A broker that dies closes its descriptors one by one. If its listener is still open, the
/// connection made here ends with it, and the next attempt is refused.
pub fn remove_abandoned(path: &Path, held: &Metadata, limit: Duration) -> io::Result<()> {
    let directory = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    let parent = private_directory(directory)?;
    verify_lock(&path.with_extension("lock"), held)?;
    let end = until(limit)?;
    loop {
        let meta = match path.symlink_metadata() {
            Ok(meta) if socket_node(&meta) => meta,
            Ok(_) => return Err(io::ErrorKind::PermissionDenied.into()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error),
        };
        match ko_sys::sock::connect_nonblocking(path) {
            Ok(stream) => {
                let left = end.saturating_duration_since(Instant::now());
                if left.is_zero()
                    || fd::wait(stream.as_fd(), Want::Read, None, Some(left))? == Waited::TimedOut
                {
                    return Err(io::ErrorKind::AddrInUse.into());
                }
            }
            Err(error) if error.kind() == io::ErrorKind::ConnectionRefused => {
                if private_directory(directory)? != parent {
                    return Err(io::ErrorKind::PermissionDenied.into());
                }
                return remove_node(path, Identity::from(&meta));
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error),
        }
    }
}

fn remove_node(path: &Path, node: Identity) -> io::Result<()> {
    match path.symlink_metadata() {
        Ok(meta) if socket_node(&meta) && Identity::from(&meta) == node => fs::remove_file(path),
        Ok(_) => Err(io::ErrorKind::PermissionDenied.into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

impl Socket {
    pub(super) fn bind_session(directory: &Path, stem: &str, held: &Metadata) -> io::Result<Self> {
        let parent = private_directory(directory)?;
        let lock = format!("{stem}.lock");
        verify_lock(&directory.join(&lock), held)?;
        let socket = Self::bind(directory, &format!("{stem}.sock"), parent)?;
        if socket.parent != parent || private_directory(directory)? != parent {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        verify_lock(&socket.directory.join(lock), held)?;
        Ok(socket)
    }

    fn bind(directory: &Path, name: &str, parent: Identity) -> io::Result<Self> {
        let canonical = directory.canonicalize()?;
        let base = directory.parent().ok_or(io::ErrorKind::InvalidInput)?;
        let leaf = directory.file_name().ok_or(io::ErrorKind::InvalidInput)?;
        if canonical != base.canonicalize()?.join(leaf) || private_directory(&canonical)? != parent
        {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let path = canonical.join(name);
        match path.symlink_metadata() {
            Ok(meta) if socket_node(&meta) => {
                match ko_sys::sock::connect_nonblocking(&path) {
                    Err(error) if error.kind() == io::ErrorKind::ConnectionRefused => (),
                    _ => return Err(io::ErrorKind::AddrInUse.into()),
                }
                let current = path.symlink_metadata()?;
                if !socket_node(&current) || Identity::from(&current) != Identity::from(&meta) {
                    return Err(io::ErrorKind::PermissionDenied.into());
                }
                fs::remove_file(&path)?;
            }
            Ok(_) => return Err(io::ErrorKind::AlreadyExists.into()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Err(error) => return Err(error),
        }
        let listener = UnixListener::bind(&path)?;
        let meta = path.symlink_metadata()?;
        if !socket_node(&meta) {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let socket = Self {
            listener,
            directory: canonical,
            parent,
            path,
            node: Some(Identity::from(&meta)),
        };
        socket.listener.set_nonblocking(true)?;
        Ok(socket)
    }

    pub(super) fn unlink(&mut self) -> io::Result<()> {
        let Some(node) = self.node else {
            return Ok(());
        };
        if private_directory(&self.directory)? != self.parent {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        remove_node(&self.path, node)?;
        self.node = None;
        Ok(())
    }
}

fn verify_lock(path: &Path, held: &Metadata) -> io::Result<()> {
    let named = path.symlink_metadata()?;
    if !named.is_file()
        || named.uid() != ko_sys::sock::uid()
        || named.mode() & 0o077 != 0
        || named.nlink() != 1
        || Identity::from(&named) != Identity::from(held)
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(())
}

impl Drop for Socket {
    fn drop(&mut self) {
        let _ = self.unlink();
    }
}
