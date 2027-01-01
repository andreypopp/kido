use ko_sys::clock::Mono;

use ko_wire::ids::StatusId;
use ko_wire::protocol::{
    Foreground, ProgramRecord, ProgramState, ProgramStatus, StatusRecord, StatusReport,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct CapacityExceeded;

fn convert(report: StatusRecord, started: Option<u64>) -> ProgramRecord {
    ProgramRecord {
        started,
        ..report.into()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Owner {
    Foreground(Foreground),
    Program,
}

#[derive(Debug, Default)]
pub(crate) struct Set {
    serial: u64,
    records: Vec<ProgramRecord>,
    owner: Option<Owner>,
}

pub(crate) fn bare(record: &ProgramRecord) -> bool {
    matches!(
        record,
        ProgramRecord {
            state: ProgramState::Working { progress: Some(progress) },
            app: None,
            title: None,
            msg: None,
            selectable: false,
            colour: None,
            label: None,
            labels,
            closeable: false,
            promptable: false,
            ..
        } if u8::from(*progress) == 0 && labels.is_empty()
    )
}

fn only_labels(old: &[ProgramRecord], new: &[ProgramRecord]) -> bool {
    old.len() == new.len()
        && old.iter().zip(new).all(|(old, new)| {
            old == new
                || !(old.labels.is_empty() && new.labels.is_empty())
                    && ProgramRecord {
                        label: new.label.clone(),
                        labels: new.labels.clone(),
                        ..old.clone()
                    } == *new
        })
}

fn final_state(record: &ProgramRecord) -> bool {
    matches!(record.state, ProgramState::Done | ProgramState::Error)
}

impl Set {
    fn changed(&mut self) -> bool {
        self.serial = self.serial.saturating_add(1);
        true
    }

    // Clients mark records as seen by the serial, so another person's label must not advance it.
    fn store(&mut self, records: Vec<ProgramRecord>, rebound: bool) -> bool {
        let quiet = !rebound && only_labels(&self.records, &records);
        self.records = records;
        quiet || self.changed()
    }

    fn remove(&mut self, keep: impl Fn(&ProgramRecord) -> bool) -> bool {
        let before = self.records.len();
        self.records.retain(keep);
        let removed = self.records.len() != before;
        self.unbind_without_root();
        removed && self.changed()
    }

    fn unbind_without_root(&mut self) {
        if root(&self.records).is_none() {
            self.owner = None;
        }
    }

    pub(crate) fn apply(
        &mut self,
        report: StatusReport,
        now: Mono,
        owner: Option<Owner>,
    ) -> Result<bool, CapacityExceeded> {
        let report = match report {
            StatusReport::Clear { id } => {
                return Ok(self.remove(|record| !record.id.is_within(&id)));
            }
            StatusReport::ReplaceSubtrees { replacement } => {
                let owned = |record: &ProgramRecord| {
                    replacement
                        .roots()
                        .iter()
                        .any(|root| record.id.is_within(root))
                };
                let preserved = self.records.iter().filter(|record| !owned(record)).count();
                let updates: Vec<_> = replacement
                    .records()
                    .iter()
                    .map(|report| {
                        let started = self
                            .records
                            .iter()
                            .find(|old| old.id == report.id)
                            .and_then(|old| old.started)
                            .or(Some(now.nanos()));
                        convert(report.clone(), started)
                    })
                    .collect();
                let mut candidate = Vec::with_capacity(preserved + updates.len());
                let insertion = self.records.iter().position(owned).unwrap_or(preserved);
                candidate.extend(self.records.iter().filter(|record| !owned(record)).cloned());
                candidate.splice(insertion..insertion, updates);
                if !ProgramRecord::fits_capacity(&candidate) {
                    return Err(CapacityExceeded);
                }
                if candidate == self.records {
                    return Ok(false);
                }
                return Ok(self.store(candidate, false));
            }
            StatusReport::Set { record } => record,
        };
        let id = &report.id;
        let rebound = id.is_root() && self.owner != owner;
        let stored = self.records.iter().position(|record| &record.id == id);
        let started = if id.is_root() {
            None
        } else {
            stored
                .and_then(|index| self.records.get(index).and_then(|record| record.started))
                .or(Some(now.nanos()))
        };
        let record = convert(report, started);
        let mut candidate = self.records.clone();
        if let Some(index) = stored
            && candidate.get(index) == Some(&record)
        {
            if record.id.is_root() {
                self.owner = owner;
            }
            return Ok(rebound && self.changed());
        }
        let is_root = record.id.is_root();
        if let Some(index) = stored {
            if let Some(slot) = candidate.get_mut(index) {
                *slot = record;
            }
        } else {
            let index = candidate
                .iter()
                .position(|old| old.id > record.id)
                .unwrap_or(candidate.len());
            candidate.insert(index, record);
        }
        if !ProgramRecord::fits_capacity(&candidate) {
            return Err(CapacityExceeded);
        }
        if is_root {
            self.owner = owner;
        }
        let changed = self.store(candidate, rebound);
        self.unbind_without_root();
        Ok(changed)
    }

    pub(crate) fn prompt_start(&mut self) -> bool {
        let unbound = self.owner.take().is_some();
        self.remove(final_state) || (unbound && self.changed())
    }

    pub(crate) fn owned_app(&self, context: Option<Owner>) -> Option<&str> {
        self.owner
            .as_ref()
            .filter(|owner| Some(*owner) == context.as_ref())?;
        root(&self.records).and_then(|record| app(&self.records, record))
    }

    pub(crate) fn clear(&mut self) -> bool {
        self.remove(|_| false)
    }

    pub(crate) fn promptable(&self, id: &StatusId) -> bool {
        self.records
            .iter()
            .any(|record| &record.id == id && record.promptable)
    }

    pub(crate) fn root_title(&self) -> Option<&str> {
        root(&self.records).and_then(|record| record.title.as_deref())
    }

    pub(crate) fn published(&self) -> ProgramStatus {
        let records: Vec<ProgramRecord> = self
            .records
            .iter()
            .filter(|record| !bare(record))
            .cloned()
            .collect();
        ProgramStatus {
            serial: self.serial,
            records,
        }
    }
}

pub(crate) fn root(records: &[ProgramRecord]) -> Option<&ProgramRecord> {
    records.iter().find(|record| record.id.is_root())
}

pub(crate) fn app<'a>(records: &'a [ProgramRecord], record: &ProgramRecord) -> Option<&'a str> {
    let mut id = record.id.as_str();
    loop {
        if let Some(app) = records
            .iter()
            .find(|found| found.id.as_str() == id)
            .and_then(|found| found.app.as_deref())
        {
            return Some(app);
        }
        if id.is_empty() {
            return None;
        }
        id = id.rfind('/').map_or("", |at| id.get(..at).unwrap_or(""));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fg(pid: u32, name: &str) -> Foreground {
        Foreground {
            pid,
            name: name.to_owned(),
        }
    }

    fn set(id: &str, state: ProgramState, app: &str) -> StatusReport {
        StatusReport::Set {
            record: ko_wire::protocol::StatusRecord {
                id: id.to_owned().try_into().unwrap(),
                colour: None,
                label: None,
                labels: Default::default(),
                state,
                app: (!app.is_empty()).then(|| app.to_owned().try_into().unwrap()),
                title: None,
                msg: None,
                selectable: false,
                closeable: false,
                promptable: false,
            },
        }
    }

    #[test]
    fn replacement_display_order_and_set_positions() {
        let mut found = set_of(&[("z", ""), ("agents/a", ""), ("", "koa"), ("middle", "")]);
        let body = serde_json::json!([
            {"id":"agents/z", "state":"idle"},
            {"id":"agents/a", "state":"idle"}
        ]);
        found
            .apply(replace(body.clone()), Mono::from_nanos(2), None)
            .unwrap();
        assert_eq!(ids(&found), ["", "agents/z", "agents/a", "middle", "z"]);
        assert_eq!(
            found.apply(replace(body), Mono::from_nanos(3), None),
            Ok(false)
        );
        found
            .apply(
                set("agents/z", ProgramState::Done, ""),
                Mono::from_nanos(4),
                None,
            )
            .unwrap();
        assert_eq!(ids(&found), ["", "agents/z", "agents/a", "middle", "z"]);
        found
            .apply(set("b", ProgramState::Idle, ""), Mono::from_nanos(5), None)
            .unwrap();
        assert_eq!(
            ids(&found),
            ["", "agents/z", "agents/a", "b", "middle", "z"]
        );
        let only_sets = set_of(&[("z", ""), ("b", ""), ("a", ""), ("", "koa")]);
        assert_eq!(ids(&only_sets), ["", "a", "b", "z"]);
    }

    fn replace(records: serde_json::Value) -> StatusReport {
        ko_wire::protocol::decode::<StatusReport>(&serde_json::to_vec(&serde_json::json!({"type":"replace_subtrees","roots":["agents","jobs"],"records":records})).unwrap()).unwrap()
    }

    #[test]
    fn replacements_are_atomic_and_keep_starts() {
        let mut found = set_of(&[("", "koa"), ("outside", ""), ("agents/a", "")]);
        let foreground = fg(2, "koa");
        found
            .apply(
                set("", ProgramState::Idle, "koa"),
                Mono::from_nanos(1),
                Some(Owner::Foreground(foreground.clone())),
            )
            .unwrap();
        let body = serde_json::json!([
            {"id":"agents/a", "state":"working", "title":"new"},
            {"id":"agents/a/jobs/b", "state":"idle"}
        ]);
        let serial = found.serial;
        assert_eq!(
            found.apply(replace(body.clone()), Mono::from_nanos(3), None),
            Ok(true)
        );
        assert_eq!(found.serial, serial + 1);
        assert_eq!(
            found.owned_app(Some(Owner::Foreground(foreground.clone()))),
            Some("koa")
        );
        assert_eq!(
            found
                .published()
                .records
                .iter()
                .find(|r| r.id.as_str() == "agents/a")
                .unwrap()
                .started,
            Some(1)
        );
        assert_eq!(
            found
                .published()
                .records
                .iter()
                .find(|r| r.id.as_str() == "agents/a/jobs/b")
                .unwrap()
                .started,
            Some(3)
        );
        let mut reordered = body.as_array().unwrap().clone();
        reordered.reverse();
        assert_eq!(
            found.apply(
                replace(serde_json::json!(reordered)),
                Mono::from_nanos(4),
                None
            ),
            Ok(true)
        );
        assert_eq!(ids(&found), ["", "agents/a/jobs/b", "agents/a", "outside"]);
        let before = found.records.clone();
        assert_eq!(found.serial, serial + 2);
        let full: Vec<_> = (0..150)
            .map(|i| serde_json::json!({"id":format!("jobs/j{i}"),"state":"idle","msg":"x".repeat(2048)}))
            .collect();
        assert_eq!(
            found.apply(replace(serde_json::json!(full)), Mono::from_nanos(5), None),
            Err(CapacityExceeded)
        );
        assert_eq!(found.records, before);
        assert_eq!(found.serial, serial + 2);
        assert_eq!(
            found.owned_app(Some(Owner::Foreground(foreground.clone()))),
            Some("koa")
        );
        assert_eq!(
            found.apply(replace(serde_json::json!([])), Mono::from_nanos(6), None),
            Ok(true)
        );
        assert_eq!(ids(&found), ["", "outside"]);
        found
            .apply(replace(body), Mono::from_nanos(7), None)
            .unwrap();
        assert_eq!(
            found
                .published()
                .records
                .iter()
                .find(|r| r.id.as_str() == "agents/a")
                .unwrap()
                .started,
            Some(7)
        );
    }

    #[test]
    fn status_capacity_preserves_large_trees_and_refuses_bytes_atomically() {
        let mut found = Set::default();
        let records: Vec<_> = (0..100)
            .map(|i| serde_json::json!({"id":format!("jobs/j{i}"),"state":"idle"}))
            .collect();
        assert_eq!(
            found.apply(
                replace(serde_json::json!(records)),
                Mono::from_nanos(1),
                None
            ),
            Ok(true)
        );
        assert_eq!(found.records.len(), 100);
        let before = found.published();
        let records: Vec<_> = (0..150)
            .map(|i| serde_json::json!({"id":format!("jobs/j{i}"),"state":"idle","msg":"x".repeat(2048)}))
            .collect();
        assert_eq!(
            found.apply(
                replace(serde_json::json!(records)),
                Mono::from_nanos(2),
                None
            ),
            Err(CapacityExceeded)
        );
        assert_eq!(found.published(), before);
        for i in 0..10 {
            let report: StatusReport = serde_json::from_value(serde_json::json!({"type":"set","id":format!("outside/r{i}"),"state":"idle","msg":"x".repeat(2048)})).unwrap();
            found.apply(report, Mono::from_nanos(2), None).unwrap();
        }
        let within: Vec<_> = (0..120).map(|i| serde_json::json!({"id":format!("jobs/j{i}"),"state":"idle","msg":"x".repeat(2048)})).collect();
        let report = replace(serde_json::json!(within));
        let StatusReport::ReplaceSubtrees { replacement } = &report else {
            panic!("replacement");
        };
        assert!(replacement.fits_capacity());
        let before = found.published();
        assert_eq!(
            found.apply(report, Mono::from_nanos(2), None),
            Err(CapacityExceeded)
        );
        assert_eq!(found.published(), before);
        for i in 0..150 {
            let report: StatusReport = serde_json::from_value(serde_json::json!({"type":"set","id":format!("large/r{i}"),"state":"idle","msg":"x".repeat(2048)})).unwrap();
            let before = found.published();
            if found.apply(report, Mono::from_nanos(3), None).is_err() {
                assert_eq!(found.published(), before);
                return;
            }
        }
        panic!("oversized set was accepted");
    }

    #[test]
    fn record_start_is_owned_by_the_set() {
        let mut found = Set::default();
        found
            .apply(set("", ProgramState::Idle, "pi"), Mono::from_nanos(1), None)
            .unwrap();
        assert_eq!(found.published().records[0].started, None);
        found
            .apply(working("job/1", 1), Mono::from_nanos(2), None)
            .unwrap();
        assert_eq!(found.published().records[1].started, Some(2));
        assert!(
            !found
                .apply(working("job/1", 1), Mono::from_nanos(3), None)
                .unwrap()
        );
        found
            .apply(working("job/1", 2), Mono::from_nanos(4), None)
            .unwrap();
        assert_eq!(found.published().records[1].started, Some(2));
        found
            .apply(clear("job/1"), Mono::from_nanos(5), None)
            .unwrap();
        found
            .apply(working("job/1", 3), Mono::from_nanos(6), None)
            .unwrap();
        assert_eq!(found.published().records[1].started, Some(6));
        found.clear();
        found
            .apply(working("job/1", 4), Mono::from_nanos(7), None)
            .unwrap();
        assert_eq!(found.published().records[0].started, Some(7));
    }

    fn clear(id: &str) -> StatusReport {
        StatusReport::Clear {
            id: id.to_owned().try_into().unwrap(),
        }
    }

    fn working(id: &str, progress: u8) -> StatusReport {
        set(
            id,
            ProgramState::Working {
                progress: Some(progress.try_into().unwrap()),
            },
            "",
        )
    }

    fn ids(set: &Set) -> Vec<String> {
        set.published()
            .records
            .into_iter()
            .map(|record| String::from(record.id))
            .collect()
    }

    fn set_of(records: &[(&str, &str)]) -> Set {
        let mut found = Set::default();
        for (id, app) in records {
            found
                .apply(set(id, ProgramState::Idle, app), Mono::from_nanos(1), None)
                .unwrap();
        }
        found
    }

    #[test]
    fn sixty_five_records_are_retained_and_an_identical_report_moves_nothing() {
        let mut found = Set::default();
        for index in 0..64 {
            assert!(
                found
                    .apply(
                        working(&format!("r{index:02}"), 1),
                        Mono::from_nanos(1),
                        None
                    )
                    .unwrap()
            );
        }
        assert!(
            !found
                .apply(working("r00", 1), Mono::from_nanos(1), None)
                .unwrap()
        );
        assert_eq!(found.published().serial, 64);
        assert!(
            found
                .apply(working("r01", 2), Mono::from_nanos(1), None)
                .unwrap()
        );
        assert!(
            found
                .apply(working("new", 1), Mono::from_nanos(1), None)
                .unwrap()
        );
        let published = ids(&found);
        assert_eq!(published.len(), 65);
        assert!(published.contains(&"r00".to_owned()));
        assert!(published.contains(&"r01".to_owned()));
        assert!(
            found
                .apply(working("another", 1), Mono::from_nanos(1), None)
                .unwrap()
        );
        assert!(ids(&found).contains(&"r02".to_owned()));
        assert!(ids(&found).contains(&"r01".to_owned()));
    }

    #[test]
    fn a_clear_removes_the_record_and_its_children_and_not_a_sibling_with_the_same_prefix() {
        let mut found = set_of(&[("x", ""), ("x/y", ""), ("xy", ""), ("", "")]);
        let serial = found.published().serial;
        assert!(
            !found
                .apply(clear("none"), Mono::from_nanos(1), None)
                .unwrap()
        );
        assert_eq!(found.published().serial, serial);
        assert!(found.apply(clear("x"), Mono::from_nanos(1), None).unwrap());
        assert_eq!(ids(&found), ["", "xy"]);
        assert!(found.apply(clear(""), Mono::from_nanos(1), None).unwrap());
        assert!(ids(&found).is_empty());
        assert!(!found.clear());
    }

    #[test]
    fn a_prompt_start_keeps_only_the_final_records() {
        let mut found = Set::default();
        found
            .apply(working("a", 3), Mono::from_nanos(1), None)
            .unwrap();
        found
            .apply(set("b", ProgramState::Done, ""), Mono::from_nanos(1), None)
            .unwrap();
        found
            .apply(set("c", ProgramState::Error, ""), Mono::from_nanos(1), None)
            .unwrap();
        found
            .apply(set("d", ProgramState::Idle, ""), Mono::from_nanos(1), None)
            .unwrap();
        assert!(found.prompt_start());
        assert_eq!(ids(&found), ["b", "c"]);
        assert!(!found.prompt_start());
    }

    #[test]
    fn bare_zero_progress_sets_no_status() {
        let mut found = Set::default();
        found
            .apply(working("bare", 0), Mono::from_nanos(1), None)
            .unwrap();
        found
            .apply(
                StatusReport::Set {
                    record: ko_wire::protocol::StatusRecord {
                        msg: Some("A".to_owned().try_into().unwrap()),
                        ..match working("msg", 0) {
                            StatusReport::Set { record } => record,
                            StatusReport::Clear { .. } | StatusReport::ReplaceSubtrees { .. } => {
                                unreachable!()
                            }
                        }
                    },
                },
                Mono::from_nanos(1),
                None,
            )
            .unwrap();
        found
            .apply(
                set(
                    "app",
                    ProgramState::Working {
                        progress: Some(0.try_into().unwrap()),
                    },
                    "tool",
                ),
                Mono::from_nanos(1),
                None,
            )
            .unwrap();
        found
            .apply(
                StatusReport::Set {
                    record: ko_wire::protocol::StatusRecord {
                        selectable: true,
                        ..match working("sel", 0) {
                            StatusReport::Set { record } => record,
                            StatusReport::Clear { .. } | StatusReport::ReplaceSubtrees { .. } => {
                                unreachable!()
                            }
                        }
                    },
                },
                Mono::from_nanos(1),
                None,
            )
            .unwrap();
        found
            .apply(working("one", 1), Mono::from_nanos(1), None)
            .unwrap();
        found
            .apply(
                set("idle", ProgramState::Idle, ""),
                Mono::from_nanos(1),
                None,
            )
            .unwrap();
        assert_eq!(ids(&found), ["app", "idle", "msg", "one", "sel"]);
    }

    #[test]
    fn the_app_comes_from_the_nearest_ancestor_that_has_one() {
        let found = set_of(&[("", "root"), ("a", "nearest"), ("a/b/c", ""), ("z", "")]);
        let published = found.published();
        let apps: Vec<(&str, Option<&str>)> = published
            .records
            .iter()
            .map(|record| (record.id.as_str(), app(&published.records, record)))
            .collect();
        assert_eq!(
            apps,
            [
                ("", Some("root")),
                ("a", Some("nearest")),
                ("a/b/c", Some("nearest")),
                ("z", Some("root")),
            ]
        );
    }

    #[test]
    fn a_page_root_belongs_to_its_program_not_a_foreground() {
        let mut found = Set::default();
        let root = || set("", ProgramState::Idle, "pi");
        found.apply(root(), Mono::from_nanos(1), None).unwrap();
        assert_eq!(found.owned_app(Some(Owner::Program)), None);
        found
            .apply(root(), Mono::from_nanos(2), Some(Owner::Program))
            .unwrap();
        assert_eq!(found.owned_app(Some(Owner::Program)), Some("pi"));
        assert_eq!(found.owned_app(Some(Owner::Foreground(fg(2, "pi")))), None);
        found
            .apply(clear(""), Mono::from_nanos(3), Some(Owner::Program))
            .unwrap();
        assert_eq!(found.owned_app(Some(Owner::Program)), None);
    }

    #[test]
    fn a_root_belongs_to_the_foreground_that_reported_it_until_a_prompt_or_a_clear() {
        let (shell, editor) = (fg(1, "zsh"), fg(2, "nvim"));
        let mut found = Set::default();
        let root = || set("", ProgramState::Idle, "pi");
        assert!(
            found
                .apply(
                    root(),
                    Mono::from_nanos(1),
                    Some(Owner::Foreground(shell.clone()))
                )
                .unwrap()
        );
        assert_eq!(
            found.owned_app(Some(Owner::Foreground(shell.clone()))),
            Some("pi")
        );
        assert_eq!(
            found.owned_app(Some(Owner::Foreground(editor.clone()))),
            None
        );
        assert_eq!(found.owned_app(None), None);
        assert!(
            found
                .apply(
                    root(),
                    Mono::from_nanos(2),
                    Some(Owner::Foreground(editor.clone()))
                )
                .unwrap()
        );
        assert_eq!(
            found.owned_app(Some(Owner::Foreground(editor.clone()))),
            Some("pi")
        );
        assert!(
            !found
                .apply(
                    root(),
                    Mono::from_nanos(3),
                    Some(Owner::Foreground(editor.clone()))
                )
                .unwrap()
        );
        assert!(found.prompt_start());
        assert_eq!(
            found.owned_app(Some(Owner::Foreground(editor.clone()))),
            None
        );
        assert!(!found.prompt_start());
        found
            .apply(
                root(),
                Mono::from_nanos(4),
                Some(Owner::Foreground(shell.clone())),
            )
            .unwrap();
        found
            .apply(
                clear(""),
                Mono::from_nanos(5),
                Some(Owner::Foreground(shell.clone())),
            )
            .unwrap();
        assert_eq!(
            found.owned_app(Some(Owner::Foreground(shell.clone()))),
            None
        );
        found
            .apply(
                root(),
                Mono::from_nanos(6),
                Some(Owner::Foreground(shell.clone())),
            )
            .unwrap();
        assert!(found.clear());
        assert_eq!(
            found.owned_app(Some(Owner::Foreground(shell.clone()))),
            None
        );
        found.apply(root(), Mono::from_nanos(7), None).unwrap();
        assert_eq!(found.owned_app(None), None);
        assert_eq!(
            found.owned_app(Some(Owner::Foreground(shell.clone()))),
            None
        );
    }

    #[test]
    fn only_a_change_of_personal_labels_keeps_the_serial() {
        let mut found = Set::default();
        let mut apply = |label: &str, ana: Option<&str>, msg: &str| {
            let labels: serde_json::Value =
                ana.map_or(serde_json::json!({}), |ana| serde_json::json!({"ana": ana}));
            let record = serde_json::from_value(serde_json::json!(
                {"id": "a", "state": "idle", "label": label, "labels": labels, "msg": msg}
            ))
            .unwrap();
            let changed = found
                .apply(StatusReport::Set { record }, Mono::from_nanos(1), None)
                .unwrap();
            (changed, found.published().serial)
        };
        assert_eq!(
            [
                apply("1", Some("1"), "m"),
                apply("1", Some("2"), "m"),
                apply("2", Some("2"), "m"),
                apply("2", Some("3"), "n"),
                apply("2", None, "n"),
                apply("3", None, "n"),
            ],
            [
                (true, 1),
                (true, 1),
                (true, 1),
                (true, 2),
                (true, 2),
                (true, 3)
            ]
        );
    }
}
