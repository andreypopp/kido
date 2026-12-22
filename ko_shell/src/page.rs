use std::fs;
use std::io;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};

use ko_client::launch;
use ko_client::page::Listener;
use ko_sys::sock;
use ko_wire::ids::{ClientId, PaneId};

use crate::enter::{name, own_dir};

/// The sockets of the debug sessions of one pane, one for each client's view.
#[derive(Debug)]
pub struct Sockets {
    dir: PathBuf,
    prefix: String,
}

impl Sockets {
    pub fn of(server: &Path, pane: PaneId, xdg_runtime_dir: Option<&str>) -> io::Result<Sockets> {
        let dir = own_dir("ko-page", xdg_runtime_dir)
            .map_err(|error| io::Error::other(error.to_string()))?;
        let name = name(&[
            server.canonicalize()?.as_os_str().as_encoded_bytes(),
            pane.to_string().as_bytes(),
        ]);
        Ok(Sockets {
            dir,
            prefix: format!("{name}-"),
        })
    }

    fn path(&self, client: ClientId) -> PathBuf {
        self.dir.join(format!("{}{client}", self.prefix))
    }

    pub fn bind(&self, client: ClientId) -> io::Result<Listener> {
        self.open(client)?;
        Listener::bind(self.path(client))
    }

    fn open(&self, client: ClientId) -> io::Result<Option<UnixStream>> {
        let path = self.path(client);
        match sock::connect_blocking(&path) {
            Ok(stream) => Ok(Some(stream)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) if error.kind() == io::ErrorKind::ConnectionRefused => {
                launch::remove_stale(&path, &error)?;
                Ok(None)
            }
            Err(error) => Err(error),
        }
    }

    /// The sessions that answer, in the order of their clients.
    pub fn live(&self) -> io::Result<Vec<(ClientId, UnixStream)>> {
        let mut clients: Vec<ClientId> = fs::read_dir(&self.dir)?
            .filter_map(|entry| {
                let name = entry.ok()?.file_name().into_string().ok()?;
                name.strip_prefix(&self.prefix)?.parse().ok()
            })
            .collect();
        clients.sort_unstable();
        let mut live = Vec::new();
        for client in clients {
            if let Some(stream) = self.open(client)? {
                live.push((client, stream));
            }
        }
        Ok(live)
    }
}
