use std::io::Read;

use super::*;
use crate::ipc::GUARD;

#[test]
fn live_splitter_keeps_the_partial_deadline_and_enforces_the_input_budget() {
    let (writer, stream) = UnixStream::pair().unwrap();
    stream.set_nonblocking(true).unwrap();
    let mut poll = ko_sys::event::Poll::new();
    let token = poll.watch(stream.as_fd(), Interest::Read);
    let mut peer = Peer::new(stream, token);
    let frame = b"{\"type\":\"ready\",\"id\":2}\n";
    let (prefix, rest) = frame.split_at(8);
    (&writer).write_all(prefix).unwrap();
    let mut allowance = IO_BYTES;
    assert_eq!(peer.read_live(frame.len(), &mut allowance).unwrap(), None);
    let partial = peer.partial;
    assert!(partial.is_some());
    assert_eq!(peer.read_live(frame.len(), &mut 0).unwrap(), None);
    assert_eq!(peer.partial, partial);
    (&writer).write_all(rest).unwrap();
    let id = RequestId::try_from(2).unwrap();
    assert_eq!(
        peer.read_live(frame.len(), &mut allowance).unwrap(),
        Some((Request::Ready { id }, frame.len()))
    );
    assert_eq!(peer.partial, None);
    (&writer).write_all(frame).unwrap();
    assert_eq!(
        peer.read_live(frame.len() - 1, &mut allowance)
            .unwrap_err()
            .kind(),
        io::ErrorKind::InvalidData
    );
    assert!(peer.input_bytes() < frame.len());
}

#[test]
fn a_blocked_writer_keeps_one_bounded_reply_and_resumes_at_its_offset() {
    let (writer, mut reader) = UnixStream::pair().unwrap();
    writer.set_nonblocking(true).unwrap();
    reader.set_nonblocking(true).unwrap();
    ko_sys::sock::set_send_buffer(writer.as_fd(), 4096).unwrap();
    let mut poll = ko_sys::event::Poll::new();
    let token = poll.watch(writer.as_fd(), Interest::Read);
    let mut peer = Peer::new(writer, token);
    let input: Vec<_> = (0..=255).cycle().take(IO_BYTES.saturating_mul(2)).collect();
    assert_eq!(
        peer.queue(
            input.clone(),
            input.len().saturating_sub(1),
            OutputKind::Ordinary
        )
        .unwrap_err()
        .kind(),
        io::ErrorKind::WouldBlock
    );
    peer.queue(input.clone(), input.len(), OutputKind::Ordinary)
        .unwrap();
    peer.write().unwrap();
    let written = peer.output.front().unwrap().written;
    assert!((1..input.len()).contains(&written));
    let stalled = peer.output.front().unwrap().deadline;
    let incoming = Request::Cancel {
        id: RequestId::try_from(3).unwrap(),
        target: RequestId::try_from(2).unwrap(),
    };
    reader
        .write_all(&incoming.encode(FrameLimit::Established).unwrap())
        .unwrap();
    let mut allowance = IO_BYTES;
    assert_eq!(
        peer.read_live(FRAME_BYTES, &mut allowance).unwrap(),
        Some((
            incoming.clone(),
            incoming.encode(FrameLimit::Established).unwrap().len()
        ))
    );
    let Request::Cancel { id, target } = incoming else {
        panic!("expected cancel")
    };
    let ack = Reply::CancelAck { id: id.clone() }
        .encode(FrameLimit::Established)
        .unwrap();
    peer.cancel(id, target).unwrap();
    assert_eq!(peer.output.front().unwrap().deadline, stalled);
    let ack_deadline = peer.output.back().unwrap().deadline;
    peer.write().unwrap();
    assert_eq!(peer.output.front().unwrap().written, written);
    peer.deadline = None;
    assert_eq!(peer.next_deadline(), stalled);

    let mut received = Vec::new();
    let deadline = Instant::now().checked_add(GUARD).unwrap();
    while received.len() < input.len() + ack.len() {
        assert!(Instant::now() < deadline);
        let error = reader.read_to_end(&mut received).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::WouldBlock);
        if peer.output.len() == 1 {
            assert_eq!(peer.next_deadline(), ack_deadline);
        }
        peer.write().unwrap();
    }
    assert_eq!(received, [input.as_slice(), ack.as_slice()].concat());
    assert_eq!(peer.output_charge(), CONTROL_BYTES);
}
