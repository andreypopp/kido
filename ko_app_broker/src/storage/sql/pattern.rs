// A pattern gives the verdict of pi-schema: `new RegExp(source, "u")`, else `new RegExp(source)`,
// searched without an anchor. webview/app/tools/table-pattern.ts refuses the same forms.

use std::{
    collections::HashMap,
    iter::Peekable,
    str::CharIndices,
    sync::{Arc, LazyLock, Mutex, PoisonError},
};

use regress::Regex;

const MAX_SOURCE: usize = 8 * 1024;
/// A match of an accepted pattern with a repeated group allocates up to 4 KiB for each
/// byte of text, and a failed allocation ends the broker. At both limits that is 1 GiB.
const MAX_TEXT: usize = 256 * 1024;
const MAX_WEIGHT: u64 = 16;

/// The source bytes that the cache keeps. A compiled pattern takes up to 1 KiB for each.
/// A new pattern that does not fit empties the cache first; each pattern is shorter than it.
const CACHE: usize = 64 * 1024;

/// Compiled patterns by source, for all connections of the process: a compiled pattern
/// depends on its source only, and each statement would else compile it again.
static COMPILED: LazyLock<Mutex<HashMap<String, Arc<Pattern>>>> = LazyLock::new(Mutex::default);

pub(super) fn compiled(source: &str) -> Result<Arc<Pattern>, &'static str> {
    // The map has no state that a panic can leave broken.
    let lock = || COMPILED.lock().unwrap_or_else(PoisonError::into_inner);
    let found = lock().get(source).map(Arc::clone);
    if let Some(found) = found {
        return Ok(found);
    }
    // A compile can take seconds, so no other thread waits for it.
    let new = Arc::new(Pattern::new(source)?);
    let mut all = lock();
    if let Some(found) = all.get(source) {
        return Ok(Arc::clone(found));
    }
    if all
        .keys()
        .map(String::len)
        .sum::<usize>()
        .saturating_add(source.len())
        > CACHE
    {
        all.clear();
    }
    all.insert(source.to_owned(), Arc::clone(&new));
    Ok(new)
}

#[derive(Debug)]
pub(super) struct Pattern {
    regex: Regex,
    unicode: bool,
    /// The match keeps state for each character of the text.
    grows: bool,
}

impl Pattern {
    /// The error says why the pattern is refused.
    pub(super) fn new(source: &str) -> Result<Self, &'static str> {
        if source.len() > MAX_SOURCE {
            return Err("is longer than 8 KiB; shorten it");
        }
        let (regex, unicode) = match compile(source, true) {
            Ok(regex) => (regex, true),
            Err(_) => (
                compile(source, false).map_err(|_| "is not a regular expression")?,
                false,
            ),
        };
        // Only the verdict counts, so a capture without a backreference costs memory for nothing.
        let scan = scan(source, unicode)?;
        let regex = match scan.rewritten {
            Some(rewritten) => compile(&rewritten, unicode).map_err(|_| "cannot be compiled")?,
            None => regex,
        };
        Ok(Self {
            regex,
            unicode,
            grows: scan.grows,
        })
    }

    /// Whether the text is so long that a match could exhaust the memory.
    pub(super) fn too_long(&self, text: &[u8]) -> bool {
        self.grows && text.len() > MAX_TEXT
    }

    pub(super) fn matches(&self, text: &str) -> bool {
        let text: Vec<u16> = text.encode_utf16().collect();
        if self.unicode {
            self.regex.find_from_utf16(&text, 0).next().is_some()
        } else {
            self.regex.find_from_ucs2(&text, 0).next().is_some()
        }
    }
}

fn compile(source: &str, unicode: bool) -> Result<Regex, regress::Error> {
    if unicode {
        Regex::from_unicode(source.chars().map(u32::from), "u")
    } else {
        Regex::from_unicode(source.encode_utf16().map(u32::from), "")
    }
}

type Rest<'a> = Peekable<CharIndices<'a>>;

#[derive(Default)]
struct Group {
    /// An alternative before the current one can match the empty string.
    empty: bool,
    /// The current alternative uses a character each time it matches.
    consumes: bool,
    weight: u64,
    lookaround: bool,
    /// A quantifier applies to more than one character: a group, a backreference or `\b`.
    grows: bool,
}

impl Group {
    /// An atom that is not a group: `consumes` when each match of it uses a character.
    fn atom(&mut self, consumes: bool, rest: &mut Rest<'_>) {
        let times = quantifier(rest);
        self.grows |= !consumes && times.is_some();
        match (consumes, times) {
            (true, Some(0)) => (),
            (true, _) => self.consumes = true,
            (false, Some(times @ 2..)) => self.weight = self.weight.saturating_add(times),
            (false, _) => (),
        }
    }
}

struct Scan {
    /// The source without captures, if no backreference needs them.
    rewritten: Option<String>,
    grows: bool,
}

/// Refuses what regress matches in another way than JavaScript, and what can exhaust memory.
/// `source` compiles.
fn scan(source: &str, unicode: bool) -> Result<Scan, &'static str> {
    let mut escapes = source.chars();
    let mut keep = false;
    while let Some(c) = escapes.next() {
        keep |= c == '\\' && matches!(escapes.next(), Some('1'..='9' | 'k'));
    }
    let mut rest = source.char_indices().peekable();
    let mut captures = Vec::new();
    let mut open = Vec::new();
    let mut group = Group::default();
    while let Some((at, c)) = rest.next() {
        match c {
            '\\' => {
                let consumes = escape(&mut rest, unicode)?;
                group.atom(consumes, &mut rest);
            }
            '[' => {
                while let Some((_, c)) = rest.next() {
                    match c {
                        '\\' => {
                            escape(&mut rest, unicode)?;
                        }
                        ']' => break,
                        _ => (),
                    }
                }
                group.atom(true, &mut rest);
            }
            '(' => {
                let mut lookaround = false;
                let mut capture = None;
                if rest.next_if(|(_, c)| *c == '?').is_none() {
                    capture = Some(at.saturating_add(1));
                } else if rest.next_if(|(_, c)| *c == '<').is_some() {
                    lookaround = matches!(rest.peek(), Some((_, '=' | '!')));
                    if !lookaround {
                        let end = rest
                            .by_ref()
                            .find(|(_, c)| *c == '>')
                            .map_or(at, |(at, _)| at);
                        capture = Some(end.saturating_add(1));
                    }
                } else {
                    lookaround = matches!(rest.peek(), Some((_, '=' | '!')));
                    let mut sets = true;
                    while let Some((_, flag)) =
                        rest.next_if(|(_, c)| matches!(c, 'i' | 'm' | 's' | '-'))
                    {
                        sets &= flag != '-';
                        if !unicode && sets && flag == 'i' {
                            return Err(
                                "sets the i flag in a group and is not valid with the u flag; \
                                 list both cases in a class",
                            );
                        }
                    }
                }
                // The `?` of `(?:` and `(?=` is no atom.
                rest.next_if(|(_, c)| matches!(c, ':' | '=' | '!'));
                let mut inner = Group {
                    lookaround,
                    ..Group::default()
                };
                if let Some(end) = capture {
                    captures.push(at..end);
                    inner.weight = u64::from(keep);
                }
                open.push(std::mem::replace(&mut group, inner));
            }
            ')' => {
                let Some(outer) = open.pop() else { continue };
                let inner = std::mem::replace(&mut group, outer);
                let consumes = !inner.lookaround && !inner.empty && inner.consumes;
                let times = quantifier(&mut rest);
                let mut weight = inner.weight;
                match times {
                    Some(times @ 2..) if !consumes => {
                        weight = weight.max(1).saturating_mul(times);
                    }
                    _ => (),
                }
                group.weight = group.weight.saturating_add(weight);
                group.consumes |= consumes && times != Some(0);
                group.grows |= inner.grows || times.is_some();
            }
            '|' => {
                group.empty |= !group.consumes;
                group.consumes = false;
            }
            '^' | '$' => (),
            _ => group.atom(true, &mut rest),
        }
    }
    if group.weight > MAX_WEIGHT {
        return Err(
            "repeats a part that can match nothing too often; lower the count, \
             or make each repeat use a character",
        );
    }
    let grows = group.grows;
    if keep || captures.is_empty() {
        return Ok(Scan {
            rewritten: None,
            grows,
        });
    }
    let mut rewritten = String::new();
    let mut from = 0;
    for capture in captures {
        rewritten.extend(source.get(from..capture.start));
        rewritten.push_str("(?:");
        from = capture.end;
    }
    rewritten.extend(source.get(from..));
    Ok(Scan {
        rewritten: Some(rewritten),
        grows,
    })
}

/// The rest of an escape. True when it stands for a character.
fn escape(rest: &mut Rest<'_>, unicode: bool) -> Result<bool, &'static str> {
    let Some((_, c)) = rest.next() else {
        return Ok(false);
    };
    let hex = |rest: &mut Rest<'_>, count| {
        let mut ahead = rest.clone();
        let digits: String = std::iter::from_fn(|| ahead.next_if(|(_, c)| c.is_ascii_hexdigit()))
            .take(count)
            .map(|(_, c)| c)
            .collect();
        let found = (digits.len() == count).then(|| u32::from_str_radix(&digits, 16).ok())?;
        *rest = ahead;
        found
    };
    let braces = |rest: &mut Rest<'_>| {
        if rest.peek().is_some_and(|(_, c)| *c == '{') {
            rest.find(|(_, c)| *c == '}');
        }
    };
    match c {
        'b' | 'B' => return Ok(false),
        '1'..='9' => {
            while rest.next_if(|(_, c)| c.is_ascii_digit()).is_some() {}
            return Ok(false);
        }
        '0' => while rest.next_if(|(_, c)| c.is_ascii_digit()).is_some() {},
        'k' if rest.peek().is_some_and(|(_, c)| *c == '<') => {
            rest.find(|(_, c)| *c == '>');
            return Ok(false);
        }
        'c' => {
            rest.next_if(|(_, c)| c.is_ascii_alphabetic());
        }
        'x' => {
            hex(rest, 2);
        }
        'p' | 'P' if unicode => braces(rest),
        'u' => {
            let mut ahead = rest.clone();
            let next = (ahead.next().map(|x| x.1), ahead.next().map(|x| x.1));
            if !unicode && next.0 == Some('{') {
                return Err(
                    "has \\u{ and is not valid with the u flag; write the character itself",
                );
            }
            if unicode && next.0 == Some('{') {
                braces(rest);
            } else if let Some(unit @ 0xd800..=0xdfff) = hex(rest, 4) {
                if !unicode {
                    return Err(
                        "has an escaped surrogate and is not valid with the u flag; \
                         write the character itself",
                    );
                }
                // regress takes a short `\u` here for valid with the u flag, JavaScript does not.
                let mut after = rest.clone();
                if unit < 0xdc00
                    && after.next().is_some_and(|x| x.1 == '\\')
                    && after.next().is_some_and(|x| x.1 == 'u')
                    && hex(&mut after, 4).is_none()
                {
                    return Err(
                        "has a \\u escape after a surrogate that is not four hex digits; \
                         write four digits",
                    );
                }
            }
        }
        _ => (),
    }
    Ok(true)
}

/// Takes a following quantifier and gives its lower bound.
fn quantifier(rest: &mut Rest<'_>) -> Option<u64> {
    let mut ahead = rest.clone();
    let least = match ahead.next()?.1 {
        '*' | '?' => 0,
        '+' => 1,
        '{' => {
            let mut least = None;
            while let Some((_, digit)) = ahead.next_if(|(_, c)| c.is_ascii_digit()) {
                let digit = u64::from(digit.to_digit(10)?);
                least = Some(
                    least
                        .unwrap_or(0u64)
                        .saturating_mul(10)
                        .saturating_add(digit),
                );
            }
            if ahead.next_if(|(_, c)| *c == ',').is_some() {
                while ahead.next_if(|(_, c)| c.is_ascii_digit()).is_some() {}
            }
            ahead.next_if(|(_, c)| *c == '}')?;
            least?
        }
        _ => return None,
    };
    ahead.next_if(|(_, c)| *c == '?');
    *rest = ahead;
    Some(least)
}

#[cfg(test)]
mod tests {
    use ko_wire::protocol::decode;
    use serde::{Deserialize, Serialize};

    use super::*;

    #[derive(Serialize, Deserialize)]
    struct Case {
        pattern: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        broker: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        sdk: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        values: Option<Vec<(String, bool)>>,
    }

    #[test]
    fn verdicts_agree_with_javascript() {
        let text = include_str!("../../../../webview/app/tools/pattern-cases.json");
        let cases: Vec<Case> = decode(text.as_bytes()).unwrap();
        let mut wrong = Vec::new();
        for Case {
            pattern,
            broker,
            values,
            ..
        } in cases
        {
            let found = Pattern::new(&pattern);
            assert_eq!(found.is_err(), broker.is_some(), "{pattern:?} {found:?}");
            for (value, verdict) in values.unwrap_or_default() {
                if found.as_ref().unwrap().matches(&value) != verdict {
                    wrong.push(format!("{pattern:?} {value:?} {verdict}"));
                }
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    #[test]
    fn limits_memory_only_for_a_repeated_group() {
        let long = vec![b'a'; MAX_TEXT + 1];
        for (source, too_long) in [
            (r"\S", false),
            ("^[a-z]+a?.*?$", false),
            ("(a|b)c", false),
            ("(?:a)?", true),
            ("^(?:a|b)*$", true),
            (r"(a)\1*", true),
            (r"a\b{2}", true),
            ("(?:(?=a*)b)", false),
        ] {
            let pattern = Pattern::new(source).unwrap();
            assert_eq!(pattern.too_long(&long), too_long, "{source}");
            assert!(!pattern.too_long(&long[1..]), "{source}");
        }
    }

    /// The release build does this on 2 MiB of stack, a debug build does not.
    #[test]
    fn compiles_the_largest_shapes() {
        let worst = || {
            assert!(Pattern::new(&"a".repeat(MAX_SOURCE + 1)).is_err());
            for source in [
                "a|".repeat(MAX_SOURCE / 2),
                format!("{}{}", "(?=".repeat(255), ")".repeat(255)),
                format!("{}{}", "(?<=".repeat(255), ")".repeat(255)),
                format!("{}{}", "(?:".repeat(255), ")".repeat(255)),
            ] {
                assert!(Pattern::new(&source).unwrap().matches("a"), "{source}");
            }
            assert!(Pattern::new(&"(".repeat(MAX_SOURCE)).is_err());
        };
        std::thread::Builder::new()
            .stack_size(64 << 20)
            .spawn(worst)
            .unwrap()
            .join()
            .unwrap();
    }
}
