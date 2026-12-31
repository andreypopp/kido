// Each function must accept exactly what pi-schema does (checks.js, formats/typebox/*.js),
// but an int() part of a list or an object also has the safe integer range.

use crate::TableName;
use std::{
    cell::RefCell,
    collections::{BTreeMap, HashSet},
    fmt,
    net::{Ipv4Addr, Ipv6Addr},
    sync::Arc,
};

use ko_wire::protocol::{
    decode, json,
    tools::data::{Additional, Field, FieldType, Format, read_json},
};
use rusqlite::{Connection, functions::FunctionFlags, types::ValueRef};
use serde::de::{DeserializeSeed, Error, MapAccess, SeqAccess, Visitor};

use super::{
    row_id,
    schema::{self, identifier},
};

/// The most bytes of the path in an error text, which `explain` clips as a whole.
const PATH_BYTES: usize = 500;

thread_local! {
    /// The field type of the last refused value of this thread which has a text, and the
    /// rest of the text after the name of the constraint.
    static REFUSED: RefCell<Option<(Arc<FieldType>, String)>> = const { RefCell::new(None) };
}

/// The error text for the failed CHECK `constraint`, if it refused a row id, a list or an
/// object. Call it on the thread of the statement, before anything else runs there.
pub(super) fn refusal(
    tables: &BTreeMap<TableName, schema::Table>,
    constraint: &str,
) -> Option<String> {
    let (source, field) = constraint.rsplit_once('.')?;
    let kind = tables
        .get(&source.into())?
        .definition
        .schema
        .properties
        .get(field)?
        .kind();
    // Service SQL can call koapp_valid, so the note can belong to another call.
    REFUSED.with_borrow(|note| {
        let (of, text) = note.as_ref()?;
        (**of == kind.without_annotations()).then(|| format!("{constraint}{text}"))
    })
}

/// Call it before each statement: a row that `OR IGNORE` skipped leaves its note.
pub(super) fn clear_refusal() {
    REFUSED.set(None);
}

/// Whether `value` meets the rule. An `Err` can have the text of [`refusal`], without the
/// value. NULL passes: NOT NULL is the column's matter.
fn verdict(kind: &FieldType, value: ValueRef<'_>) -> Result<(), Option<String>> {
    let accepted = match (kind, value) {
        (_, ValueRef::Null) => true,
        (FieldType::Array { .. } | FieldType::Object { .. }, value) => {
            return json_fault(kind, value).map_or(Ok(()), |text| Err(Some(text)));
        }
        (FieldType::Boolean { values, .. }, ValueRef::Integer(value @ (0 | 1))) => {
            values.as_ref().is_none_or(|v| v.contains(&(value == 1)))
        }
        (FieldType::Integer { .. } | FieldType::Number { .. }, ValueRef::Integer(value)) => {
            broken_number(kind, value as f64).is_none()
        }
        (FieldType::Number { .. }, ValueRef::Real(value)) => {
            value.is_finite() && broken_number(kind, value).is_none()
        }
        (FieldType::String { .. }, ValueRef::Text(bytes)) => {
            let value = std::str::from_utf8(bytes).map_err(|_| None)?;
            return match broken_string(kind, value) {
                None => Ok(()),
                Some(broken) => Err(row_refusal(kind, value).filter(|_| broken == "pattern")),
            };
        }
        _ => false,
    };
    if accepted { Ok(()) } else { Err(None) }
}

/// The text of a refusal if `value` is not the row id of the rule.
fn row_refusal(kind: &FieldType, value: &str) -> Option<String> {
    let FieldType::String { pattern, .. } = kind else {
        return None;
    };
    let table = row_id::table(pattern.as_deref()?)?;
    if row_id::matches(table, value) {
        return None;
    }
    let got = match value.rsplit_once('_') {
        Some((prefix, _)) if prefix == table => {
            format!("one with other characters or another length after \"{table}_\"")
        }
        Some((prefix, _)) if identifier(prefix) => format!("one with the prefix \"{prefix}\""),
        _ => "one without a table prefix".to_owned(),
    };
    Some(format!(
        ": expected an id of \"{table}\" ({table}_ and 20 characters), got {got}"
    ))
}

/// The keyword of a string rule that `value` does not meet.
fn broken_string(kind: &FieldType, value: &str) -> Option<&'static str> {
    let FieldType::String {
        values,
        min_length,
        max_length,
        pattern,
        format,
        ..
    } = kind
    else {
        return Some("type");
    };
    let length = value.chars().count();
    let other_pattern = |pattern: &str| match pattern {
        r"\S" => !has_non_space(value),
        _ => !row_id::table(pattern).is_some_and(|table| row_id::matches(table, value)),
    };
    let other_format = |format: Format| !match format {
        Format::Uuid => uuid(value),
        Format::DateTime => date_time(value),
        Format::Date => date(value),
        Format::Time => time(value),
        Format::Email => email(value),
        Format::Uri => uri(value),
    };
    [
        (
            "enum",
            values
                .as_ref()
                .is_some_and(|v| !v.iter().any(|v| v == value)),
        ),
        ("minLength", min_length.is_some_and(|n| length < n as usize)),
        ("maxLength", max_length.is_some_and(|n| length > n as usize)),
        ("pattern", pattern.as_deref().is_some_and(other_pattern)),
        ("format", format.is_some_and(other_format)),
    ]
    .into_iter()
    .find_map(|(keyword, broken)| broken.then_some(keyword))
}

/// Why a value is no JSON text of a list or an object of the type. The text starts with
/// the path in the value.
fn json_fault(kind: &FieldType, value: ValueRef<'_>) -> Option<String> {
    let (open, expected) = match kind {
        FieldType::Array { .. } => ('[', ": expected a list as JSON text"),
        _ => ('{', ": expected an object as JSON text"),
    };
    let text = match value {
        ValueRef::Text(bytes) => std::str::from_utf8(bytes).unwrap_or_default(),
        _ => "",
    };
    if !text.trim_start().starts_with(open) {
        return Some(expected.to_owned());
    }
    let mut fault = None;
    let node = Node {
        kind: Some(kind),
        nullable: false,
        fault: &mut fault,
    };
    let error = read_json(text, node).err()?;
    Some(match fault {
        Some(Fault { mut path, reason }) => {
            if path.len() > PATH_BYTES {
                path.truncate(path.floor_char_boundary(PATH_BYTES));
                path.push_str("...");
            }
            format!("{path}: {reason}")
        }
        None if error.to_string().starts_with("recursion limit exceeded") => {
            ": is nested deeper than 127 levels".to_owned()
        }
        None => expected.to_owned(),
    })
}

struct Fault {
    path: String,
    reason: String,
}

/// One value of a JSON text, which is checked while it is parsed.
struct Node<'a, 'f> {
    /// `None` accepts each value without two properties of one name.
    kind: Option<&'a FieldType>,
    nullable: bool,
    fault: &'f mut Option<Fault>,
}

impl<'a, 'f> Node<'a, 'f> {
    fn of(field: Option<&'a Field>, fault: &'f mut Option<Fault>) -> Self {
        Self {
            kind: field.map(Field::kind),
            nullable: matches!(field, Some(Field::Nullable { .. })),
            fault,
        }
    }

    fn fail<E: Error>(self, reason: impl Into<String>) -> Result<(), E> {
        self.fail_at(String::new(), reason)
    }

    fn fail_at<E: Error>(self, path: String, reason: impl Into<String>) -> Result<(), E> {
        *self.fault = Some(Fault {
            path,
            reason: reason.into(),
        });
        Err(E::custom("refused"))
    }

    fn mismatch<E: Error>(self, got: &str) -> Result<(), E> {
        let expected = match self.kind {
            None => return Ok(()),
            Some(FieldType::Boolean { .. }) => "a boolean",
            Some(FieldType::Integer { .. }) => "an integer",
            Some(FieldType::Number { .. }) => "a number",
            Some(FieldType::String { .. }) => "a string",
            Some(FieldType::Array { .. }) => "a list",
            Some(FieldType::Object { .. }) => "an object",
        };
        self.fail(format!("expected {expected}, got {got}"))
    }

    fn keyword<E: Error>(self, broken: Option<&str>) -> Result<(), E> {
        match broken {
            Some(keyword) => self.fail(format!("does not meet \"{keyword}\"")),
            None => Ok(()),
        }
    }
}

/// Puts `segment` before the path of the fault of a child, if it has one.
fn below(fault: &mut Option<Fault>, segment: impl FnOnce() -> String) {
    if let Some(fault) = fault {
        fault.path.insert_str(0, &segment());
    }
}

/// A name from the data can be a value, so only an identifier is shown.
fn segment(name: &str, from_schema: bool) -> String {
    if identifier(name) {
        format!(".{name}")
    } else if from_schema {
        format!("[{}]", json(&name))
    } else {
        "[an unknown property]".to_owned()
    }
}

impl<'de> DeserializeSeed<'de> for Node<'_, '_> {
    type Value = ();

    fn deserialize<D: serde::Deserializer<'de>>(self, deserializer: D) -> Result<(), D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for Node<'_, '_> {
    type Value = ();

    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("a JSON value")
    }

    fn visit_unit<E: Error>(self) -> Result<(), E> {
        if self.nullable {
            return Ok(());
        }
        self.mismatch("null")
    }

    fn visit_bool<E: Error>(self, value: bool) -> Result<(), E> {
        match self.kind {
            Some(FieldType::Boolean { values, .. }) => {
                let other = values.as_ref().is_some_and(|v| !v.contains(&value));
                self.keyword(other.then_some("enum"))
            }
            _ => self.mismatch("a boolean"),
        }
    }

    // As `JSON.parse`, which reads each number as binary64.
    fn visit_i64<E: Error>(self, value: i64) -> Result<(), E> {
        self.visit_f64(value as f64)
    }

    fn visit_u64<E: Error>(self, value: u64) -> Result<(), E> {
        self.visit_f64(value as f64)
    }

    fn visit_f64<E: Error>(self, value: f64) -> Result<(), E> {
        match self.kind {
            Some(FieldType::Integer { .. }) if value.fract() != 0.0 => self.mismatch("a number"),
            // As the CHECK of an `int()` column, although pi-schema accepts more.
            Some(FieldType::Integer { .. }) if value.abs() > 9_007_199_254_740_991.0 => {
                self.fail("is outside the safe integer range")
            }
            Some(kind @ (FieldType::Integer { .. } | FieldType::Number { .. })) => {
                self.keyword(broken_number(kind, value))
            }
            _ => self.mismatch("a number"),
        }
    }

    fn visit_str<E: Error>(self, value: &str) -> Result<(), E> {
        match self.kind {
            Some(kind @ FieldType::String { .. }) => match broken_string(kind, value) {
                Some("pattern") => match row_refusal(kind, value) {
                    Some(text) => self.fail(text.trim_start_matches(": ")),
                    None => self.keyword(Some("pattern")),
                },
                broken => self.keyword(broken),
            },
            _ => self.mismatch("a string"),
        }
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
        let (items, min, max) = match self.kind {
            None => (None, None, None),
            Some(FieldType::Array {
                items,
                min_items,
                max_items,
                ..
            }) => (Some(&**items), *min_items, *max_items),
            Some(_) => return self.mismatch("a list"),
        };
        let mut count = 0_usize;
        loop {
            match seq.next_element_seed(Node::of(items, &mut *self.fault)) {
                Ok(Some(())) => count = count.saturating_add(1),
                Ok(None) => break,
                Err(error) => {
                    below(self.fault, || format!("[{count}]"));
                    return Err(error);
                }
            }
        }
        if min.is_some_and(|n| count < n as usize) {
            return self.fail("has fewer items than \"minItems\"");
        }
        if max.is_some_and(|n| count > n as usize) {
            return self.fail("has more items than \"maxItems\"");
        }
        Ok(())
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
        let object = match self.kind {
            None => None,
            Some(FieldType::Object {
                properties,
                required,
                additional_properties,
                ..
            }) => Some((properties, required, additional_properties)),
            Some(_) => return self.mismatch("an object"),
        };
        let mut names = HashSet::new();
        while let Some(name) = map.next_key::<String>()? {
            let declared = object.and_then(|(properties, ..)| properties.get(&name));
            let from_schema = declared.is_some();
            let field = match (declared, object) {
                (Some(field), _) => Some(field),
                (None, Some((.., Additional::Field(field)))) => Some(&**field),
                (None, Some((.., Additional::Any(false)))) => {
                    let reason = if identifier(&name) {
                        format!("unknown property \"{name}\"")
                    } else {
                        "unknown property".to_owned()
                    };
                    return self.fail(reason);
                }
                (None, _) => None,
            };
            // `json_extract` reads the first of two, `JSON.parse` the last one.
            if names.contains(&name) {
                return self.fail_at(segment(&name, from_schema), "is twice in the object");
            }
            if let Err(error) = map.next_value_seed(Node::of(field, &mut *self.fault)) {
                below(self.fault, || segment(&name, from_schema));
                return Err(error);
            }
            names.insert(name);
        }
        let missing =
            object.and_then(|(_, required, _)| required.iter().find(|name| !names.contains(*name)));
        if let Some(name) = missing {
            return self.fail_at(segment(name, true), "is required");
        }
        Ok(())
    }
}

/// The keyword of a number rule that `value` does not meet.
fn broken_number(kind: &FieldType, value: f64) -> Option<&'static str> {
    let (FieldType::Integer {
        values,
        minimum,
        maximum,
        exclusive_minimum,
        exclusive_maximum,
        multiple_of,
        ..
    }
    | FieldType::Number {
        values,
        minimum,
        maximum,
        exclusive_minimum,
        exclusive_maximum,
        multiple_of,
        ..
    }) = kind
    else {
        return Some("type");
    };
    [
        (
            "enum",
            values
                .as_ref()
                .is_some_and(|v| !v.iter().any(|n| n.get() == value)),
        ),
        ("minimum", minimum.is_some_and(|n| value < n.get())),
        ("maximum", maximum.is_some_and(|n| value > n.get())),
        (
            "exclusiveMinimum",
            exclusive_minimum.is_some_and(|n| value <= n.get()),
        ),
        (
            "exclusiveMaximum",
            exclusive_maximum.is_some_and(|n| value >= n.get()),
        ),
        (
            "multipleOf",
            multiple_of.is_some_and(|n| !is_multiple(value, n.get())),
        ),
    ]
    .into_iter()
    .find_map(|(keyword, broken)| broken.then_some(keyword))
}

/// The CHECK clauses of the column `field`. SQLite's error names their constraint.
pub(super) fn checks(kind: &FieldType, source: &str, field: &str) -> String {
    let column = format!("\"{field}\"");
    let check =
        |expression: String| format!(" CONSTRAINT \"{source}.{field}\" CHECK ({expression})");
    let rule = json(&kind.without_annotations());
    // Only a keyword besides `type` puts a comma in the text.
    let valid = rule.contains(',').then(|| {
        let rule = rule.replace('\'', "''");
        check(format!("koapp_valid('{rule}', {column})"))
    });
    let base = match kind {
        FieldType::Boolean { .. } => check(format!("{column} IN (0, 1)")),
        FieldType::Integer { .. } => check(format!(
            "{column} BETWEEN -9007199254740991 AND 9007199254740991"
        )),
        FieldType::Number { .. } => check(format!("{column} > -9e999 AND {column} < 9e999")),
        FieldType::String { .. } | FieldType::Array { .. } | FieldType::Object { .. } => {
            return valid
                .unwrap_or_else(|| check(format!("{column} IS NULL OR koapp_utf8({column})")));
        }
    };
    base + valid.as_deref().unwrap_or_default()
}

pub(in crate::storage) fn register(db: &Connection) -> rusqlite::Result<()> {
    let flags = FunctionFlags::SQLITE_UTF8
        | FunctionFlags::SQLITE_INNOCUOUS
        | FunctionFlags::SQLITE_DETERMINISTIC;
    db.create_scalar_function("koapp_valid", 2, flags, |ctx| {
        let schema = ctx.get_or_create_aux(
            0,
            |text| -> Result<FieldType, Box<dyn std::error::Error + Send + Sync>> {
                let schema: FieldType = decode(text.as_str()?.as_bytes())?;
                if !schema.valid() {
                    return Err("invalid field type".into());
                }
                Ok(schema)
            },
        )?;
        let value = ctx.get_raw(1);
        let verdict = verdict(&schema, value);
        let accepted = verdict.is_ok();
        REFUSED.set(verdict.err().flatten().map(|text| (schema.clone(), text)));
        Ok(accepted)
    })
}

/// JavaScript `/\S/u`. Rust's `char::is_whitespace` differs at U+0085 and U+FEFF.
fn has_non_space(value: &str) -> bool {
    value.chars().any(|c| {
        !matches!(
            c,
            '\t'..='\r'
                | ' '
                | '\u{a0}'
                | '\u{1680}'
                | '\u{2000}'..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
        )
    })
}

fn is_multiple(value: f64, divisor: f64) -> bool {
    let quotient = value / divisor;
    if quotient.is_finite() && quotient.fract() == 0.0 {
        return true;
    }
    if !quotient.is_finite() {
        return value % divisor == 0.0;
    }
    exact_multiple(value, divisor).unwrap_or(false)
}

/// Divisibility of the shortest decimals that round-trip, which are the ones JavaScript prints.
fn exact_multiple(value: f64, divisor: f64) -> Option<bool> {
    let (vc, ve) = decimal(value)?;
    let (dc, de) = decimal(divisor)?;
    if let Ok(shift) = u32::try_from(ve.checked_sub(de)?) {
        let mut rest = vc.checked_rem(dc)?;
        let mut base = 10u128.checked_rem(dc)?;
        let mut shift = shift;
        while shift > 0 {
            if shift & 1 == 1 {
                rest = rest.checked_mul(base)?.checked_rem(dc)?;
            }
            base = base.checked_mul(base)?.checked_rem(dc)?;
            shift >>= 1;
        }
        return Some(rest == 0);
    }
    let scaled = 10u128
        .checked_pow(u32::try_from(de.checked_sub(ve)?).ok()?)
        .and_then(|power| dc.checked_mul(power));
    match scaled {
        Some(scaled) if scaled <= vc => Some(vc.checked_rem(scaled)? == 0),
        _ => Some(vc == 0),
    }
}

/// `|value|` as `coefficient * 10^exponent`.
fn decimal(value: f64) -> Option<(u128, i32)> {
    let text = format!("{:e}", value.abs());
    let (mantissa, exponent) = text.split_once('e')?;
    let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let coefficient = format!("{whole}{fraction}").parse().ok()?;
    let exponent: i32 = exponent.parse().ok()?;
    let places = i32::try_from(fraction.len()).ok()?;
    Some((coefficient, exponent.checked_sub(places)?))
}

fn digits(value: &[u8]) -> Option<u32> {
    value.iter().try_fold(0u32, |number, byte| {
        let digit = char::from(*byte).to_digit(10)?;
        number.checked_mul(10)?.checked_add(digit)
    })
}

fn date(value: &str) -> bool {
    let &[y0, y1, y2, y3, b'-', m0, m1, b'-', d0, d1] = value.as_bytes() else {
        return false;
    };
    let (Some(year), Some(month), Some(day)) = (
        digits(&[y0, y1, y2, y3]),
        digits(&[m0, m1]),
        digits(&[d0, d1]),
    ) else {
        return false;
    };
    let leap = year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400));
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };
    (1..=days).contains(&day)
}

fn time(value: &str) -> bool {
    clock(value.as_bytes()).unwrap_or(false)
}

fn clock(value: &[u8]) -> Option<bool> {
    let &[h0, h1, b':', m0, m1, b':', s0, s1, ref rest @ ..] = value else {
        return None;
    };
    let hour = digits(&[h0, h1])?;
    let minute = digits(&[m0, m1])?;
    let second = digits(&[s0, s1])?;
    let zone = match rest.split_first() {
        Some((b'.', fraction)) => {
            let count = fraction.iter().take_while(|b| b.is_ascii_digit()).count();
            if count == 0 {
                return None;
            }
            fraction.get(count..)?
        }
        _ => rest,
    };
    let (west, offset) = match *zone {
        [b'Z' | b'z'] => (false, 0),
        [sign @ (b'+' | b'-'), h0, h1, b':', m0, m1] => {
            let hours = digits(&[h0, h1])?;
            let minutes = digits(&[m0, m1])?;
            if hours > 23 || minutes > 59 {
                return None;
            }
            (sign == b'-', hours.checked_mul(60)?.checked_add(minutes)?)
        }
        _ => return None,
    };
    if hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    if second < 60 {
        return Some(true);
    }
    // A leap second is valid only at 23:59 UTC.
    let local = hour.checked_mul(60)?.checked_add(minute)?;
    let shift = if west {
        offset
    } else {
        1440u32.checked_sub(offset)?
    };
    Some(local.checked_add(shift)?.checked_rem(1440)? == 1439)
}

fn date_time(value: &str) -> bool {
    let mut parts = value.split(['t', 'T']);
    matches!(
        (parts.next(), parts.next(), parts.next()),
        (Some(day), Some(clock), None) if date(day) && time(clock)
    )
}

fn uuid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(at, byte)| match at {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        })
}

fn email(value: &str) -> bool {
    let domain = match value.strip_prefix('"') {
        Some(quoted) => after_quote(quoted).and_then(|rest| rest.strip_prefix('@')),
        None => value.split_once('@').and_then(|(local, domain)| {
            local
                .split('.')
                .all(|atom| {
                    !atom.is_empty()
                        && atom.bytes().all(|b| {
                            b.is_ascii_alphanumeric() || b"!#$%&'*+/=?^_`{|}~-".contains(&b)
                        })
                })
                .then_some(domain)
        }),
    };
    domain.is_some_and(mail_domain)
}

fn after_quote(value: &str) -> Option<&str> {
    let mut chars = value.chars();
    loop {
        match chars.next()? {
            '"' => return Some(chars.as_str()),
            '\\' => {
                chars.next().filter(|c| matches!(c, ' '..='~'))?;
            }
            _ => {}
        }
    }
}

fn mail_domain(domain: &str) -> bool {
    if let Some(literal) = domain.strip_prefix('[') {
        let Some(literal) = literal.strip_suffix(']') else {
            return false;
        };
        return match literal.split_at_checked(5) {
            Some((tag, address)) if tag.eq_ignore_ascii_case("IPv6:") => {
                !address.is_empty() && address.bytes().all(|b| b.is_ascii_hexdigit() || b == b':')
            }
            _ => literal.parse::<Ipv4Addr>().is_ok(),
        };
    }
    domain.split('.').all(|label| {
        label.len() <= 63
            && !label.is_empty()
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })
}

fn uri(value: &str) -> bool {
    let Some((scheme, rest)) = value.split_once(':') else {
        return false;
    };
    let (rest, fragment) = rest.split_once('#').unwrap_or((rest, ""));
    let (hier, query) = rest.split_once('?').unwrap_or((rest, ""));
    scheme.starts_with(|c: char| c.is_ascii_alphabetic())
        && scheme
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"+-.".contains(&b))
        && uri_chars(query, b":@/?")
        && uri_chars(fragment, b":@/?")
        && match hier.strip_prefix("//") {
            Some(rest) => {
                let end = rest.find('/').unwrap_or(rest.len());
                rest.split_at_checked(end).is_some_and(|(authority, path)| {
                    uri_authority(authority) && uri_chars(path, b":@/")
                })
            }
            None => uri_chars(hier, b":@/"),
        }
}

fn uri_chars(value: &str, extra: &[u8]) -> bool {
    let mut bytes = value.bytes();
    while let Some(byte) = bytes.next() {
        let valid = if byte == b'%' {
            bytes.next().is_some_and(|b| b.is_ascii_hexdigit())
                && bytes.next().is_some_and(|b| b.is_ascii_hexdigit())
        } else {
            byte.is_ascii_alphanumeric()
                || b"-._~!$&'()*+,;=".contains(&byte)
                || extra.contains(&byte)
        };
        if !valid {
            return false;
        }
    }
    true
}

fn uri_authority(authority: &str) -> bool {
    let host = match authority.split_once('@') {
        Some((user, host)) if uri_chars(user, b":") => host,
        Some(_) => return false,
        None => authority,
    };
    let port = match host.strip_prefix('[') {
        Some(literal) => {
            let Some((literal, after)) = literal.split_once(']') else {
                return false;
            };
            if !ip_literal(literal) {
                return false;
            }
            match after.strip_prefix(':') {
                Some(port) => port,
                None => return after.is_empty(),
            }
        }
        None => {
            let (name, port) = host.split_once(':').unwrap_or((host, ""));
            if !uri_chars(name, b"") {
                return false;
            }
            port
        }
    };
    port.bytes().all(|b| b.is_ascii_digit())
}

fn ip_literal(literal: &str) -> bool {
    let Some(future) = literal.strip_prefix(['v', 'V']) else {
        return literal.parse::<Ipv6Addr>().is_ok();
    };
    future.split_once('.').is_some_and(|(version, address)| {
        !version.is_empty()
            && version.bytes().all(|b| b.is_ascii_hexdigit())
            && !address.is_empty()
            && !address.contains('%')
            && uri_chars(address, b":")
    })
}

#[cfg(test)]
mod tests {
    use rusqlite::{ErrorCode, types::Value};
    use serde::{Deserialize, Serialize};

    use super::*;

    fn table(check: fn(&str) -> bool, cases: &[(&str, bool)]) {
        for (value, expected) in cases {
            assert_eq!(check(value), *expected, "{value:?}");
        }
    }

    #[test]
    fn strings() {
        table(
            has_non_space,
            &[
                ("", false),
                (" \t\r\n\u{b}\u{c}\u{a0}\u{feff}\u{3000}", false),
                ("\u{85}", true),
                ("\u{200b}", true),
                ("\0", true),
            ],
        );
    }

    #[test]
    fn multiples() {
        for (value, divisor, expected) in [
            (0.00751, 0.0001, false),
            (-4.5, 1.5, true),
            (1e-300, 1e300, true),
            (1e-10, 3.0, false),
            (0.30000000000000004, 0.1, false),
        ] {
            assert_eq!(is_multiple(value, divisor), expected, "{value} {divisor}");
        }
    }

    #[test]
    fn dates_and_times() {
        table(
            date,
            &[
                ("2024-00-01", false),
                ("2024-01-01\n", false),
                ("２024-01-01", false),
            ],
        );
        table(
            time,
            &[
                ("12:00:00Z", true),
                ("12:00:00z", true),
                ("12:00:00", false),
                ("12:00:00.123456789012+05:30", true),
                ("12:00:00.Z", false),
                ("00:29:60+00:30", true),
                ("23:29:60-00:30", true),
            ],
        );
        table(
            date_time,
            &[
                ("2024-01-01T00:00:00Z", true),
                ("2024-01-01t00:00:00Z", true),
                ("2024-01-01 00:00:00Z", false),
                ("2024-01-01TT00:00:00Z", false),
            ],
        );
    }

    #[test]
    fn identifiers_and_addresses() {
        table(
            uuid,
            &[
                ("ABCDEF00-0000-0000-0000-000000000000", true),
                ("00000000000000000000000000000000", false),
                ("00000000-0000-0000-0000-00000000000g", false),
            ],
        );
        table(
            email,
            &[
                ("a.b@c-d.e", true),
                ("\"a@b \n é\\\"\"@c", true),
                ("\"a\\\n\"@c", false),
                ("a@[ipv6:::]", true),
                ("a@b\n", false),
            ],
        );
        table(
            uri,
            &[
                ("urn:a:b?c#d", true),
                ("a:%2F", true),
                ("a:%2", false),
                ("http://u:p@h:80/x", true),
                ("http://h:x", false),
                ("http://[::1]:", true),
                ("http://[1:2:3:4:5:6:7::]", true),
                ("http://[1:2:3:4:5:6:7:8::]", false),
                ("http://[::01.2.3.4]", false),
                ("http://[::1%25a]", false),
                ("http://[V1.a:b]", true),
                ("http://[v1.%41]", false),
            ],
        );
    }

    #[derive(Serialize, Deserialize)]
    #[serde(untagged)]
    enum Json {
        Null,
        Bool(bool),
        Number(f64),
        String(String),
        Array(Vec<Json>),
        Object(BTreeMap<String, Json>),
    }

    #[derive(Serialize, Deserialize)]
    struct Entry {
        schema: FieldType,
        cases: Vec<(Json, bool)>,
    }

    fn database() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("PRAGMA trusted_schema=OFF").unwrap();
        register(&db).unwrap();
        let flags = FunctionFlags::SQLITE_UTF8
            | FunctionFlags::SQLITE_INNOCUOUS
            | FunctionFlags::SQLITE_DETERMINISTIC;
        db.create_scalar_function("koapp_utf8", 1, flags, |ctx| {
            Ok(ctx.get_raw(0).as_str().is_ok())
        })
        .unwrap();
        db
    }

    fn create(db: &Connection, table: &str, schema: &FieldType) {
        let storage = match schema {
            FieldType::Boolean { .. } => "INT",
            FieldType::Integer { .. } => "INTEGER",
            FieldType::Number { .. } => "REAL",
            FieldType::String { .. } | FieldType::Array { .. } | FieldType::Object { .. } => "TEXT",
        };
        let checks = checks(schema, table, "c");
        db.execute(
            &format!("CREATE TABLE {table} (\"c\" {storage} NOT NULL{checks}) STRICT"),
            [],
        )
        .unwrap();
    }

    fn inserted(result: rusqlite::Result<usize>) -> bool {
        match result {
            Ok(_) => true,
            Err(error) => {
                assert_eq!(
                    error.sqlite_error_code(),
                    Some(ErrorCode::ConstraintViolation),
                    "{error}"
                );
                false
            }
        }
    }

    /// The value as webview/app/tools/data-values.ts binds it.
    fn bound(schema: &FieldType, value: Json) -> Option<Value> {
        // Column affinity converts a value of another type, so only the column's own type is compared.
        Some(match (schema, value) {
            // A list and an object are stored as their JSON text.
            (FieldType::Array { .. } | FieldType::Object { .. }, value) => {
                Value::Text(json(&value))
            }
            (_, Json::Null) => Value::Null,
            (FieldType::Boolean { .. }, Json::Bool(value)) => Value::Integer(value.into()),
            (FieldType::Integer { .. } | FieldType::Number { .. }, Json::Number(value)) => {
                if value.fract() == 0.0
                    && value.abs() <= 9_007_199_254_740_991.0
                    && !(value == 0.0 && value.is_sign_negative())
                {
                    Value::Integer(value as i64)
                } else {
                    Value::Real(value)
                }
            }
            (FieldType::String { .. }, Json::String(value)) => Value::Text(value),
            _ => return None,
        })
    }

    #[test]
    fn columns_agree_with_pi_schema() {
        let text = include_str!("../../../../webview/app/tools/table-schema-cases.json");
        let entries: Vec<Entry> = decode(text.as_bytes()).unwrap();
        let db = database();
        let (mut total, mut compared) = (0, 0);
        for (at, Entry { schema, cases }) in entries.into_iter().enumerate() {
            assert!(schema.valid(), "{}", json(&schema));
            let table = format!("t{at}");
            create(&db, &table, &schema);
            let mut insert = db
                .prepare(&format!("INSERT INTO {table} VALUES (?1)"))
                .unwrap();
            for (value, verdict) in cases {
                total += 1;
                let shown = json(&value);
                let Some(value) = bound(&schema, value) else {
                    continue;
                };
                assert_eq!(
                    inserted(insert.execute([value])),
                    verdict,
                    "{} {shown}",
                    json(&schema)
                );
                compared += 1;
            }
        }
        assert!(compared * 10 > total * 9, "{compared} of {total}");
    }

    fn field(text: &str) -> FieldType {
        decode(text.as_bytes()).unwrap()
    }

    #[test]
    fn column_checks() {
        let plain = field(r#"{"type":"string"}"#);
        let named = field(r#"{"type":"string","title":"T","description":"D"}"#);
        assert_eq!(checks(&plain, "t", "c"), checks(&named, "t", "c"));
        assert_eq!(
            checks(
                &field(r#"{"type":"number","title":"T","minimum":1.0,"maximum":1.5}"#),
                "s.t",
                "c"
            ),
            concat!(
                r#" CONSTRAINT "s.t.c" CHECK ("c" > -9e999 AND "c" < 9e999)"#,
                r#" CONSTRAINT "s.t.c" CHECK (koapp_valid('{"type":"number","minimum":1,"maximum":1.5}', "c"))"#
            )
        );
        let db = database();
        let short = field(r#"{"type":"string","maxLength":5}"#);
        for (table, schema) in [("plain", &plain), ("short", &short)] {
            create(&db, table, schema);
            let sql = format!("INSERT INTO {table} VALUES (CAST(x'ff' AS TEXT))");
            assert!(!inserted(db.execute(&sql, [])), "{table}");
        }
        create(
            &db,
            "quoted",
            &field(r#"{"type":"string","enum":["it's"]}"#),
        );
        assert!(inserted(
            db.execute("INSERT INTO quoted VALUES ('it''s')", [])
        ));
        assert!(!inserted(
            db.execute("INSERT INTO quoted VALUES ('its')", [])
        ));
        for schema in [
            "{",
            r#"{"type":"string","minLength":null}"#,
            r#"{"type":"string","minimum":1}"#,
            r#"{"type":"number","multipleOf":0}"#,
        ] {
            let result = db.query_row("SELECT koapp_valid(?1, 'a')", [schema], |row| {
                row.get::<_, bool>(0)
            });
            assert!(result.is_err(), "{schema}");
        }
    }
}
