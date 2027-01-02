use std::collections::BTreeMap;

use ko_wire::protocol::{Device, Present};

use super::*;
use crate::client::Active;

const SETTLE: Duration = Duration::from_millis(250);

#[derive(Debug)]
pub(super) struct People {
    timer: Timer,
    due: bool,
}

impl People {
    pub(super) fn new(poll: &mut Poll) -> Self {
        Self {
            timer: poll.timer(),
            due: false,
        }
    }

    pub(super) fn is_timer(&self, timer: Timer) -> bool {
        self.timer == timer
    }

    pub(super) fn stop(&self, poll: &mut Poll) {
        poll.stop(self.timer);
    }
}

impl State {
    /// A running timer is not restarted, so steady changes cannot postpone the event.
    pub(super) fn people_soon(&mut self, poll: &mut Poll) {
        if !self.people.due {
            self.people.due = true;
            let _ = poll.start(self.people.timer, SETTLE, None);
        }
    }

    pub(super) fn send_people(&mut self) {
        self.people.due = false;
        let all = present(
            &self
                .conns
                .iter()
                .filter_map(|conn| {
                    Some((
                        conn.caller.as_ref()?.person()?,
                        client_of(conn)?.active.as_ref()?,
                    ))
                })
                .collect::<Vec<_>>(),
        );
        for conn in &mut self.conns {
            let Some(login) = login_of(conn).cloned() else {
                continue;
            };
            if let Some((Role::Client(client), wire)) = conn.role_mut()
                && let Some(Active {
                    people: Some(sent), ..
                }) = &mut client.active
            {
                let others: Vec<Present> = all
                    .iter()
                    .filter(|present| present.person.login != login)
                    .cloned()
                    .collect();
                if others != *sent {
                    *sent = others.clone();
                    wire.ws.send(
                        wire.out,
                        protocol::json(&ClientEvent::People { people: others }),
                    );
                }
            }
        }
    }
}

fn present(clients: &[(&Person, &Active)]) -> Vec<Present> {
    let mut newest_first = clients.to_vec();
    newest_first.sort_by_key(|(_, active)| std::cmp::Reverse(active.last_active));
    let mut people = BTreeMap::new();
    for (person, active) in newest_first {
        people
            .entry(&person.login)
            .or_insert_with(|| Present {
                person: person.clone(),
                devices: Vec::new(),
            })
            .devices
            .push(Device {
                device: active.device.clone(),
                selection: active.current.map(Selection::from).unwrap_or_default(),
            });
    }
    people.into_values().collect()
}

#[cfg(test)]
mod tests {
    use ko_sys::clock::Mono;
    use ko_wire::ids::{PaneId, SessionId, WindowId};
    use ko_wire::protocol::Sizing;
    use ko_wire::protocol::page_view::ClientProgram;

    use serde_json::json;

    use super::*;
    use crate::client::Current;

    fn person(login: &str, name: Option<&str>) -> Person {
        Person {
            login: login.to_owned().try_into().unwrap(),
            name: name.map(|name| name.to_owned().try_into().unwrap()),
            owner: false,
        }
    }

    fn active(device: &str, last_active: u64, pane: Option<u64>) -> Active {
        Active {
            program: ClientProgram::Ko,
            device: device.to_owned(),
            remote: false,
            webview: WebviewSupport::None,
            views: BTreeMap::new(),
            last_active: Mono::from_nanos(last_active),
            current: pane.map(|pane| Current {
                session: SessionId::new(1),
                window: WindowId::new(1),
                pane: PaneId::new(pane),
            }),
            focused: false,
            sizing: Sizing::Disabled,
            people: None,
        }
    }

    #[test]
    fn people_go_by_login_and_devices_by_last_use() {
        let (bo, ana, ana_named) = (
            person("bo", None),
            person("ana", None),
            person("ana", Some("Ana Lind")),
        );
        let clients = [
            active("bo-mac", 4, None),
            active("shared", 1, Some(1)),
            active("shared", 3, Some(2)),
        ];
        let people = present(&[
            (&bo, &clients[0]),
            (&ana, &clients[1]),
            (&ana_named, &clients[2]),
        ]);
        let of = |pane: u64| json!({"session": "session_1", "window": "window_1", "pane": format!("pane_{pane}")});
        let device = |pane| {
            let mut device = of(pane);
            device["device"] = json!("shared");
            device
        };
        assert_eq!(
            serde_json::to_value(&people).unwrap(),
            json!([
                {"person": {"login": "ana", "name": "Ana Lind", "owner": false},
                    "devices": [device(2), device(1)]},
                {"person": {"login": "bo", "owner": false}, "devices": [{"device": "bo-mac"}]},
            ])
        );
    }
}
