use std::io;
use std::time::{Duration, Instant};

use ko_sys::fd::Queue;
use ko_wire::protocol;
use serde::Serialize;

pub(crate) const RECORD_LIMIT: usize = 65536;

#[cfg(test)]
pub(crate) const GUARD: Duration = Duration::from_secs(30);

pub(crate) fn until(timeout: Duration) -> io::Result<Instant> {
    Instant::now()
        .checked_add(timeout)
        .ok_or(io::ErrorKind::InvalidInput.into())
}

pub(crate) fn record(value: &impl Serialize) -> io::Result<Queue> {
    limited_record(value, RECORD_LIMIT)?.ok_or_else(|| io::ErrorKind::InvalidData.into())
}

pub(crate) fn limited_record(value: &impl Serialize, limit: usize) -> io::Result<Option<Queue>> {
    let mut bytes = protocol::json(value).into_bytes();
    if bytes.is_empty() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    if bytes.len() >= limit {
        return Ok(None);
    }
    bytes.push(b'\n');
    Ok(Some(Queue::new(bytes)))
}

pub(crate) fn append_record<'a>(
    bytes: &'a mut Vec<u8>,
    chunk: &[u8],
) -> io::Result<Option<&'a [u8]>> {
    let last = chunk.strip_suffix(b"\n");
    let invalid = io::ErrorKind::InvalidData;
    if bytes.len().saturating_add(chunk.len()) > RECORD_LIMIT
        || last.unwrap_or(chunk).contains(&b'\n')
    {
        return Err(invalid.into());
    }
    bytes.extend_from_slice(chunk);
    if let Some(line) = bytes.strip_suffix(b"\n") {
        return Ok(Some(line));
    }
    if bytes.len() == RECORD_LIMIT {
        return Err(invalid.into());
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_split_record_counts_the_line_feed_in_its_bound() {
        let prefix = vec![b'x'; RECORD_LIMIT.saturating_sub(1)];
        let mut bytes = Vec::new();
        assert_eq!(append_record(&mut bytes, &prefix).unwrap(), None);
        assert_eq!(
            append_record(&mut bytes, b"\n").unwrap(),
            Some(prefix.as_slice())
        );
        bytes.clear();
        assert_eq!(append_record(&mut bytes, &prefix).unwrap(), None);
        assert_eq!(
            append_record(&mut bytes, b"x\n").unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
        bytes.clear();
        assert_eq!(
            append_record(&mut bytes, b"a\nb\n").unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
    }
}
