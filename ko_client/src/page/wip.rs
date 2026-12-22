use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use serde_json::value::RawValue;

use ko_wire::protocol;

// WebKit clamps an id to 32 bits. It sends a reply to every front end, and the page's own one uses
// low ids.
const FIRST_ID: i32 = 1 << 30;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Call {
    method: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    params: Option<Value>,
}

impl Call {
    pub(super) fn new(method: &str, params: Option<Value>) -> Call {
        Call {
            method: method.to_owned(),
            params,
        }
    }

    pub(super) fn method(&self) -> &str {
        &self.method
    }
}

#[derive(Debug, Serialize)]
struct Numbered<P> {
    id: i32,
    method: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    params: Option<P>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Wrapped {
    target_id: String,
    message: String,
}

#[derive(Debug, Deserialize)]
struct Envelope<'a> {
    id: Option<i32>,
    method: Option<String>,
    #[serde(borrow)]
    params: Option<&'a RawValue>,
    #[serde(borrow)]
    result: Option<&'a RawValue>,
    #[serde(borrow)]
    error: Option<&'a RawValue>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TargetInfo {
    target_id: String,
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    is_provisional: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Created {
    target_info: TargetInfo,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Committed {
    new_target_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Destroyed {
    target_id: String,
}

/// The page's JSON stays the text that the page sent.
#[derive(Debug, PartialEq)]
pub(super) enum Message {
    Reply {
        id: i32,
        result: Result<String, String>,
    },
    Event {
        method: String,
        text: String,
    },
    /// Another process has the page now. It answers nothing that the last one got.
    Moved,
}

#[derive(Debug)]
pub(super) struct Wip {
    target: Option<String>,
    next: i32,
    paused: bool,
    console: bool,
    switches: BTreeMap<i32, bool>,
}

fn reply(id: i32, result: Option<&RawValue>, error: Option<&RawValue>) -> Message {
    Message::Reply {
        id,
        result: match error {
            Some(error) => Err(error.get().to_owned()),
            None => Ok(result.map_or("null", RawValue::get).to_owned()),
        },
    }
}

impl Wip {
    pub(super) fn new() -> Wip {
        Wip {
            target: None,
            next: FIRST_ID,
            paused: false,
            console: false,
            switches: BTreeMap::new(),
        }
    }

    pub(super) fn attached(&self) -> bool {
        self.target.is_some()
    }

    pub(super) fn paused(&self) -> bool {
        self.paused
    }

    pub(super) fn console(&self) -> bool {
        self.console
    }

    pub(super) fn call(&mut self, call: Call) -> Option<(i32, String)> {
        let target_id = self.target.clone()?;
        let id = self.next;
        self.next = id.checked_add(1).unwrap_or(FIRST_ID);
        match call.method() {
            "Console.enable" => self.switches.insert(id, true),
            "Console.disable" => self.switches.insert(id, false),
            _ => None,
        };
        let message = protocol::json(&Numbered {
            id,
            method: call.method,
            params: call.params,
        });
        let outer = protocol::json(&Numbered {
            id,
            method: "Target.sendMessageToTarget".to_owned(),
            params: Some(Wrapped { target_id, message }),
        });
        Some((id, outer))
    }

    fn moved(&mut self, target: Option<String>) -> Option<Message> {
        let had = self.target.is_some();
        self.target = target;
        self.paused = false;
        self.console = false;
        self.switches.clear();
        had.then_some(Message::Moved)
    }

    pub(super) fn receive(&mut self, text: &[u8]) -> serde_json::Result<Option<Message>> {
        let outer: Envelope = serde_json::from_slice(text)?;
        if let (Some(id), Some(_)) = (outer.id, outer.error) {
            self.switches.remove(&id);
            return Ok(Some(reply(id, None, outer.error)));
        }
        let (Some(method), Some(params)) = (outer.method, outer.params) else {
            return Ok(None);
        };
        match method.as_str() {
            "Target.targetCreated" => {
                let Created { target_info } = serde_json::from_str(params.get())?;
                if target_info.kind == "page" && !target_info.is_provisional {
                    return Ok(self.moved(Some(target_info.target_id)));
                }
            }
            "Target.didCommitProvisionalTarget" => {
                let Committed { new_target_id } = serde_json::from_str(params.get())?;
                return Ok(self.moved(Some(new_target_id)));
            }
            "Target.targetDestroyed" => {
                let Destroyed { target_id } = serde_json::from_str(params.get())?;
                if self.target.as_ref() == Some(&target_id) {
                    return Ok(self.moved(None));
                }
            }
            "Target.dispatchMessageFromTarget" => {
                let Wrapped { target_id, message } = serde_json::from_str(params.get())?;
                if self.target.as_ref() == Some(&target_id) {
                    return self.inner(message);
                }
            }
            _ => {}
        }
        Ok(None)
    }

    fn inner(&mut self, text: String) -> serde_json::Result<Option<Message>> {
        let Envelope {
            id,
            method,
            result,
            error,
            ..
        } = serde_json::from_str(&text)?;
        if let Some(id) = id {
            if let Some(on) = self.switches.remove(&id)
                && error.is_none()
            {
                self.console = on;
            }
            return Ok(Some(reply(id, result, error)));
        }
        let Some(method) = method else {
            return Ok(None);
        };
        match method.as_str() {
            "Debugger.paused" => self.paused = true,
            "Debugger.resumed" => self.paused = false,
            _ => {}
        }
        Ok(Some(Message::Event { method, text }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn from_target(target: &str, inner: &str) -> String {
        json!({"method": "Target.dispatchMessageFromTarget", "params": {"targetId": target, "message": inner}}).to_string()
    }

    fn created(target: &str, provisional: bool) -> String {
        json!({"method": "Target.targetCreated", "params": {"targetInfo": {"targetId": target, "type": "page", "isProvisional": provisional}}}).to_string()
    }

    fn take(wip: &mut Wip, text: &str) -> Option<Message> {
        wip.receive(text.as_bytes()).unwrap()
    }

    #[test]
    fn calls_and_messages_follow_the_page_from_target_to_target() {
        let mut wip = Wip::new();
        let enable = || Call::new("Console.enable", None);
        assert_eq!(wip.call(enable()), None);
        assert_eq!(take(&mut wip, &created("page-7", false)), None);
        let (id, text) = wip.call(enable()).unwrap();
        assert_eq!(id, FIRST_ID);
        assert_eq!(
            serde_json::from_str::<Value>(&text).unwrap(),
            json!({"id": FIRST_ID, "method": "Target.sendMessageToTarget", "params": {
                "targetId": "page-7",
                "message": format!(r#"{{"id":{FIRST_ID},"method":"Console.enable"}}"#),
            }})
        );
        assert_eq!(
            take(&mut wip, &json!({"id": FIRST_ID, "result": {}}).to_string()),
            None,
            "the outer reply is not the page's"
        );
        assert!(!wip.console());
        let answer = format!(r#"{{"id":{FIRST_ID},"result":{{"a": [1]}}}}"#);
        assert_eq!(
            take(&mut wip, &from_target("page-7", &answer)),
            Some(Message::Reply {
                id: FIRST_ID,
                result: Ok(r#"{"a": [1]}"#.to_owned())
            })
        );
        assert!(wip.console());
        let paused = r#"{"method":"Debugger.paused","params":{"reason":"Breakpoint"}}"#;
        assert_eq!(
            take(&mut wip, &from_target("page-7", paused)),
            Some(Message::Event {
                method: "Debugger.paused".to_owned(),
                text: paused.to_owned()
            })
        );
        assert!(wip.paused());
        assert_eq!(take(&mut wip, &created("page-9", true)), None);
        assert_eq!(take(&mut wip, &from_target("page-9", paused)), None);
        let commit = json!({"method": "Target.didCommitProvisionalTarget", "params": {"oldTargetId": "page-7", "newTargetId": "page-9"}});
        assert_eq!(take(&mut wip, &commit.to_string()), Some(Message::Moved));
        assert!(!wip.paused() && !wip.console());
        let gone = json!({"method": "Target.targetDestroyed", "params": {"targetId": "page-7"}});
        assert_eq!(take(&mut wip, &gone.to_string()), None);
        assert!(wip.attached());
        assert_eq!(
            take(&mut wip, r#"{"id":9,"error":{"message":"no target"}}"#),
            Some(Message::Reply {
                id: 9,
                result: Err(r#"{"message":"no target"}"#.to_owned())
            })
        );
    }

    #[test]
    fn the_ids_start_again_after_the_last_one_and_a_larger_one_is_an_error() {
        let mut wip = Wip::new();
        take(&mut wip, &created("page-7", false));
        wip.next = i32::MAX;
        let mut id = || wip.call(Call::new("Console.enable", None)).unwrap().0;
        assert_eq!([id(), id()], [i32::MAX, FIRST_ID]);
        let large = r#"{"id":2147483648,"result":{}}"#;
        assert!(
            wip.receive(from_target("page-7", large).as_bytes())
                .is_err()
        );
    }

    #[test]
    fn text_that_serde_json_refuses_as_a_value_passes_unread() {
        let mut wip = Wip::new();
        take(&mut wip, &created("page-7", false));
        let cut = r#"{"method":"Console.messageAdded","params":{"message":{"text":"cut \ud83d"}}}"#;
        assert!(serde_json::from_str::<Value>(cut).is_err());
        assert_eq!(
            take(&mut wip, &from_target("page-7", cut)),
            Some(Message::Event {
                method: "Console.messageAdded".to_owned(),
                text: cut.to_owned()
            })
        );
        let deep = format!("{}{}", "[".repeat(200), "]".repeat(200));
        assert!(serde_json::from_str::<Value>(&deep).is_err());
        assert_eq!(
            take(
                &mut wip,
                &from_target("page-7", &format!(r#"{{"id":5,"result":{deep}}}"#))
            ),
            Some(Message::Reply {
                id: 5,
                result: Ok(deep)
            })
        );
        assert!(
            wip.receive(from_target("page-7", "{").as_bytes()).is_err(),
            "an odd message is an error of that message only"
        );
        assert!(wip.attached());
    }
}
