#![deny(clippy::indexing_slicing, clippy::arithmetic_side_effects)]

use std::collections::BTreeMap;
use std::io;

use ko_config::values::AbsPath;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::base64;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResumeToken(String);

impl ResumeToken {
    pub fn mint() -> io::Result<Self> {
        Ok(Self(base64::encode_url(&ko_sys::entropy::bytes()?)))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<String> for ResumeToken {
    type Error = &'static str;

    fn try_from(text: String) -> Result<Self, Self::Error> {
        if text.len() == 22
            && text
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
        {
            Ok(Self(text))
        } else {
            Err("invalid resume token")
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "Vec<String>", into = "Vec<String>")]
pub struct ResumeArgv(Vec<String>);

impl ResumeArgv {
    pub fn as_slice(&self) -> &[String] {
        &self.0
    }
}

impl TryFrom<Vec<String>> for ResumeArgv {
    type Error = &'static str;

    fn try_from(argv: Vec<String>) -> Result<Self, Self::Error> {
        let first = argv.first().ok_or("empty resume command")?;
        if argv.len() > 64
            || first.is_empty()
            || (!first.starts_with('/') && (first.contains('/') || first.starts_with('-')))
            || argv.iter().any(|arg| arg.chars().any(char::is_control))
        {
            Err("invalid resume command")
        } else {
            Ok(Self(argv))
        }
    }
}

impl From<ResumeArgv> for Vec<String> {
    fn from(argv: ResumeArgv) -> Self {
        argv.0
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct ResumeDir(AbsPath);

impl ResumeDir {
    pub fn as_str(&self) -> &str {
        self.0.as_str()
    }
}

impl TryFrom<String> for ResumeDir {
    type Error = &'static str;
    fn try_from(text: String) -> Result<Self, Self::Error> {
        if text.chars().any(char::is_control) {
            return Err("invalid resume directory");
        }
        AbsPath::try_from(text)
            .map(Self)
            .map_err(|_| "invalid resume directory")
    }
}

impl From<ResumeDir> for AbsPath {
    fn from(dir: ResumeDir) -> Self {
        dir.0
    }
}

impl From<ResumeDir> for String {
    fn from(dir: ResumeDir) -> Self {
        dir.as_str().to_owned()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Report {
    Set {
        argv: ResumeArgv,
        cwd: Option<ResumeDir>,
    },
    Clear,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    Ignored,
    Rejected { pid: Option<u32> },
    Accepted { pid: u32, time: u64, report: Report },
}

pub fn parse(
    body: &[u8],
    token: &ResumeToken,
    now: u64,
    accepted_times: &BTreeMap<u32, u64>,
) -> Outcome {
    if body.len() > 4096 {
        return Outcome::Ignored;
    }
    let Some((signed_bytes, suffix)) = body.split_at_checked(body.len().saturating_sub(69)) else {
        return Outcome::Ignored;
    };
    let Some(hex) = suffix.strip_prefix(b":mac=") else {
        return Outcome::Ignored;
    };
    let mut mac = [0u8; 32];
    let digit = |byte: u8| match byte {
        b'0'..=b'9' => Some(byte.saturating_sub(b'0')),
        b'a'..=b'f' => Some(byte.saturating_sub(b'a').saturating_add(10)),
        _ => None,
    };
    if hex.len() != mac.len().saturating_mul(2) {
        return Outcome::Ignored;
    }
    for (out, &[high, low]) in mac.iter_mut().zip(hex.as_chunks::<2>().0) {
        let (Some(high), Some(low)) = (digit(high), digit(low)) else {
            return Outcome::Ignored;
        };
        *out = high << 4 | low;
    }
    let mut hash = Sha256::new();
    hash.update(signed_bytes);
    hash.update(b":");
    hash.update(token.as_str().as_bytes());
    if hash.finalize().as_slice() != mac {
        return Outcome::Ignored;
    }
    let signed = String::from_utf8_lossy(signed_bytes);
    let pairs: Vec<_> = signed
        .split(':')
        .filter_map(|pair| pair.split_once('='))
        .collect();
    let decimal = |text: &str| {
        text.starts_with(|c: char| ('1'..='9').contains(&c))
            && text.bytes().all(|b| b.is_ascii_digit())
    };
    let pid = pairs
        .iter()
        .find(|(key, _)| *key == "pid")
        .and_then(|(_, value)| decimal(value).then(|| value.parse::<u32>().ok()).flatten());
    let time = pairs
        .iter()
        .find(|(key, _)| *key == "time")
        .and_then(|(_, value)| decimal(value).then(|| value.parse::<u64>().ok()).flatten());
    let Some(time) = time else {
        return Outcome::Ignored;
    };
    if time.abs_diff(now) > 60
        || pid
            .and_then(|pid| accepted_times.get(&pid))
            .is_some_and(|last| time < *last)
    {
        return Outcome::Ignored;
    }
    let rejected = Outcome::Rejected { pid };
    let mut fields = BTreeMap::new();
    for pair in signed.split(':') {
        let Some((key, value)) = pair.split_once('=') else {
            return rejected;
        };
        if key.is_empty()
            || !key.bytes().all(|b| b.is_ascii_lowercase())
            || !value
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.,+/=-".contains(&b))
            || fields.insert(key, value).is_some()
            || key == "mac"
        {
            return rejected;
        }
    }
    let Some(pid) = pid else {
        return rejected;
    };
    if fields.get("need").is_some_and(|value| {
        value
            .split(',')
            .any(|key| !["pid", "time", "mac", "argv", "cwd", "clear", "need"].contains(&key))
    }) {
        return rejected;
    }
    let decode = |value: &str| -> Option<String> {
        let mut padded = value.to_owned();
        if !value.contains('=') {
            while !padded.len().is_multiple_of(4) {
                padded.push('=');
            }
        }
        let bytes = base64::decode(&padded)?;
        if base64::encode(&bytes).trim_end_matches('=') != value.trim_end_matches('=') {
            return None;
        }
        String::from_utf8(bytes).ok()
    };
    let cwd = match fields.get("cwd") {
        Some(value) => match decode(value).and_then(|text| ResumeDir::try_from(text).ok()) {
            Some(path) => Some(path),
            None => return rejected,
        },
        None => None,
    };
    let report = match (fields.get("argv"), fields.get("clear")) {
        (Some(value), None) => {
            let Some(argv) = value
                .split(',')
                .map(decode)
                .collect::<Option<Vec<_>>>()
                .and_then(|argv| ResumeArgv::try_from(argv).ok())
            else {
                return rejected;
            };
            Report::Set { argv, cwd }
        }
        (None, Some(&"1")) => Report::Clear,
        _ => return rejected,
    };
    Outcome::Accepted { pid, time, report }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    #[test]
    fn authenticated_invalid_vectors_and_replay() {
        let token = ResumeToken("dummy-token-replace-me".into());
        for body in [
            "pid=74877:time=1795543200:argv=Li9ydW4uc2g=:mac=54984f6471c00e33d5b392c672fdd25190f4fed4bf67506017a231260e49c20f",
            "pid=74877:time=1795543200:argv=bnZpbQ==:clear=1:mac=afc68c0284d983be987bfa60a6c721849753dfcdc926ac5660064fc4f1e167aa",
            "pid=74877:time=1795543200:argv=bnZpbQ==:cwd=cHJvamVjdA==:mac=5b2fc7bf10f029327a5b81421ab52ab2d6b9cc7e744d09100edb971becac4e17",
            "pid=74877:time=1795543200:argv=bnZpbQ==:need=later:mac=11e8578dae45909d493bbcba36849c5c0d3ba45008d08fa8511caa648ef1bd61",
            "pid=74877:time=1795543200:argv=bnZpbQ==:pid=74877:mac=93d408920445baf83b875c94f07195c0cea29527bce225e1bab78bf58c46d96f",
            "pid=74877:time=1795543200:argv=bnZpbQ==:bad:mac=0c5748558e396d16343f9d26e12bea2ff0e0740c02023047eb46923a9c119a45",
            "pid=74877:time=1795543200:argv=bnZpbQ==:bad!=x:mac=46bff28444dec6347d72403a7e5aba9a62f364c9ed1b5f58ebeecbeb279cc52d",
            "pid=74877:time=1795543200:argv=bnZpbQ==:x=;:mac=823c635145bc02478c609f497d79ab561497d6ee3540fa513b515769f522f4ba",
            "pid=74877:time=1795543200:argv=bnZpbQ=:mac=ba45c0dbe9d290db0ff2aa1d1cebf1efce6ecd7cdb657384a5f97a89c0ebae56",
            "pid=74877:time=1795543200:argv=AA==:mac=5e8dcd2062a47b97f0a173b54ac5336e683838f98ad0e07396415f150b044556",
            "pid=74877:time=1795543200:argv=woA=:mac=6cb85205c7aeed2e3f26fc990be9e85c1cc67bd4f77859029ca6e1765b7721d0",
            "pid=74877:time=1795543200:argv=/w==:mac=e6bf4582c32f64b804e55e39a0a20fab4db7f3b145202cfb260a9a4b75159407",
            "pid=74877:time=1795543200:argv=:mac=b925f004d4d542fff261e5696df30b6d44feedef319d296ff7b0349ae2d69bf5",
            "pid=74877:time=1795543200:clear=0:mac=a7ac2ade238eef2a1ff90cecb4d463c1e794d2172b607f4bda3af824eb28752c",
        ] {
            assert_eq!(
                parse(body.as_bytes(), &token, 1795543200, &BTreeMap::new()),
                Outcome::Rejected { pid: Some(74877) },
                "{body}"
            );
        }
        let clear = b"pid=74877:time=1795543200:clear=1:mac=c30603369f98fef581a4098be889175b0c74f0641e49f8b25f4326cb38f97c93";
        let mut history = BTreeMap::new();
        for body in [clear.as_slice(), b"pid=90412:time=1795543200:argv=cmVzdW1lLXdyYXA=,c3No,ZGV2Ym94:mac=e76149d0ba54a83570ffab0583867dacdfa23928ba9d18604f0badea88b62b65"] {
            let Outcome::Accepted { pid, time, .. } = parse(body, &token, 1795543200, &history) else { panic!("published vector was not accepted"); };
            history.insert(pid, time);
        }
        let older = b"pid=74877:time=1795543199:clear=1:mac=59df56672697ea02dc59b96cb9b7f4077b9be118543e263b72e8820733db1537";
        assert_eq!(parse(older, &token, 1795543200, &history), Outcome::Ignored);
        assert_eq!(parse(b"?", &token, 1795543200, &history), Outcome::Ignored);
        assert_eq!(
            parse(&vec![b'x'; 4097], &token, 1795543200, &history),
            Outcome::Ignored
        );
        for body in [
            "pid=74877:time=1795543200:argv=bnZpbQ==:mac=0000000000000000000000000000000000000000000000000000000000000000",
            "pid=74877:time=1795543200:argv=bnZpbQ==",
            "pid=74877:time=1000000000:argv=bnZpbQ==:mac=db99239bec4f4191c9ab15b54fb9d49e8e55fc96d16683f9e0887995c6d1ff3f",
            "pid=74877:argv=bnZpbQ==:mac=8179cbb493d7f04212e86552ac9dc21f83a4672a223ad103f010ee48b8a63db8",
            "mac=c30603369f98fef581a4098be889175b0c74f0641e49f8b25f4326cb38f97c93:pid=74877:time=1795543200:clear=1",
        ] {
            assert_eq!(
                parse(body.as_bytes(), &token, 1795543200, &BTreeMap::new()),
                Outcome::Ignored
            );
        }
        for body in [
            "pid=74877:time=1795543200:argv=bnZpbQ==:need=argv,cwd,need,pid,time,mac,clear:mac=41c4f4d01866865fa1d630a02e0c8d93d229c4cb3a248c4202d05d3b182c3fef",
            "pid=74877:time=1795543200:argv=bnZpbQ,,:mac=034a04b129d131d23c7ee494ddbd8981606a32dc12707af9e5abc50660c73ce3",
            "pid=74877:time=1795543200:argv=bnZpbQ==:x=ok:mac=b30bbf6a3176415693b5c08c55fd6c5f766bc4f1b91a032c666ca5a398fba8a9",
        ] {
            assert!(matches!(
                parse(body.as_bytes(), &token, 1795543200, &BTreeMap::new()),
                Outcome::Accepted { .. }
            ));
        }
        assert_eq!(parse(b"pid=0:time=1795543200:clear=1:mac=e798caa4d73fd3f72782a1f8b7fdfeaed4562fe026500644a747df1fed7fe912", &token, 1795543200, &history), Outcome::Rejected { pid: None });
        assert_eq!(parse("pid=74877:time=1795543200:argv=bnZpbQ==:x=ÿ:mac=bac86bd690151424543a73c33331a48a8ead12e88a0a1928ffd88cb1caa9f8f1".as_bytes(), &token, 1795543200, &history), Outcome::Rejected { pid: Some(74877) });
        assert!(ResumeArgv::try_from(vec!["x".into(); 64]).is_ok());
        assert_eq!(
            ResumeArgv::try_from(vec!["x".into(); 65]),
            Err("invalid resume command")
        );
    }

    #[test]
    fn published_vectors() {
        let token = ResumeToken("dummy-token-replace-me".into());
        for (body, pid, report) in [
            (
                "pid=74877:time=1795543200:argv=bnZpbQ==,LVM=,L2hvbWUvdXNlci8ubG9jYWwvc3RhdGUvbnZpbS9zZXNzaW9ucy84ZjJjMWQudmlt:mac=9dbb99bfb856749a87563839d7ce9062818d78cf25909db93f309e0cd3b1909b",
                74877,
                Report::Set {
                    argv: ResumeArgv::try_from(vec![
                        "nvim".into(),
                        "-S".into(),
                        "/home/user/.local/state/nvim/sessions/8f2c1d.vim".into(),
                    ])
                    .unwrap(),
                    cwd: None,
                },
            ),
            (
                "pid=74877:time=1795543200:clear=1:mac=c30603369f98fef581a4098be889175b0c74f0641e49f8b25f4326cb38f97c93",
                74877,
                Report::Clear,
            ),
            (
                "pid=74877:time=1795543200:argv=bGF6eWdpdA==:cwd=L2hvbWUvdXNlci9zcmMvcHJvamVjdA==:mac=35cb909805c380336efd3689a125acc774a9dec8422a1d21492ebec06ca758e1",
                74877,
                Report::Set {
                    argv: ResumeArgv::try_from(vec!["lazygit".into()]).unwrap(),
                    cwd: Some(ResumeDir::try_from("/home/user/src/project".to_owned()).unwrap()),
                },
            ),
            (
                "pid=90412:time=1795543200:argv=cmVzdW1lLXdyYXA=,c3No,ZGV2Ym94:mac=e76149d0ba54a83570ffab0583867dacdfa23928ba9d18604f0badea88b62b65",
                90412,
                Report::Set {
                    argv: ResumeArgv::try_from(vec![
                        "resume-wrap".into(),
                        "ssh".into(),
                        "devbox".into(),
                    ])
                    .unwrap(),
                    cwd: None,
                },
            ),
        ] {
            assert_eq!(
                parse(body.as_bytes(), &token, 1795543200, &BTreeMap::new()),
                Outcome::Accepted {
                    pid,
                    time: 1795543200,
                    report
                }
            );
            assert_eq!(
                parse(body.as_bytes(), &token, 1795543261, &BTreeMap::new()),
                Outcome::Ignored
            );
            assert_eq!(
                parse(body.as_bytes(), &token, 1795543139, &BTreeMap::new()),
                Outcome::Ignored
            );
            assert_eq!(
                parse(
                    body.as_bytes().get(..body.len().saturating_sub(1)).unwrap(),
                    &token,
                    1795543200,
                    &BTreeMap::new()
                ),
                Outcome::Ignored
            );
        }
    }
}
