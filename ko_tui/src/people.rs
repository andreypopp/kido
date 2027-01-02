use ko_vt::unicode::width;
use ko_wire::protocol::{Person, Present};

fn long(person: &Person) -> String {
    String::from(person.name.clone().unwrap_or_else(|| person.login.clone()))
}

fn first(person: &Person) -> String {
    let long = long(person);
    match person.name {
        Some(_) => long.split(' ').next().unwrap_or_default().to_owned(),
        None => long,
    }
}

// The rule of koa/person.ts.
fn short(person: &Person, people: &[Present]) -> String {
    let clash = |text: fn(&Person) -> String| {
        people
            .iter()
            .any(|other| other.person.login != person.login && text(&other.person) == text(person))
    };
    if !clash(first) {
        first(person)
    } else if clash(long) && person.name.is_some() {
        format!("{} ({})", long(person), String::from(person.login.clone()))
    } else {
        long(person)
    }
}

/// The short names, by long name without case, then by login.
pub(crate) fn names(people: &[Present]) -> Vec<String> {
    let mut sorted: Vec<&Person> = people.iter().map(|present| &present.person).collect();
    sorted.sort_by_cached_key(|person| {
        (
            long(person).to_lowercase(),
            String::from(person.login.clone()),
        )
    });
    sorted
        .into_iter()
        .map(|person| short(person, people))
        .collect()
}

/// The names that fit `room` cells: names go from the end and "+N" counts them. One name that
/// does not fit is cut.
pub(crate) fn fit(names: &[String], room: usize) -> String {
    for shown in (1..=names.len().min(3)).rev() {
        let mut text = names[..shown].join(", ");
        let rest = match names.len() - shown {
            0 => String::new(),
            more => format!(" +{more}"),
        };
        if width(&text) + width(&rest) <= room {
            return text + &rest;
        }
        if shown > 1 {
            continue;
        }
        while text.pop().is_some() && !text.is_empty() {
            if width(&text) + 1 + width(&rest) <= room {
                return format!("{text}\u{2026}{rest}");
            }
        }
    }
    String::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn people(all: &[(&str, Option<&str>)]) -> Vec<Present> {
        all.iter()
            .map(|(login, name)| Present {
                person: Person {
                    login: (*login).to_owned().try_into().unwrap(),
                    name: name.map(|name| name.to_owned().try_into().unwrap()),
                    owner: false,
                },
                devices: Vec::new(),
            })
            .collect()
    }

    #[test]
    fn names_are_sorted_short_and_cut_after_three() {
        assert_eq!(fit(&names(&[]), 80), "");
        let four = people(&[
            ("zed", None),
            ("cy", Some("Cy Dahl")),
            ("ana", Some("Ana Lind")),
            ("bo", Some("bo Berg")),
        ]);
        assert_eq!(fit(&names(&four), 80), "Ana, bo, Cy +1");
    }

    #[test]
    fn a_clash_takes_the_long_name_then_the_login() {
        let first = people(&[("al", Some("Ana Lind")), ("ab", Some("Ana Berg"))]);
        assert_eq!(fit(&names(&first), 80), "Ana Berg, Ana Lind");
        let long = people(&[("b", Some("Ana Lind")), ("a", Some("Ana Lind"))]);
        assert_eq!(fit(&names(&long), 80), "Ana Lind (a), Ana Lind (b)");
        let login = people(&[("ana", None), ("x", Some("ana"))]);
        assert_eq!(fit(&names(&login), 80), "ana, ana (x)");
    }

    #[test]
    fn names_go_from_the_end_then_the_last_one_is_cut() {
        let four = ["Ana", "Bo", "Cy", "Di"].map(str::to_owned);
        let fitted = [14, 13, 10, 9, 6, 5, 4].map(|room| fit(&four, room));
        assert_eq!(
            fitted,
            [
                "Ana, Bo, Cy +1",
                "Ana, Bo +2",
                "Ana, Bo +2",
                "Ana +3",
                "Ana +3",
                "A\u{2026} +3",
                ""
            ]
        );
    }
}
