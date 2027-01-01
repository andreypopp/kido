//! The members of an aggregate that joins texts in an order.

use std::collections::BTreeMap;
use std::rc::Rc;

use super::sort::{Sort, SortKey};
use super::{Value, text_len};
use crate::ivm::Error;
use crate::ivm_plan::MAX_TEXT;
use crate::ivm_plan::logical::{ListKind, Listing, Separator};

/// The fixed memory of a member: its entry, its counts and the headers.
const MEMBER_BYTES: usize = 192;

/// The values are positions in the values of an input row of the aggregate.
pub(super) type Spec = Listing<usize, Sort<usize>>;

#[derive(Clone, Debug)]
struct Content {
    text: Rc<str>,
    separator: Rc<str>,
}

#[derive(Debug)]
struct Member {
    content: Content,
    /// The rows with this key, more than one only with DISTINCT.
    rows: i64,
}

#[derive(Debug, Default)]
pub(super) struct Change {
    weight: i64,
    /// With DISTINCT, the text of the rows of this value.
    text: Option<Rc<str>>,
    new: Option<Content>,
}

/// The changes of the members of one group in one step.
pub(super) type Changes = BTreeMap<SortKey, Change>;

#[derive(Debug, Default)]
pub(super) struct Members(BTreeMap<SortKey, Member>);

fn member_bytes(key: &SortKey, content: &Content) -> Result<usize, Error> {
    key.retained_bytes()?
        .checked_add(content.text.len())
        .and_then(|bytes| bytes.checked_add(content.separator.len()))
        .and_then(|bytes| bytes.checked_add(MEMBER_BYTES))
        .ok_or(Error::Overflow)
}

/// Adds the row with the values to the changes. A row without a member text
/// changes nothing.
pub(super) fn collect(
    spec: &Spec,
    changes: &mut Changes,
    member: &Value,
    values: &[Value],
    weight: i64,
) -> Result<(), Error> {
    let Value::Text(text) = member else {
        return match member {
            Value::Null => Ok(()),
            _ => Err(Error::InvalidValue),
        };
    };
    let read = |at: usize| values.get(at).cloned().ok_or(Error::InvalidValue);
    let separator = match &spec.separator {
        Separator::Constant(text) => text.clone(),
        &Separator::Value(at) => match read(at)? {
            Value::Null => Rc::from(""),
            Value::Text(text) => text,
            _ => return Err(Error::InvalidValue),
        },
    };
    let change = changes.entry(SortKey::new(&spec.order, read)?).or_default();
    change.weight = change.weight.checked_add(weight).ok_or(Error::Overflow)?;
    // A removed and an added row would cancel out with another text left.
    if spec.distinct && change.text.get_or_insert_with(|| text.clone()) != text {
        return Err(Error::InvalidValue);
    }
    if weight > 0 {
        change.new = Some(Content {
            text: text.clone(),
            separator,
        });
    }
    Ok(())
}

impl Members {
    pub(super) fn len(&self) -> usize {
        self.0.len()
    }

    /// The members after the changes, or an error if the changes are not those
    /// of these members.
    pub(super) fn after(&self, spec: &Spec, changes: &Changes) -> Result<usize, Error> {
        let mut len = self.0.len();
        for (key, change) in changes {
            let old = self.0.get(key);
            let before = old.map_or(0, |member| member.rows);
            let rows = before.checked_add(change.weight).ok_or(Error::Overflow)?;
            if rows < 0
                || !spec.distinct && rows > 1
                || before == 0 && rows == 0 && change.new.is_some()
            {
                return Err(Error::Underflow);
            }
            // With DISTINCT, the rows of one value must give one text.
            if spec.distinct
                && let (Some(old), Some(new)) = (old, &change.new)
                && old.content.text != new.text
            {
                return Err(Error::InvalidValue);
            }
            match (before, rows) {
                (0, 1..) => len = len.checked_add(1).ok_or(Error::Overflow)?,
                (1.., 0) => len = len.checked_sub(1).ok_or(Error::Underflow)?,
                _ => {}
            }
        }
        Ok(len)
    }

    /// Applies changes that [`Members::after`] accepted. `record` takes the
    /// weight and the bytes of each member that changes.
    pub(super) fn apply(
        &mut self,
        changes: Changes,
        record: &mut impl FnMut(i64, usize) -> Result<(), Error>,
    ) -> Result<(), Error> {
        for (key, change) in changes {
            let old = self.0.remove(&key);
            let rows = old
                .as_ref()
                .map_or(0, |member| member.rows)
                .checked_add(change.weight)
                .ok_or(Error::Overflow)?;
            if let Some(old) = &old {
                record(-1, member_bytes(&key, &old.content)?)?;
            }
            if rows > 0 {
                let content = change
                    .new
                    .or(old.map(|member| member.content))
                    .ok_or(Error::Underflow)?;
                record(1, member_bytes(&key, &content)?)?;
                self.0.insert(key, Member { content, rows });
            }
        }
        Ok(())
    }

    /// The result of the aggregate over these members.
    pub(super) fn text(&self, kind: ListKind) -> Result<Value, Error> {
        let (open, close) = match kind {
            ListKind::Concat if self.0.is_empty() => return Ok(Value::Null),
            ListKind::Concat => ("", ""),
            ListKind::Array => ("[", "]"),
            ListKind::Object => ("{", "}"),
        };
        let parts = || {
            self.0.values().enumerate().map(|(at, member)| {
                let separator = if at == 0 {
                    ""
                } else {
                    &member.content.separator
                };
                (separator, &member.content.text)
            })
        };
        let length = parts()
            .try_fold(
                open.len().saturating_add(close.len()),
                |length, (separator, text)| {
                    length.checked_add(separator.len())?.checked_add(text.len())
                },
            )
            .ok_or(Error::Overflow)?;
        if length > MAX_TEXT {
            return Err(Error::WorkLimit);
        }
        let mut result = String::with_capacity(length);
        result.push_str(open);
        for (separator, text) in parts() {
            result.push_str(separator);
            result.push_str(text);
        }
        result.push_str(close);
        Ok(Value::Text(result.into()))
    }
}

/// The charge of a result that a group keeps.
pub(super) fn text_bytes(value: &Value) -> usize {
    text_len(value).saturating_add(16)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(kind: ListKind, distinct: bool) -> Spec {
        Listing {
            kind,
            distinct,
            separator: Separator::Value(1),
            order: vec![Sort {
                slot: 2,
                descending: false,
                nulls_first: true,
                computed: false,
            }],
        }
    }

    fn changes(spec: &Spec, rows: &[(&str, &str, i64, i64)]) -> Changes {
        let mut changes = Changes::new();
        for &(text, separator, order, weight) in rows {
            let values = [
                Value::Text(text.into()),
                Value::Text(separator.into()),
                Value::Integer(order),
            ];
            collect(spec, &mut changes, &values[0], &values, weight).unwrap();
        }
        changes
    }

    fn apply(
        members: &mut Members,
        spec: &Spec,
        rows: &[(&str, &str, i64, i64)],
    ) -> (usize, usize) {
        let changes = changes(spec, rows);
        members.after(spec, &changes).unwrap();
        let (mut added, mut removed) = (0, 0);
        members
            .apply(changes, &mut |weight, bytes| {
                let total = if weight > 0 { &mut added } else { &mut removed };
                *total = bytes.saturating_add(*total);
                Ok(())
            })
            .unwrap();
        (added, removed)
    }

    fn text(members: &Members, kind: ListKind) -> Value {
        members.text(kind).unwrap()
    }

    #[test]
    fn members_are_in_order_with_the_separator_before_each_but_the_first() {
        let spec = spec(ListKind::Concat, false);
        let mut members = Members::default();
        assert_eq!(text(&members, ListKind::Concat), Value::Null);
        assert_eq!(text(&members, ListKind::Array), Value::Text("[]".into()));
        assert_eq!(text(&members, ListKind::Object), Value::Text("{}".into()));
        apply(&mut members, &spec, &[("b", "+", 2, 1), ("a", "-", 1, 1)]);
        assert_eq!(text(&members, ListKind::Concat), Value::Text("a+b".into()));
        apply(&mut members, &spec, &[("a", "-", 1, -1), ("a", "-", 3, 1)]);
        assert_eq!(text(&members, ListKind::Concat), Value::Text("b-a".into()));
        assert_eq!(text(&members, ListKind::Array), Value::Text("[b-a]".into()));
        // The same place gets another text.
        apply(&mut members, &spec, &[("b", "+", 2, -1), ("c", "+", 2, 1)]);
        assert_eq!(text(&members, ListKind::Concat), Value::Text("c-a".into()));
        apply(&mut members, &spec, &[("c", "+", 2, -1), ("a", "-", 3, -1)]);
        assert_eq!(text(&members, ListKind::Concat), Value::Null);
    }

    #[test]
    fn inconsistent_rows_are_refused() {
        let plain = spec(ListKind::Concat, false);
        let mut members = Members::default();
        apply(&mut members, &plain, &[("a", ",", 1, 1)]);
        for rows in [
            &[("a", ",", 2, -1)][..],
            &[("a", ",", 1, 1)],
            &[("a", ",", 1, -2)],
            &[("a", ",", 2, 1), ("b", ",", 2, -1)],
        ] {
            let changes = changes(&plain, rows);
            assert_eq!(members.after(&plain, &changes), Err(Error::Underflow));
        }
        let distinct = spec(ListKind::Concat, true);
        let same = changes(&distinct, &[("a", ",", 1, 1)]);
        assert_eq!(members.after(&distinct, &same), Ok(1));
        let other = changes(&distinct, &[("b", ",", 1, 1)]);
        assert_eq!(members.after(&distinct, &other), Err(Error::InvalidValue));
        let mut none = Changes::new();
        let number = Value::Integer(1);
        assert_eq!(
            collect(&plain, &mut none, &number, &[], 1),
            Err(Error::InvalidValue)
        );
    }

    #[test]
    fn a_member_is_charged_with_its_texts_until_it_leaves() {
        let spec = spec(ListKind::Concat, false);
        let mut members = Members::default();
        let long = "x".repeat(1000);
        let (added, _) = apply(&mut members, &spec, &[(&long, "--", 1, 1)]);
        assert!(added > 1000 + 2 + size_of::<Member>(), "{added}");
        let (_, removed) = apply(&mut members, &spec, &[(&long, "--", 1, -1)]);
        assert_eq!((removed, members.len()), (added, 0));
    }

    #[test]
    fn a_result_past_the_length_of_sqlite_is_refused() {
        let spec = spec(ListKind::Array, false);
        let mut members = Members::default();
        let half = "x".repeat(MAX_TEXT / 2);
        apply(
            &mut members,
            &spec,
            &[(&half, ",", 1, 1), (&half, ",", 2, 1)],
        );
        assert_eq!(members.text(ListKind::Array), Err(Error::WorkLimit));
    }
}
