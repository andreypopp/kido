use std::io::Read;

use super::*;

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
        peer.queue(input.clone(), input.len().saturating_sub(1))
            .unwrap_err()
            .kind(),
        io::ErrorKind::WouldBlock
    );
    peer.queue(input.clone(), input.len()).unwrap();
    peer.write().unwrap();
    let written = peer.output.as_ref().unwrap().written;
    assert!((1..input.len()).contains(&written));
    peer.write().unwrap();
    assert_eq!(peer.output.as_ref().unwrap().written, written);

    let mut received = Vec::new();
    let deadline = Instant::now().checked_add(Duration::from_secs(2)).unwrap();
    while received.len() < input.len() {
        assert!(Instant::now() < deadline);
        let error = reader.read_to_end(&mut received).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::WouldBlock);
        peer.write().unwrap();
    }
    assert_eq!(received, input);
    assert_eq!(peer.output_bytes(), 0);
}
