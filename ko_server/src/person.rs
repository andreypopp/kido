use ko_sys::user::Account;
use ko_wire::http::Head;
use ko_wire::ids::{PaneId, PersonName};
use ko_wire::protocol::{Error, ErrorKind, PERSON_LOGIN_HEADER, PERSON_NAME_HEADER, Person};

use crate::server::Origin;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Caller {
    Pane(PaneId),
    User(Person),
}

impl Caller {
    pub(crate) fn person(&self) -> Option<&Person> {
        match self {
            Caller::Pane(_) => None,
            Caller::User(person) => Some(person),
        }
    }

    pub(crate) fn pane(&self) -> Option<PaneId> {
        match self {
            Caller::Pane(pane) => Some(*pane),
            Caller::User(_) => None,
        }
    }
}

pub(crate) fn owner(uid: u32) -> Person {
    of_account(uid, ko_sys::user::account(uid).ok().flatten())
}

pub(crate) fn other(uid: u32) -> Person {
    Person {
        owner: false,
        ..owner(uid)
    }
}

fn of_account(uid: u32, account: Option<Account>) -> Person {
    let (login, full_name) =
        account.map_or((None, None), |account| (account.login, account.full_name));
    Person {
        login: login
            .and_then(|login| PersonName::try_from(login).ok())
            .unwrap_or_else(|| PersonName::of_uid(uid)),
        name: full_name.and_then(|gecos| {
            let name = gecos.split(',').next().unwrap_or_default();
            PersonName::try_from(name.to_owned()).ok()
        }),
        owner: true,
    }
}

pub(crate) fn of_request(origin: &Origin, head: &Head, owner: &Person) -> Result<Person, Error> {
    let values = |wanted: &str| -> Vec<&String> {
        head.headers()
            .iter()
            .filter(|(name, _)| name.eq_ignore_ascii_case(wanted))
            .map(|(_, value)| value)
            .collect()
    };
    let (logins, names) = (values(PERSON_LOGIN_HEADER), values(PERSON_NAME_HEADER));
    let invalid = |message: &str| Error::new(ErrorKind::Invalid, message);
    let parse = |value: &String, message: &str| {
        PersonName::try_from(value.clone()).map_err(|_| invalid(message))
    };
    match (origin, logins.as_slice(), names.as_slice()) {
        (Origin::Account(person), [], []) => Ok(person.clone()),
        (_, [], []) => Ok(owner.clone()),
        (Origin::Host | Origin::Account(_) | Origin::Runtime(_), ..) => Err(Error::new(
            ErrorKind::Refused,
            "Remote-User and Remote-Name are only for the proxy's connection",
        )),
        (Origin::Proxy, [login], names @ ([] | [_])) => {
            let login = parse(login, "invalid Remote-User")?;
            Ok(Person {
                owner: login == owner.login,
                name: names
                    .first()
                    .map(|name| parse(name, "invalid Remote-Name"))
                    .transpose()?,
                login,
            })
        }
        (Origin::Proxy, [], _) => Err(invalid("Remote-Name needs Remote-User")),
        (Origin::Proxy, ..) => Err(invalid("Remote-User or Remote-Name occurs more than once")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ko_wire::http::{Parsed, parse_head};

    fn person(login: &str, name: Option<&str>, owner: bool) -> Person {
        Person {
            login: login.to_owned().try_into().unwrap(),
            name: name.map(|name| name.to_owned().try_into().unwrap()),
            owner,
        }
    }

    #[test]
    fn the_owner_comes_from_the_account() {
        let account = |login: Option<&str>, full_name: Option<&str>| {
            Some(Account {
                login: login.map(str::to_owned),
                full_name: full_name.map(str::to_owned),
                shell: None,
            })
        };
        assert_eq!(
            [
                of_account(501, account(Some("ana"), Some("Ana Lind,Room 1,,"))),
                of_account(501, account(Some("ana"), Some(",Room 1"))),
                of_account(501, account(Some("a\nb"), None)),
                of_account(501, None),
            ],
            [
                person("ana", Some("Ana Lind"), true),
                person("ana", None, true),
                person("uid-501", None, true),
                person("uid-501", None, true),
            ]
        );
    }

    #[test]
    fn only_the_proxy_names_a_person_and_a_bad_name_is_never_the_owner() {
        let owner = person("boss", Some("The Boss"), true);
        let of = |origin: Origin, headers: &str| {
            let text = format!("GET / HTTP/1.1\r\n{headers}\r\n");
            let Parsed::Complete { head, .. } = parse_head(text.as_bytes(), &mut 0) else {
                panic!("{headers:?}");
            };
            of_request(&origin, &head, &owner).map_err(|error| error.kind)
        };
        for headers in ["Remote-User: ana\r\n", "remote-name: Ana\r\n"] {
            assert_eq!(of(Origin::Host, headers), Err(ErrorKind::Refused));
        }
        let ana = person("ana", Some("Ana"), false);
        assert_eq!(of(Origin::Account(ana.clone()), ""), Ok(ana.clone()));
        assert_eq!(
            of(Origin::Account(ana), "Remote-User: boss\r\n"),
            Err(ErrorKind::Refused)
        );
        assert_eq!(of(Origin::Host, ""), Ok(owner.clone()));
        assert_eq!(of(Origin::Proxy, ""), Ok(owner.clone()));
        assert_eq!(
            of(Origin::Proxy, "Remote-User: ana\r\nRemote-Name: Ana\r\n"),
            Ok(person("ana", Some("Ana"), false))
        );
        assert_eq!(
            of(Origin::Proxy, "REMOTE-USER: boss\r\n"),
            Ok(person("boss", None, true))
        );
        for headers in [
            "Remote-Name: Ana\r\n",
            "Remote-User: ana\r\nRemote-User: ana\r\n",
            "Remote-User: ana\r\nRemote-Name: A\r\nRemote-Name: A\r\n",
            "Remote-User:\r\n",
            "Remote-User: a\tb\r\n",
            "Remote-User: ana\r\nRemote-Name:\r\n",
        ] {
            assert_eq!(
                of(Origin::Proxy, headers),
                Err(ErrorKind::Invalid),
                "{headers:?}"
            );
        }
    }
}
