use std::io;
use std::sync::Mutex;

use boring::ssl::SslContextBuilder;
use ko_wire::protocol::FORWARD_CAP;

pub(crate) fn windows(config: &mut quiche::Config, stream: u64) {
    let connection = 2 * (FORWARD_CAP as u64 + 32) * stream;
    config.set_initial_max_data(connection);
    config.set_max_connection_window(connection);
    config.set_initial_max_stream_data_bidi_local(stream);
    config.set_initial_max_stream_data_bidi_remote(stream);
    config.set_initial_max_stream_data_uni(stream);
    config.set_max_stream_window(stream);
}

pub(crate) struct Quic {
    pub(crate) config: Mutex<quiche::Config>,
}

impl std::fmt::Debug for Quic {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.debug_struct("Quic").finish_non_exhaustive()
    }
}

impl Quic {
    pub(crate) fn new(context: SslContextBuilder) -> io::Result<Self> {
        let mut config =
            quiche::Config::with_boring_ssl_ctx_builder(quiche::PROTOCOL_VERSION, context)
                .map_err(io::Error::other)?;
        config
            .set_application_protos(quiche::h3::APPLICATION_PROTOCOL)
            .map_err(io::Error::other)?;
        windows(&mut config, 4 << 20);
        config.set_initial_max_streams_bidi(128);
        config.set_initial_max_streams_uni(16);
        config.set_active_connection_id_limit(4);
        Ok(Self {
            config: Mutex::new(config),
        })
    }
}
