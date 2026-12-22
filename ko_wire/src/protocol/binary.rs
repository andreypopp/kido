#![deny(clippy::indexing_slicing, clippy::arithmetic_side_effects)]

use std::fmt;

use super::{EXEC_CHUNK, webview::FrameKind};

pub const STDIO_HEADER: usize = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Stdin,
    Stdout,
    Stderr,
    Request { req: u64, more: bool },
    Response { req: u64, more: bool },
    Frame { req: u64, kind: FrameKind },
    Inspect { more: bool },
    Picture { more: bool },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    Header,
    TooLarge(Kind),
    Direction,
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Header => "invalid binary message header",
            Self::TooLarge(_) => "binary message payload exceeds 64 KiB",
            Self::Direction => "unexpected binary message kind",
        })
    }
}

impl Kind {
    pub fn encode(self, data: &[u8]) -> Result<Vec<u8>, Error> {
        if data.len() > EXEC_CHUNK {
            return Err(Error::TooLarge(self));
        }
        let (tag, req) = match self {
            Self::Stdin => (1, None),
            Self::Stdout => (2, None),
            Self::Stderr => (3, None),
            Self::Request { req, more } => (if more { 0x84 } else { 4 }, Some(req)),
            Self::Response { req, more } => (if more { 0x85 } else { 5 }, Some(req)),
            Self::Frame {
                req,
                kind: FrameKind::Text,
            } => (6, Some(req)),
            Self::Frame {
                req,
                kind: FrameKind::Binary,
            } => (7, Some(req)),
            Self::Inspect { more } => (if more { 0x88 } else { 8 }, None),
            Self::Picture { more } => (if more { 0x89 } else { 9 }, None),
        };
        let header = STDIO_HEADER.saturating_add(if req.is_some() { size_of::<u64>() } else { 0 });
        let mut bytes = Vec::with_capacity(data.len().saturating_add(header));
        bytes.push(tag);
        if let Some(req) = req {
            bytes.extend_from_slice(&req.to_le_bytes());
        }
        bytes.extend_from_slice(data);
        Ok(bytes)
    }
}

pub fn decode(bytes: &[u8]) -> Result<(Kind, &[u8]), Error> {
    let (&tag, data) = bytes.split_first().ok_or(Error::Header)?;
    let request = || {
        let (req, data) = data.split_first_chunk::<8>().ok_or(Error::Header)?;
        Ok((u64::from_le_bytes(*req), data))
    };
    let (kind, data) = match tag {
        1 => (Kind::Stdin, data),
        2 => (Kind::Stdout, data),
        3 => (Kind::Stderr, data),
        8 | 0x88 => (Kind::Inspect { more: tag == 0x88 }, data),
        9 | 0x89 => (Kind::Picture { more: tag == 0x89 }, data),
        4 | 0x84 => {
            let (req, data) = request()?;
            (
                Kind::Request {
                    req,
                    more: tag == 0x84,
                },
                data,
            )
        }
        5 | 0x85 => {
            let (req, data) = request()?;
            (
                Kind::Response {
                    req,
                    more: tag == 0x85,
                },
                data,
            )
        }
        6 | 7 => {
            let (req, data) = request()?;
            (
                Kind::Frame {
                    req,
                    kind: FrameKind::from(tag == 7),
                },
                data,
            )
        }
        _ => return Err(Error::Header),
    };
    if data.len() > EXEC_CHUNK {
        return Err(Error::TooLarge(kind));
    }
    Ok((kind, data))
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    #[test]
    fn rejects_invalid_headers() {
        for bytes in [
            &[][..],
            &[0],
            &[10],
            &[0x81],
            &[0x86; 9],
            &[0x87; 9],
            &[4; 8],
            &[0x85; 8],
        ] {
            assert_eq!(decode(bytes), Err(Error::Header));
        }
    }

    fn kinds(req: u64, more: bool) -> [Kind; 9] {
        [
            Kind::Stdin,
            Kind::Stdout,
            Kind::Stderr,
            Kind::Request { req, more },
            Kind::Response { req, more },
            Kind::Frame {
                req,
                kind: FrameKind::Text,
            },
            Kind::Frame {
                req,
                kind: FrameKind::Binary,
            },
            Kind::Inspect { more },
            Kind::Picture { more },
        ]
    }

    #[test]
    fn payload_boundaries() {
        let mut data = vec![255; EXEC_CHUNK];
        for kind in kinds(u64::MAX, true) {
            assert_eq!(
                decode(&kind.encode(&[]).unwrap()),
                Ok((kind, [].as_slice()))
            );
            let mut encoded = kind.encode(&data).unwrap();
            assert_eq!(decode(&encoded), Ok((kind, data.as_slice())));
            encoded.push(255);
            data.push(255);
            assert_eq!(decode(&encoded), Err(Error::TooLarge(kind)));
            assert_eq!(kind.encode(&data), Err(Error::TooLarge(kind)));
            data.pop();
        }
    }

    proptest! {
        #[test]
        fn round_trip(req in any::<u64>(), more in any::<bool>(), data in prop::collection::vec(any::<u8>(), 0..2048)) {
            for kind in kinds(req, more) {
                let encoded = kind.encode(&data).unwrap();
                prop_assert_eq!(decode(&encoded), Ok((kind, data.as_slice())));
            }
        }
    }
}
