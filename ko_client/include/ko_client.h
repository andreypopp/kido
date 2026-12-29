#ifndef KO_CLIENT_H
#define KO_CLIENT_H

#include <TargetConditionals.h>
#include <dispatch/dispatch.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/*
 * The C ABI of ko_client, the client core of Kido.app. It is hand-written
 * beside ko_client/src/ffi.rs; the two change together.
 *
 * Handles. ko_client_connect returns a client handle. ko_view_open returns a
 * view handle. The caller owns each until it passes it to the matching close
 * call, once. Every call on a handle may run on any thread, but no call on a
 * handle may start while, or after, its close call runs. Close the views of
 * a client before the client; a client close also ends every view that is
 * still open, and the view handle then only needs ko_view_close. To close with
 * calls admitted on another thread, first refuse new calls and call
 * ko_client_cancel. Cancel may run on any thread while calls run or while the
 * caller waits for them, but not during ko_client_close. Let admitted calls
 * return before ko_client_close. Cancel
 * does not release the handle; close it once. Cancellation is sticky: blocked
 * calls return KO_ERR_CLOSED, and later client calls except close return
 * KO_ERR_CLOSED without I/O.
 *
 * Caller memory. The core copies every argument that it keeps, before the
 * call returns. It never reads a caller buffer afterwards. `user` pointers
 * are the one thing that the core keeps. They are opaque to the core and
 * are passed back unchanged; the caller keeps what they name alive until the
 * last callback returned or the matching close call returned, whichever is
 * later.
 *
 * Core memory. A pointer in an event or in a ko_snapshot is valid only for
 * the duration of the callback and is never freed by the caller. To keep a
 * value, the callback copies it. Data that the caller must keep crosses as a
 * ko_buffer: the call fills it, the caller owns it, and ko_buffer_free
 * frees it, once. Never free it with free(). ko_buffer_free zeroes the
 * struct, so a second call on the same struct frees nothing.
 *
 * Threads. The core does its I/O on its own thread and never calls a
 * callback on it. Every ko_callback runs on the dispatch queue that the
 * caller passed to ko_client_connect (pass dispatch_get_main_queue() for
 * the main queue). Events of one client arrive in order. The queue must be
 * serial. If more than 1024 callbacks or 128 MiB of callback data wait,
 * the core stops and sends one final KO_EVENT_FAILED with KO_ERR_REFUSED.
 * A ko_sign_fn runs on the I/O thread or on the thread of a blocking call,
 * also on two threads at once. A ko_restore_fn and a
 * ko_feed_fn run on the decoder thread of their view: one thread for each
 * view, which is neither the queue nor the core's I/O thread. The thread
 * runs one of them at a time, in the order of the server's stream, so a
 * restore and the bytes after it never overlap and the bytes of an older
 * snapshot never follow a newer restore. The surface may be fed from that
 * thread only; the caller's queue plays no part in it. The calls that
 * return a ko_buffer (ko_client_put_layout, ko_client_prompt,
 * ko_client_close_record,
 * ko_client_prompt_resolve, ko_client_delete, ko_client_runtime_up,
 * ko_client_runtime_down, ko_client_edit, ko_client_image, ko_client_upload),
 * ko_client_launch, ko_client_stop_server and ko_client_probe block until
 * the server answered: call them off the main queue.
 *
 * Close. After ko_client_close or ko_view_close returns, no callback of that
 * handle starts, and a callback on another thread has ended. Events that were
 * queued on the dispatch queue before the call are dropped without a call.
 * ko_view_close also waits for the restore or the feed of its view that is
 * running, after it made that restore's blocked reads fail. ko_client_close
 * does the same for every view that was not closed yet, also one that the
 * server ended, and cancels a blocked call on another thread, also one that
 * is writing a request, which then returns KO_ERR_CLOSED. Either may be called from
 * inside an event callback of the same client. Neither may be called from
 * inside a ko_restore_fn or a ko_feed_fn.
 *
 * Reconnect. The core connects again by itself after the connection ended,
 * with a delay that grows to two seconds, except after KO_EVENT_MISMATCH or
 * a KO_EVENT_FAILED with KO_ERR_REFUSED, KO_ERR_TLS or KO_ERR_IDENTITY. A
 * refusal before Welcome carries the server's text and stops reconnect
 * attempts. KO_EVENT_FAILED reports the first failure of an outage, and
 * reports once more if a later attempt first finds no server
 * (KO_ERR_NO_SERVER): no socket, nothing listens, or the peer closes before
 * it answers the upgrade, as a forward with no server behind it does. A new
 * KO_EVENT_WELCOME ends the outage. Its `fresh` is true when the server is
 * another process than the one before (another `instance`): every view is
 * then closed with KO_EVENT_VIEW_CLOSED, and the caller reads the model and
 * opens the views again. Otherwise the views open again by themselves at
 * the offset of the last bytes that were delivered, and the caller's
 * surfaces stay valid. The hello of a reconnect names the selection that
 * the model had, and the server answers each hello with its `selected`, so
 * a reconnect does not move the selection.
 *
 * Navigation. Select and switch require a writable request pointer. The core
 * writes a nonzero request id before it queues the request, so the id is
 * available before its answer. Ids never repeat in one client, including
 * across reconnects. Match an answer by its id, not by event order or target.
 * A selected event for hello or an unsolicited repair has request 0.
 * A null request pointer returns KO_ERR_ARGUMENT and sends nothing. Select
 * and switch return KO_ERR_INVALID when the request ids are exhausted.
 *
 * A view ends (KO_EVENT_VIEW_CLOSED) when its pane is gone or its pane process
 * ended (a `gone` close, an upgrade answered 404 or 410), when the server
 * restarted, when the client stops (a refusal, a mismatch), when a view is
 * opened on a stopped client, and when the server refuses the view's upgrade
 * a second time before it opened again. Any other end of the link (a close
 * frame other than `gone`, an I/O error, or 60 s with no byte while the view
 * reads) is an outage of that link: KO_EVENT_VIEW_LINK reports it with its
 * code and message, and the core opens the link again with the current
 * client, at the offset of the last bytes that were delivered. The first
 * reopen is immediate; a later one with no message from the view since the
 * previous reopen waits for the view's backoff (100 ms to 2 s). A resync that
 * the core takes while the link is down is sent when the link opens. A view's
 * upgrade runs in the I/O thread's loop, so the `/client` link and the other
 * views keep their pongs while it waits. Another refusal or failure of an
 * upgrade (a proxy's 502 included, which never ends the view) is a loss of the `/client` connection: the core connects again and
 * then opens every view whose pane is in the new layout. KO_EVENT_VIEW_LINK with KO_OK reports
 * each link that is up. While a view's link is not up, ko_view_input returns
 * KO_ERR_CLOSED and sends nothing.
 *
 * Errors. A function returns a ko_code: KO_OK, or the reason that it did
 * nothing. A call that returns a ko_buffer and fails fills the buffer with
 * the UTF-8 text of the error when there is one. ko_code_message gives a
 * static description of a code.
 */

typedef struct ko_client ko_client;
typedef struct ko_seen ko_seen;
typedef struct ko_view ko_view;

typedef enum ko_code {
    KO_OK = 0,
    KO_ERR_ARGUMENT = 1,
    KO_ERR_NO_SERVER = 2,
    KO_ERR_IO = 3,
    KO_ERR_PROTOCOL = 4,
    KO_ERR_CLOSED = 5,
    KO_ERR_CONFLICT = 6,
    KO_ERR_NOT_FOUND = 7,
    KO_ERR_INVALID = 8,
    KO_ERR_REFUSED = 9, /* ko_client_upload uses this for every server error answer. */
    KO_ERR_GONE = 10,
    KO_ERR_UNKNOWN = 11, /* the outcome is not known: an error that the core does not know, or a
                          * ko_client_prompt that may have reached its agent */
    KO_ERR_PROTOCOL_MISMATCH = 12,
    KO_ERR_VT_MISMATCH = 13,
    /* The TLS connection failed: the server's certificate is not valid,
     * or the handshake failed. */
    KO_ERR_TLS = 14,
    /* The client's identity failed: the server refused its certificate,
     * or the sign function failed. */
    KO_ERR_IDENTITY = 15,
    KO_ERR_SILENT = 16, /* The link sent nothing within its deadline. */
} ko_code;

enum { KO_ENDPOINT_UNIX = 1, KO_ENDPOINT_TLS = 2 };

/* Signs `message` with the P-256 key of the certificate: ECDSA over
 * SHA-256(message), as an ASN.1 DER signature of at most 72 bytes into
 * `signature`. Returns its length, or 0 on a failure. A return of 0 fails the
 * connection with KO_ERR_IDENTITY. The core calls it on its I/O thread and on
 * the thread of a blocking call, also on two threads at once. It must not call
 * ko_client and must not block on the main queue. */
typedef size_t (*ko_sign_fn)(void *user, const uint8_t *message,
                             size_t message_len, uint8_t *signature,
                             size_t capacity);

typedef struct ko_identity {
    const uint8_t *certificate;   /* DER; copied before the call returns */
    size_t certificate_len;
    ko_sign_fn sign;
    void *user;                   /* kept: valid until ko_client_close returns,
                                     or until ko_client_probe returns */
} ko_identity;

typedef struct ko_endpoint {
    int kind;                     /* KO_ENDPOINT_UNIX, KO_ENDPOINT_TLS */
    const char *socket;           /* unix */
    const char *host;             /* tls */
    uint16_t port;
    const ko_identity *identity;  /* tls */
} ko_endpoint;

/*
 * The endpoint and its active fields must be readable until the call returns.
 * A unix endpoint needs a nonempty NUL-terminated socket path. A TLS endpoint
 * needs a NUL-terminated DNS host name without a port or path, a nonzero port,
 * and an identity with a certificate and a sign function. The fields of the
 * other kind are ignored. A field that is not valid gives KO_ERR_ARGUMENT. The
 * sign function writes at most `capacity` bytes and keeps neither buffer. If
 * ko_client_connect fails, the core keeps no identity pointer after it returns.
 * The core does not parse the certificate: a server refuses a malformed one,
 * which gives KO_ERR_IDENTITY.
 */

/* The result of a restore. */
typedef enum __attribute__((enum_extensibility(closed))) ko_restore_result {
    KO_RESTORE_OK = 0,
    KO_RESTORE_REJECTED = 1,
    KO_RESTORE_HISTORY_INCOMPLETE = 2,
} ko_restore_result;

enum {
    KO_EVENT_WELCOME = 1,
    KO_EVENT_LAYOUT = 2,
    KO_EVENT_FAILED = 3,
    KO_EVENT_MODEL = 4,
    KO_EVENT_SELECTED = 5,
    KO_EVENT_ALERT = 6,
    KO_EVENT_VIEW_RESTORED = 7,
    KO_EVENT_VIEW_CLOSED = 8,
    KO_EVENT_MISMATCH = 9,
    KO_EVENT_CLIPBOARD_WRITE = 10,
    KO_EVENT_CLIPBOARD_READ = 11,
    /* Uses view_closed: KO_OK means up; another code means lost, with an automatic reopen. */
    KO_EVENT_VIEW_LINK = 12,
    KO_EVENT_PAGE_ASK = 13,
};

typedef struct ko_welcome {
    const char *client;
    const char *instance;
    bool fresh;
} ko_welcome;

/* The layout document changed. Read the model for its content. */
typedef struct ko_layout {
    uint64_t revision;
    uint32_t sessions;
    uint32_t windows;
    uint32_t panes;
} ko_layout;

typedef struct ko_failure {
    ko_code code;
    const char *message;
} ko_failure;

/* This client's selection moved. A selection member is NULL when the selection lacks it.
 * error is NULL except when starting a stopped session fails; it holds the server's JSON
 * error body. A hello failure follows welcome, with request 0. */
typedef struct ko_selected {
    uint64_t request;
    const char *session;
    const char *window;
    const char *pane;
    const char *error;
} ko_selected;

enum {
    KO_ALERT_BELL = 1,
    KO_ALERT_NOTIFY = 2,
    KO_ALERT_PROGRAM_FAILED = 3,
};

/*
 * KO_ALERT_PROGRAM_FAILED carries a ProgramFailure JSON record from the client-model schema in
 * body, with title NULL. The client captures its title, command and location before pane removal.
 * It is sent once per failure to each connected client, and is not retained for a later connection.
 */
typedef struct ko_alert {
    int kind;
    const char *pane;
    const char *title; /* NULL when absent */
    const char *body;  /* NULL for a bell */
} ko_alert;

enum {
    KO_CLIPBOARD_STANDARD = 1,
    KO_CLIPBOARD_SELECTION = 2,
    KO_CLIPBOARD_PRIMARY = 3,
};

/* One representation of a clipboard: its MIME type and its bytes. */
typedef struct ko_clipboard_content {
    const char *mime;
    const uint8_t *data;
    size_t len;
} ko_clipboard_content;

/*
 * A program wrote the clipboard `location` of `pane`. Every client that shows the pane (its window,
 * or for a float its session) gets the event, and applies its own consent. `contents` is valid during
 * the callback.
 */
typedef struct ko_clipboard_write {
    const char *pane;
    int location;
    const ko_clipboard_content *contents;
    size_t count;
} ko_clipboard_write;

/*
 * A program of `pane` asks to read the clipboard `location`, as the MIME types `mimes` (`list` asks
 * which types the clipboard holds: answer with `available`). The server picked this client to
 * answer: it must call ko_client_clipboard_answer with `id`, within 8 seconds, or the read is
 * refused. An answer that lands later is ignored.
 */
typedef struct ko_clipboard_read {
    const char *pane;
    uint64_t id;
    int location;
    const char *const *mimes;
    size_t count;
    bool list;
} ko_clipboard_read;

/* The protocol version, the terminal revision and the build of a ko binary. */
typedef struct ko_version {
    const char *protocol;
    const char *vt;
    const char *build;
} ko_version;

/*
 * The server answers with another protocol major (`code` is
 * KO_ERR_PROTOCOL_MISMATCH) or another terminal revision (KO_ERR_VT_MISMATCH).
 * The core stops: it does not connect again, and no KO_EVENT_FAILED follows.
 * Close the client and start a matching server.
 */
typedef struct ko_mismatch {
    ko_code code;
    ko_version server;
    ko_version own;
} ko_mismatch;

/*
 * The members below carry the `user` pointer that the caller gave to
 * ko_view_open in `view`.
 */
typedef struct ko_view_restored {
    void *view;
    uint64_t generation;
    ko_restore_result result;
} ko_view_restored;

enum { KO_PAGE_ASK_PICTURE = 1, KO_PAGE_ASK_LOOK = 2, KO_PAGE_ASK_DEBUG = 3 };

/*
 * A caller asks for this client's view of `pane`. Answer with ko_client_page_answer_open and `ask`
 * within 8 seconds; the server refuses a later answer. `caller` is the pane that asks, or NULL for a
 * caller outside a pane. The strings are valid during the callback. Only a client with
 * KO_WEBVIEW_INSPECT gets the event.
 */
typedef struct ko_page_ask {
    const char *pane;
    uint64_t ask;
    int kind;
    const char *caller;
} ko_page_ask;

/* The view is over, in one of the cases of the view rules at the top. */
typedef struct ko_view_closed {
    void *view;
    ko_code code;
    const char *message;
} ko_view_closed;

/*
 * `kind` says which member of the union is set. KO_EVENT_MODEL, which says that
 * a pane's state or title changed, has none: read the model. The core
 * posts it again only after the caller's queue took the last one.
 */
typedef struct ko_event {
    int kind;
    union {
        ko_welcome welcome;
        ko_layout layout;
        ko_failure failure;
        ko_selected selected;
        ko_alert alert;
        ko_view_restored view_restored;
        ko_view_closed view_closed;
        ko_mismatch mismatch;
        ko_clipboard_write clipboard_write;
        ko_clipboard_read clipboard_read;
        ko_page_ask page_ask;
    };
} ko_event;

typedef void (*ko_callback)(void *user, const ko_event *event);

typedef struct ko_buffer {
    uint8_t *data;
    size_t len;
    size_t cap;
} ko_buffer;

/*
 * Frees the data of a buffer that a call filled, and zeroes the struct.
 * A zeroed struct, or NULL, frees nothing.
 */
void ko_buffer_free(ko_buffer *buffer);

/*
 * Fills up to capacity bytes and sets *count. A count of 0 is the end;
 * false cancels the read. buffer and count are writable for this call only.
 */
typedef bool (*ko_read_fn)(void *reader, uint8_t *buffer, size_t capacity, size_t *count);

/*
 * The snapshot's read blocks until bytes arrive. It returns false when a newer
 * snapshot begins, the view or client closes, or the connection ends; the restore
 * then stops with KO_RESTORE_REJECTED. The core stops reading the connection while
 * a few MiB are unread, so a slow restore slows the server's writes.
 *
 * One snapshot to restore, valid until the restore returns. `history` says
 * whether the stream runs to its end (a full snapshot) or ends after the
 * screen. `continuation_max_bytes` is the server's limit for a sequence that
 * the snapshot cut open (from its Welcome); pass it on unchanged.
 * `generation` counts the snapshots of the view from 1. `offset` is the pty
 * offset that the snapshot stands at: the bytes that follow it start there.
 */
typedef struct ko_snapshot {
    ko_read_fn read;
    void *reader;
    bool history;
    size_t continuation_max_bytes;
    uint64_t generation;
    uint64_t offset;
} ko_snapshot;

/*
 * Decodes the snapshot into the view's surface and returns a ko_restore_result.
 * It runs on the decoder thread, never concurrently with itself for one view,
 * and never after ko_view_close returned. The server's size is authoritative:
 * the surface takes the snapshot's size, and the KO_FEED_RESIZE items that
 * follow bring it forward; the caller never sizes the surface from the model.
 * KO_RESTORE_HISTORY_INCOMPLETE makes the core ask
 * the server for a new full snapshot by itself. The core drops the result of a
 * restore whose snapshot a newer one replaced.
 */
typedef int (*ko_restore_fn)(void *user, const ko_snapshot *snapshot);

/*
 * What the client tells the server in its hello. `sizes_windows` says that its
 * window takes part in sizing. The core sends the latest viewport and focus in
 * each later hello, with no window claims. Report displayed windows after Welcome.
 * This flag stays fixed. `remote` says that the client reaches the server over a network, also when
 * the endpoint is the local end of an SSH forward. `program` names the app. `webview` says whether
 * the client shows page views, and whether it also answers KO_EVENT_PAGE_ASK. `device` is the name
 * of the machine for a person, NUL-terminated; NULL means the host name. `selection` remembers a session in its id space;
 * NULL means no selection. A closed session named here opens only when its
 * id space matches the server's. Later hellos use the model's scoped selection.
 * The record and its strings stay readable for this call.
 */
typedef struct ko_kept_session {
    const char *id_space;
    const char *session;
} ko_kept_session;

enum { KO_PROGRAM_KIDO = 1, KO_PROGRAM_IOS = 2 };
enum { KO_WEBVIEW_NONE = 0, KO_WEBVIEW_SHOW = 1, KO_WEBVIEW_INSPECT = 2 };

typedef struct ko_hello {
    uint16_t cols;
    uint16_t rows;
    bool focused;
    bool sizes_windows;
    bool remote;
    int program;
    int webview;
    const char *device;
    const ko_kept_session *selection;
    const ko_seen *seen; /* optional; valid through ko_client_connect */
} ko_hello;

/*
 * One step of the stream after a snapshot, valid until the feed returns. For
 * KO_FEED_BYTES the pty output at `offset`; for KO_FEED_RESIZE the new size of
 * the terminal, which the surface takes at once; KO_FEED_DEAD says that the
 * pane's program ended. The core drops what follows a restore that did not
 * return KO_RESTORE_OK, and what a newer snapshot made stale, and reads the
 * connection no further while a few MiB wait for the surface.
 */
enum {
    KO_FEED_BYTES = 1,
    KO_FEED_RESIZE = 2,
    KO_FEED_DEAD = 3,
};

typedef struct ko_feed {
    int kind;
    uint64_t offset;
    const uint8_t *data;
    size_t len;
    uint16_t cols;
    uint16_t rows;
} ko_feed;

typedef void (*ko_feed_fn)(void *user, const ko_feed *feed);

/*
 * Starts a connection to the ko server at `endpoint` and returns at once.
 * The core joins as an app client and delivers KO_EVENT_WELCOME,
 * KO_EVENT_LAYOUT, and then one event for every change of the model. A
 * layout event also reports a change of a window's focus: the revision is
 * then the same as before. It does not start a server. `hello` may be NULL:
 * 80 by 24, no focus, no part in sizing. On a code other than KO_OK, `*out`
 * is NULL and nothing runs.
 */
ko_code ko_client_connect(const ko_endpoint *endpoint,
                          dispatch_queue_t queue,
                          ko_callback callback,
                          void *user,
                          const ko_hello *hello,
                          ko_client **out);

/* Signals sticky cancellation without waiting or releasing the handle. May run
 * on any thread at any time before ko_client_close, including while calls run
 * or while the caller waits for them. Stop admitting calls and wait for admitted
 * calls to return before close. No callback barrier is complete until close returns. */
ko_code ko_client_cancel(const ko_client *client);

/*
 * Reports a change of the network path. It returns at once and never waits
 * for network I/O. An established QUIC connection migrates to a new socket,
 * with no new upgrade and no gap in a view. A TCP connection reconnects at
 * once when the route to the server now uses another local address. A QUIC
 * connection that is still in its handshake or already closing, and a client
 * that waits to retry, reconnect at once, without the retry delay. TCP stays
 * TCP. A failed migration or path validation is a lost link and takes the
 * normal reconnect. An established unix link (an SSH forward included), or
 * a TCP link whose route did not move, sends a Ping on the client link and
 * every open view link whose reads are not paused. Paused views keep their
 * links; a loss of the client link resumes them with the other views. Any
 * received bytes end that link's probe. No bytes
 * within 3 seconds loses that link with KO_ERR_SILENT, as does the normal
 * idle watchdog. A hint during a probe does not extend its deadline. A
 * client that stopped its reconnect attempts (see Reconnect above: a
 * mismatch, a refused certificate) stays stopped. Reports that are queued and not yet handled count as one. It may
 * run on any thread, under the handle and close rules above. KO_OK: the core
 * accepted the report, which does not mean that a migration succeeded.
 * KO_ERR_ARGUMENT: `client` is not a live handle. KO_ERR_CLOSED: the client
 * was cancelled.
 */
ko_code ko_client_path_changed(const ko_client *client);

ko_code ko_client_close(ko_client *client);

#if !TARGET_OS_IPHONE
/*
 * Writes to `out` the absolute path of the server directory that ko uses without
 * --server. The caller frees `out`. KO_ERR_IO: the path cannot be made absolute or
 * is not UTF-8; `out` holds the error text. KO_ERR_ARGUMENT: `out` is NULL.
 * It does not block.
 */
ko_code ko_client_default_dir(ko_buffer *out);

/*
 * Starts the ko server of the state directory `dir` with the executable `executable`
 * (`ko server --server dir`), unless one runs there, and returns the path of its unix
 * socket in `socket`. It waits up to five seconds. On a code other than KO_OK `socket`
 * holds the text of the error. It blocks: call it off the main queue. ko_client_connect
 * never starts a server. A non-NULL UTF-8 `path` overrides only the new server's PATH;
 * NULL inherits the process environment. A non-NULL UTF-8 `cwd` sets the new server's
 * working directory; NULL inherits the process working directory. An existing server is not changed.
 */
ko_code ko_client_launch(const char *dir, const char *executable, const char *path, const char *cwd, ko_buffer *socket);

/*
 * Stops the server of the state directory `dir` and waits until it has ended. On a
 * code other than KO_OK `error` (which may be NULL) holds the text of the error. It
 * blocks: call it off the main queue.
 */
ko_code ko_client_stop_server(const char *dir, ko_buffer *error);
#endif

/* The protocol, terminal revision and build of this core; the strings are static. */
ko_code ko_client_version(ko_version *out);

/*
 * Asks the server at `endpoint` for its version (GET /version).
 * Name resolution and each read are limited by `within_ms` milliseconds.
 * `out` holds the server's version as JSON ({"protocol", "vt", "build"}) on
 * KO_OK, KO_ERR_PROTOCOL_MISMATCH and KO_ERR_VT_MISMATCH, and the text of the
 * error on any other code: KO_ERR_NO_SERVER (no socket, or nothing listens),
 * KO_ERR_CLOSED (the connection ended before the answer: a forward whose
 * remote socket does not exist), KO_ERR_IO, KO_ERR_PROTOCOL (an answer that
 * is not a version). It never connects as a client and starts nothing. It
 * blocks: call it off the main queue.
 * KO_ERR_TLS: the TLS connection failed: the server's certificate is not
 * valid, or the handshake failed.
 * KO_ERR_IDENTITY: the client's identity failed: the server refused its
 * certificate, or the sign function failed.
 */
ko_code ko_client_probe(const ko_endpoint *endpoint, uint32_t within_ms,
                        ko_buffer *out);

/*
 * What a finished ssh command printed and how it ended: `status` is the exit status, or the
 * signal number when `signaled`. The buffers are not NUL-terminated and may be NULL when empty.
 */
typedef struct ko_ssh_run {
    int status;
    bool signaled;
    const uint8_t *stdout_data;
    size_t stdout_len;
    const uint8_t *stderr_data;
    size_t stderr_len;
} ko_ssh_run;

/*
 * Classifies `ssh HOST ko server --print-socket`. KO_OK: `out` is the remote socket path.
 * Otherwise `out` is the text to show: KO_ERR_NOT_FOUND (no ko on the PATH of ssh commands),
 * KO_ERR_IO (ssh itself failed), KO_ERR_INVALID (a path that is not one, or another failure
 * of the command). Pure: it starts nothing.
 */
ko_code ko_remote_socket(const char *host, const ko_ssh_run *run, ko_buffer *out);

/*
 * The text for a forward that leads nowhere. `remote_answers` is whether `ko api /version` ran on
 * the host: true means the host refuses unix-socket forwarding (KO_ERR_REFUSED), false that no
 * server runs there (KO_ERR_NO_SERVER). `out` holds the text. Pure.
 */
ko_code ko_remote_unreachable(const char *host, bool remote_answers, ko_buffer *out);

/*
 * Returns the default configuration and its path. Reads HOME and XDG_CONFIG_HOME, but no file.
 * The caller frees `out`. KO_OK: {"path": "<default config path>", "config": Config}, with the
 * same Config shape as ko_config_load. KO_ERR_IO: the path is not UTF-8; an error message as in
 * ko_config_load. KO_ERR_ARGUMENT: `out` is NULL. Pure.
 */
ko_code ko_config_defaults(ko_buffer *out);

/*
 * Reads and decodes the configuration file `path` (config.yaml, docs/design-ko.md "The
 * configuration file"). A file that does not exist is the default configuration. It reads one
 * file and blocks briefly; it starts nothing. `out` is filled in every case and the caller frees it:
 *   KO_OK: {"config": {"app": App}}, the app settings with every default filled in, as
 *     share/ko/config-schema.json describes them. The server and runtimes sections are ignored.
 *   KO_ERR_INVALID: {"error": {"line": N, "column": N, "message": "..."}}: the file does not decode.
 *     `line` and `column` count from 1. `message` names the key path and the fault, without the file
 *     and without the position.
 *   KO_ERR_IO: {"error": {"message": "..."}}: the file cannot be read (no line or column).
 *   KO_ERR_ARGUMENT: `path` is NULL or not UTF-8, or `out` is NULL; `out` is left empty.
 */
ko_code ko_config_load(const char *path, ko_buffer *out);

/*
 * Sets app.theme of the configuration file `path` to the pair `light` and `dark`, by editing the
 * file's lines: every other byte stays, comments and line endings included. A symbolic link is
 * followed, a missing file or directory is created (0600, 0700), and the target keeps its mode. The
 * app section is decoded before it is written; a file with an invalid app section stays unchanged. `out` is
 * filled in every case and the caller frees it:
 *   KO_OK: {"written": true} or {"written": false} when the file already has this pair.
 *   KO_ERR_INVALID: {"error": {"line": N, "column": N, "message": "..."}} as for ko_config_load;
 *     the file, or the file with the edit, does not decode.
 *   KO_ERR_IO: {"error": {"message": "..."}}: the file or its directory cannot be read or written.
 *   KO_ERR_CONFLICT: {"error": {"message": "..."}}: the file changed between the read and the
 *     replacement; nothing was written. Call again.
 *   KO_ERR_ARGUMENT: a NULL or non-UTF-8 argument (`out` is left empty), or a `light` or `dark` that
 *     is not a theme name (`out` is {"error": {"message": "..."}}).
 */
ko_code ko_config_set_theme(const char *path, const char *light, const char *dark, ko_buffer *out);

/*
 * The model as one JSON document in a buffer: the client and instance ids, the
 * selection, the layout document and its revision (GET /layout without its panes), every pane with
 * its label (the title to show), its seen mark ("none", "running", "waiting", "done" or "failed"),
 * its row (status, variables of the server and progress) and its variables, and the
 * outline (sessions and panes in layout order). It is a
 * snapshot: a later change needs a later call.
 * share/ko/client-model.json is the schema of the document (ModelJson); its
 * references name the components of share/ko/openapi.json.
 */
ko_code ko_client_model(const ko_client *client, ko_buffer *out);

/*
 * Takes an immutable snapshot of seen marks, or returns NULL if none is
 * available. The caller owns it and may pass it in ko_hello, even after the
 * client closes. A greeting restores it only on the same instance and ID space.
 */
ko_seen *ko_client_keep_seen(const ko_client *client);
void ko_seen_close(ko_seen *seen);

enum {
    KO_SELECT_SESSION = 1,
    KO_SELECT_WINDOW = 2,
    KO_SELECT_PANE = 3,
};

/*
 * Moves this client to the session, window or pane named by `id`, such as "pane_3". The server
 * answers each select with KO_EVENT_SELECTED and the returned request id. Selecting a closed
 * session returns KO_OK and asks the server to open it. Its selected answer names that session
 * on success; a different session or no session means that opening failed. KO_ERR_NOT_FOUND
 * means that the model's layout does not have the requested id.
 */
ko_code ko_client_select(const ko_client *client, int kind, const char *id, uint64_t *request);

enum {
    KO_OVER_SESSION = 1,
    KO_OVER_WINDOW = 2,
    KO_DIRECTION_NEXT = 1,
    KO_DIRECTION_PREVIOUS = 2,
};

ko_code ko_client_switch(const ko_client *client, int over, int direction, uint64_t *request);

typedef struct {
    uint16_t cols;
    uint16_t rows;
    uint16_t cell_width;
    uint16_t cell_height;
} ko_size;

typedef struct {
    const char *window;
    ko_size size;
} ko_window_size;

/*
 * Replace all window size claims. viewport supplies the initial size of new windows.
 * Cell pixel dimensions are both zero when unknown. The client must have sizes_windows.
 * windows points to count entries valid for this call, and is NULL only when count is zero.
 * Each window is a NUL-terminated UTF-8 ID. The call copies and validates all data before
 * it changes state. It keeps no pointers after return. Invalid data returns KO_ERR_ARGUMENT.
 * After each Welcome, report the displayed windows again; reports are not replayed on reconnect.
 */
ko_code ko_client_size(const ko_client *client, ko_size viewport, const ko_window_size *windows, size_t count);

ko_code ko_client_focus(const ko_client *client, bool focused);

/* Report the main-frame location of a page pane. pane and path are readable
   NUL-terminated UTF-8 strings. path includes the query, not the fragment.
   Invalid ids or paths, including a fragment, return KO_ERR_ARGUMENT.
   KO_OK means queued; the server can refuse the report. */
ko_code ko_client_page(const ko_client *client, const char *pane, const char *path);

/*
 * Reports this client's web view of `pane`. `view` is PageView of share/ko/openapi.json as
 * JSON, at most 64 KiB, or NULL when the client no longer has the view. Report each change, and
 * every view again after each KO_EVENT_WELCOME. An invalid pane id or view returns
 * KO_ERR_ARGUMENT. KO_OK means queued: the server ignores a pane that is gone.
 */
ko_code ko_client_page_view(const ko_client *client, const char *pane, const char *view);

/*
 * Answers the clipboard read `id` of a KO_EVENT_CLIPBOARD_READ. `contents` NULL refuses the read;
 * an array (also of `count` 0) answers it with exactly those representations, and `available`
 * (NULL or `available_count` strings) names the types the clipboard holds, for a `list` read. The call copies them
 * and returns at once. An answer over the server's clipboard budget (every name and every byte
 * together) is sent as a refusal. A read that the server already ended (an answer that came too late, another
 * answerer) is ignored by the server. KO_ERR_CLOSED when the connection is not up.
 */
ko_code ko_client_clipboard_answer(const ko_client *client,
                                   uint64_t id,
                                   const ko_clipboard_content *contents,
                                   size_t count,
                                   const char *const *available,
                                   size_t available_count);

typedef enum ko_scrollback_kind {
    KO_SCROLLBACK_DISABLED,
    KO_SCROLLBACK_BOUNDED,
} ko_scrollback_kind;

typedef struct ko_scrollback_limit {
    ko_scrollback_kind kind;
    /* Zero removes the bound. */
    uint64_t max_bytes;
    uint64_t max_lines;
} ko_scrollback_limit;

/* The server's limits that a mirror must share. KO_ERR_CLOSED before the first welcome. */
typedef struct ko_limits {
    uint64_t kitty_images_max_bytes;
    ko_scrollback_limit scrollback;
} ko_limits;

ko_code ko_client_limits(const ko_client *client, ko_limits *out);

enum {
    KO_PIXELS_RGB = 1,
    KO_PIXELS_RGBA = 2,
    KO_PIXELS_GRAY_ALPHA = 3,
    KO_PIXELS_GRAY = 4,
};

/*
 * One frame of an image of a pane (GET /panes/P/images/I/frames/N?generation=G, protocol.md
 * section 5). `shm_name` is a NUL-terminated name when the reply named a shared memory object
 * (`length` bytes, mapped read-only by the caller, never unlinked), and empty when the pixels are
 * `body`, which the caller frees with ko_buffer_free. On a failure `body` holds the text of the
 * error and the other members are zero. Initialize the struct to zero before the call.
 */
typedef struct ko_image {
    int format;
    uint32_t width;
    uint32_t height;
    uint64_t generation;
    uint32_t gap_ms;
    uint32_t frames;
    uint64_t length;
    char shm_name[32];
    ko_buffer body;
} ko_image;

typedef struct ko_webview_fetch ko_webview_fetch;
typedef struct ko_webview_ws ko_webview_ws;

typedef struct ko_webview_header {
    const char *name;
    const char *value;
} ko_webview_header;

typedef void (*ko_webview_response_fn)(void *user, uint16_t status,
                                   const ko_webview_header *headers, size_t count);
typedef void (*ko_webview_body_fn)(void *user, const uint8_t *data, size_t len);
typedef void (*ko_webview_end_fn)(void *user, ko_code result, const char *message);
typedef void (*ko_webview_message_fn)(void *user, const uint8_t *data, size_t len, bool binary);
typedef void (*ko_webview_close_fn)(void *user, ko_code result, uint16_t code, const char *reason);

typedef struct ko_webview_fetch_callbacks {
    ko_webview_response_fn response;
    ko_webview_body_fn body;
    ko_webview_end_fn end;
    void *user;
} ko_webview_fetch_callbacks;

typedef struct ko_webview_ws_callbacks {
    ko_webview_response_fn open;
    ko_webview_message_fn message;
    ko_webview_close_fn close;
    void (*drained)(void *user);
    void *user;
} ko_webview_ws_callbacks;

/*
 * Starts one webview proxy request on a new connection and returns at once. The
 * I/O thread owns it and sends the client's Ko-Client header. The path starts
 * with / and includes its query. The method is GET, POST, PUT or DELETE; the
 * body is at most 1 MiB. Header names and values are UTF-8. The core removes
 * hop-by-hop, identity and framing headers and supplies its own.
 *
 * All three callbacks are required. They run in order on the serial queue of
 * ko_client_connect: one response, body chunks as they arrive, then one end.
 * An HTTP error status is a response, not a transport error: end reports KO_OK
 * when its body is complete. A transport error ends with a non-KO_OK result
 * and its message. Every callback buffer and string lives only for the call.
 * The core copies inputs before return and stops reading when callbacks wait.
 * No request is retried after a reconnect.
 *
 * The caller owns the handle until cancel, including after end. Cancel drops
 * the connection and joins its I/O request. It drops queued callbacks and waits
 * for a callback on another thread: none starts after it returns. It may run
 * inside a callback of the same client. No other call on that handle may run
 * during cancel. Client close cancels every request; its handles then only
 * need cancel. A client close suppresses queued callbacks, as for views.
 * On failure, out is NULL and no callback runs.
 */
ko_code ko_client_webview_fetch(const ko_client *client, const char *pane,
                             const char *method, const char *path,
                             const ko_webview_header *headers, size_t count,
                             const uint8_t *body, size_t len,
                             const ko_webview_fetch_callbacks *callbacks,
                             ko_webview_fetch **out);
ko_code ko_webview_fetch_cancel(ko_webview_fetch *fetch);

/*
 * Opens a WebSocket on the webview proxy route. It has the same ownership,
 * copying, queue, cancellation and reconnect rules as a fetch. All callbacks
 * but drained are required. Open runs after a valid 101 reply. Messages retain their text
 * or binary type. A failed upgrade calls close without open. Close reports
 * KO_OK and the peer's code and reason for a clean close, or a non-KO_OK result
 * and code 1011 for a transport failure. A message over 64 KiB ends with 1009.
 * Extensions are not negotiated.
 *
 * Send requires an open socket and at most 64 KiB; text is UTF-8. KO_ERR_REFUSED
 * means that the send queue is full. buffered_amount counts application bytes
 * queued for writing, not WebSocket framing. Close starts the close handshake
 * but does not consume the handle; cancel is still required after close's
 * callback. Close codes follow RFC 6455 and reasons use at most 123 UTF-8 bytes.
 * These calls return at once, except cancel, which joins the I/O request.
 *
 * drained runs once for each send that KO_ERR_REFUSED refused, when the send
 * queue fell below half of its limits (1 MiB, 1023 sends); send again only then.
 * A refused send is counted together with its refusal, so its drained is not lost
 * when the queue empties at once. A close or a lost connection ends the socket with
 * close and without the drained that are left. drained runs on the serial queue as
 * the other callbacks do: never at the same time as one of them, and never after
 * cancel returned. With drained, a close before open drops the connection and close
 * reports KO_ERR_CLOSED; without it, a close before open returns KO_ERR_CLOSED.
 * With drained, an empty send returns KO_ERR_INVALID.
 * Without drained, all sockets also share the client's limit of queued requests.
 *
 * Send, close, buffered_amount and cancel may run inside each callback of the
 * socket, and so may ko_client_page_view, ko_client_page_answer_open,
 * ko_client_webview_ws_open and ko_client_close. After a cancel or a client close
 * inside a callback, the handle's other queued callbacks do not run.
 */
ko_code ko_client_webview_ws_open(const ko_client *client, const char *pane,
                               const char *path, const ko_webview_header *headers,
                               size_t count, const ko_webview_ws_callbacks *callbacks,
                               ko_webview_ws **out);
ko_code ko_webview_ws_send(const ko_webview_ws *socket, const uint8_t *data, size_t len, bool binary);
ko_code ko_webview_ws_close(const ko_webview_ws *socket, uint16_t code, const char *reason);
size_t ko_webview_ws_buffered_amount(const ko_webview_ws *socket);
ko_code ko_webview_ws_cancel(ko_webview_ws *socket);

/* The first byte of each binary message of ko_client_page_answer_open. */
enum {
    KO_PAGE_PIECE_INSPECT = 0x08,
    KO_PAGE_PIECE_PICTURE = 0x09,
    KO_PAGE_PIECE_MORE = 0x80,
};

/*
 * Answers the KO_EVENT_PAGE_ASK `ask` of `pane` on a new connection and returns a socket of
 * ko_client_webview_ws_open, with the same calls, ownership, threads and rules. All callbacks,
 * also drained, are required (else KO_ERR_ARGUMENT). KO_OK means only that the request
 * is queued: an ask that ended, an unknown pane and another client's ask give close without
 * open, and the client link continues. Nothing opens the socket again after a reconnect.
 * This call and ko_client_page_view take no lock that a callback holds and return at once: both may
 * run inside any callback of the client's queue, also the one that delivers the ask. Answers have
 * their own limit of 128 open sockets, so fetches and page sockets do not take their place;
 * KO_ERR_REFUSED means that this limit or the queue of requests is full.
 *
 * After open, send one text within the server's ask limit (8 s): InspectAnswer of
 * share/ko/openapi.json, with the view and whether the inspector answers. Then binary
 * messages, the pieces: one byte KO_PAGE_PIECE_INSPECT or KO_PAGE_PIECE_PICTURE, with
 * KO_PAGE_PIECE_MORE set when the next piece continues the same message, then the
 * data. A piece that the app sends has at most 65535 bytes of data, because send takes 64 KiB;
 * a piece that it receives has at most 65536.
 *
 * For KO_PAGE_ASK_PICTURE, send the PNG in picture pieces; the server closes with 1000 after the
 * last. For a session, inspect pieces go both ways, each message one JSON text of
 * the inspector, at most 64 MiB; refuse more with close code 1009. End a session with close and
 * a reason of docs/protocol.md; the peer's end arrives as the code and the reason of close.
 * The core reads no more while 16 messages or 1 MiB wait for the queue, and the server
 * then stops the other side.
 */
ko_code ko_client_page_answer_open(const ko_client *client, const char *pane, uint64_t ask,
                                   const ko_webview_ws_callbacks *callbacks,
                                   ko_webview_ws **out);

typedef struct ko_forward ko_forward;
typedef enum {
    KO_FORWARD_CLOSED = 0,
    KO_FORWARD_REFUSED,
    KO_FORWARD_UNREACHABLE,
    KO_FORWARD_TIMEOUT,
    KO_FORWARD_IO,
    KO_FORWARD_LIMIT,
    KO_FORWARD_PROTOCOL
} ko_forward_end;
typedef struct ko_forward_callbacks {
    void (*open)(void *user);
    void (*data)(void *user, const uint8_t *bytes, size_t len);
    void (*eof)(void *user);
    void (*drained)(void *user);
    void (*close)(void *user, ko_code result, ko_forward_end end);
    void *user;
} ko_forward_callbacks;

/*
 * Opens one TCP connection to a loopback port (1..65535) of the server's host,
 * as `ssh -L` does (protocol.md, section 18), on a new connection of the link,
 * so that pausing it stops no other forward or view. It returns at once and has
 * the ownership, queue and cancellation rules of a webview fetch.
 *
 * All callbacks are required and run in order on the serial queue of
 * ko_client_connect. open runs once, after the host accepted the TCP
 * connection; writes are admitted only after it. data delivers stream bytes; its
 * buffer lives only for the call. eof means that the host closed its side; data
 * never follows it, and writes still work. drained runs once for each write that
 * KO_ERR_REFUSED refused, when the send queue fell below half of its limits; write
 * again only then. close runs exactly once unless cancel came first, and no other
 * callback follows it. Its result is KO_OK when the server closed, with the end
 * that names why: KO_FORWARD_CLOSED after both sides ended or ko_forward_close,
 * KO_FORWARD_REFUSED, _UNREACHABLE, _TIMEOUT (5 s) or _IO for the host
 * connection, KO_FORWARD_LIMIT when the server already holds 64 forwards, and
 * KO_FORWARD_PROTOCOL for a fault of the stream. A failed connect runs close
 * without open or data. A transport failure has a non-KO_OK result and
 * KO_FORWARD_IO.
 *
 * write copies 1..64 KiB (else KO_ERR_INVALID) and needs open; KO_ERR_REFUSED
 * means the send queue (1 MiB or 1023 writes) is full. shutdown sends the end of
 * this side after the accepted writes, in a place of the queue that is kept for
 * it, so a full queue does not refuse it; writes after it fail. pause(true) stops
 * reading this forward's connection, so the host's sender waits; data callbacks
 * already queued still run, and writes continue. The server ends a link whose
 * output makes no progress for 10 s, as for views, so a pause that long while the
 * host sends ends the forward, mostly with a non-KO_OK result and KO_FORWARD_IO.
 * close before open drops the
 * connection and reports KO_OK, KO_FORWARD_CLOSED; after open it closes the
 * stream normally. close does not consume the handle: cancel is required, also
 * after close's callback, and joins the I/O request. Calls other than cancel
 * return at once.
 */
ko_code ko_client_forward_open(const ko_client *client, uint16_t port,
                               const ko_forward_callbacks *callbacks, ko_forward **out);
ko_code ko_forward_write(const ko_forward *forward, const uint8_t *data, size_t len);
ko_code ko_forward_shutdown(const ko_forward *forward);
ko_code ko_forward_pause(const ko_forward *forward, bool pause);
ko_code ko_forward_close(const ko_forward *forward);
ko_code ko_forward_cancel(ko_forward *forward);

/* Uploads exactly size bytes to a live pane. ssh is NULL, or points to the pid of
 * the pane's ssh foreground that the user confirmed: the server then forwards the
 * file to the target of the pane's ko ssh session, and refuses the upload when
 * the pane's ssh foreground is another process. Without ssh, the server refuses
 * an upload to a pane that runs ko ssh. Blocks until the server answered:
 * call off the main queue. read receives bounded writable chunks; false cancels,
 * and count 0 before size bytes is an error. reader remains valid until return.
 * read runs on this call's thread. A caller's cancellation flag is observed only
 * at the next read; it does not interrupt a write or response wait, which has the
 * client's normal deadline. A file already published stays until the server sweeps it.
 * ko_client_close interrupts this call's I/O; this call then returns KO_ERR_CLOSED.
 * On success out owns the
 * absolute UTF-8 path. A success answer before all body bytes were sent returns
 * KO_ERR_PROTOCOL. A server error answer returns KO_ERR_REFUSED with its
 * unmodified message in out. Transport failures keep their I/O, TLS or identity code. */
ko_code ko_client_upload(const ko_client *client, const char *pane,
                         const char *name, const uint32_t *ssh, uint64_t size, ko_read_fn read,
                         void *reader, ko_buffer *out);

/*
 * Fetches one frame on a new connection, parallel with any other call. `accept_shm` asks for a
 * shared memory object instead of a body: only a client of the server's own machine may. KO_ERR_NOT_FOUND:
 * the image was evicted, the frame does not exist or the generation moved on. It blocks:
 * call it off the main queue.
 */
ko_code ko_client_image(const ko_client *client,
                        const char *pane,
                        uint32_t image,
                        uint32_t frame,
                        uint64_t generation,
                        bool accept_shm,
                        ko_image *out);

/*
 * The seen record: the panes that the window shows now, and whether the user
 * attends to it (the window is key and the app active). The required
 * NUL-terminated `instance` names the server that supplied the displayed
 * panes. A valid instance that does not match the model is ignored.
 * When `attending` is false nothing becomes seen. The core keeps the
 * observation until the next matching call or greeting and marks each
 * later outcome of a shown pane seen as it arrives. A mark that the call
 * changes posts KO_EVENT_MODEL.
 */
ko_code ko_client_observe(const ko_client *client,
                          const char *instance,
                          const char *const *panes,
                          size_t count,
                          bool attending);

/*
 * Replaces the layout if it still has the revision that the edit started from.
 * `document` is JSON: {"revision": N, "layout": {...}} with the draft layout
 * of the protocol (a new session or window has no id, a new pane is {"new":
 * {...}}); a document without a revision is KO_ERR_ARGUMENT. It is sent once.
 * On KO_OK `out` holds the new normalized document as JSON. When the layout
 * has changed, the result is KO_ERR_CONFLICT and `out` holds the newer
 * document: the caller applies its edit to that one and sends it again.
 */
ko_code ko_client_put_layout(const ko_client *client,
                             const uint8_t *document,
                             size_t len,
                             ko_buffer *out);

/*
 * Applies one edit to the layout and sends it, in the core: `edit` is the JSON of one `Edit` of
 * share/ko/client-model.json. The core starts from the layout of its model; when the layout has
 * changed, it applies the edit again to the newer document, up to eight times, so no
 * KO_ERR_CONFLICT reaches the caller except when the layout keeps changing. On KO_OK `out` holds the
 * JSON of `Edited`: the new normalized document and the session, window or pane that the edit made.
 * KO_ERR_NOT_FOUND names in `out` an id that the edit needs and the
 * layout no longer has; KO_ERR_INVALID gives the reason; KO_ERR_ARGUMENT is an edit that does not
 * decode. It blocks until the server answered: call it off the main queue.
 */
ko_code ko_client_edit(const ko_client *client,
                       const uint8_t *edit,
                       size_t len,
                       ko_buffer *out);

/*
 * The live agents and their promptable records in the session of pane `from`:
 * `out` holds the JSON array of Candidate.
 * The request carries no pane identity: it is the user's, who may name any pane.
 */
ko_code ko_client_prompt_resolve(const ko_client *client,
                                 const char *from,
                                 ko_buffer *out);

/*
 * Sends `text` as the user, from pane `from`, to `target` in pane_N or pane_N/record form,
 * which must be a candidate; `out` holds the JSON answer ({"via": ...}). The core mints the id of the
 * message. KO_ERR_UNKNOWN: the send failed partway, or no answer came after the request was
 * written, so the text may have arrived.
 */
ko_code ko_client_prompt(const ko_client *client,
                         const char *from,
                         const char *target,
                         const uint8_t *text,
                         size_t len,
                         ko_buffer *out);

/*
 * Sends a `close` message for the record `record_id` to the program of the pane `pane`, as the
 * user. `record_id` is a status id. The empty string names the root record. Only a record with
 * `closeable` offers it. The core mints the message id. On KO_OK, `out` holds the JSON of
 * `Posted`; on a request failure it holds the error text.
 * KO_ERR_ARGUMENT: `pane` or `record_id` does not parse, and no request was sent.
 * This call blocks until the server answers. Call it off the main queue.
 */
ko_code ko_client_close_record(const ko_client *client,
                               const char *pane,
                               const char *record_id,
                               ko_buffer *out);

enum {
    KO_DELETE_PANE = 1,
    KO_DELETE_WINDOW = 2,
    KO_DELETE_SESSION = 3,
};

/*
 * Closes the pane, window or session named by `id`, such as "window_2". The server
 * ends the processes in it. It blocks until the server answered: call it off the main
 * queue. On a code other than KO_OK, `out` holds the text of the error.
 */
ko_code ko_client_delete(const ko_client *client, int kind, const char *id, ko_buffer *out);

/*
 * Up starts the runtime's link without a pane and does not wait for the link to be up.
 * Down ends the runtime's panes and exec sessions and stops its link. Both block until
 * the server answered: call them off the main queue. On a code other than KO_OK,
 * `out` holds the text of the error.
 * `session` is null for a configured runtime, else the session id ("session_3").
 */
ko_code ko_client_runtime_up(const ko_client *client, const char *name, const char *session, ko_buffer *out);
ko_code ko_client_runtime_down(const ko_client *client, const char *name, const char *session, ko_buffer *out);

/*
 * Opens a view of the pane named by `pane` ("pane_3") and returns at once. The
 * view begins with a snapshot (full if `history`), which the core streams to
 * `restore`, and goes on with the bytes and resizes that it gives to `feed`.
 * KO_EVENT_VIEW_RESTORED reports each restore on the caller's queue. A failure
 * ends the view with KO_EVENT_VIEW_CLOSED only in the cases of the header's view rules.
 * KO_EVENT_VIEW_LINK reports a link outage and its automatic reopen.
 * A known page pane returns KO_REFUSED and leaves `out` null.
 */
ko_code ko_view_open(const ko_client *client,
                     const char *pane,
                     bool history,
                     ko_restore_fn restore,
                     ko_feed_fn feed,
                     void *user,
                     ko_view **out);

ko_code ko_view_close(ko_view *view);

/* Asks for a new snapshot. KO_ERR_CLOSED when the view's connection is not up. */
ko_code ko_view_resync(const ko_view *view, bool history);

/*
 * Sends bytes to the pane's program, as the surface encoded them (its io_write_cb).
 * KO_ERR_CLOSED when the view's connection is not up.
 */
ko_code ko_view_input(const ko_view *view, const uint8_t *data, size_t len);

const char *ko_code_message(int code);

#ifdef __cplusplus
}
#endif

#endif
