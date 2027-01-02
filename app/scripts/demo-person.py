#!/usr/bin/env python3
"""A second person on a ko server, for the demo: demo-person.py SERVER LOGIN NAME.

Commands on stdin: a pane id selects the pane, `next` and `previous` switch the window,
end of input leaves. The server needs `--allow-uid`.
"""
import base64, json, os, selectors, socket, struct, sys


def connect(server):
    link = socket.socket(socket.AF_UNIX)
    link.connect(os.path.join(server, "socket"))
    return link


def response(link, request):
    link.sendall(request.encode())
    data = b""
    while b"\r\n\r\n" not in data:
        data += link.recv(65536) or sys.exit("demo-person: the server closed")
    head, _, body = data.partition(b"\r\n\r\n")
    return head.decode(), body


def send(link, opcode, payload):
    mask = os.urandom(4)
    size = len(payload)
    length = bytes([0x80 | size]) if size < 126 else bytes([0xFE]) + struct.pack(">H", size)
    link.sendall(bytes([0x80 | opcode]) + length + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(payload)))


def frames(data):
    """Takes each complete frame off `data`; the server does not mask."""
    while len(data) >= 2:
        size, start = data[1] & 0x7F, 2
        if size >= 126:
            start += 2 if size == 126 else 8
            if len(data) < start:
                return
            size = int.from_bytes(data[2:start], "big")
        if len(data) < start + size:
            return
        opcode, payload = data[0] & 0x0F, bytes(data[start : start + size])
        del data[: start + size]
        yield opcode, payload


def main():
    server, login, name = sys.argv[1:]
    link = connect(server)
    head, body = response(link, "GET /version HTTP/1.1\r\nHost: ko\r\n\r\n")
    size = int(head.lower().split("content-length:")[1].split()[0])
    while len(body) < size:
        body += link.recv(65536) or sys.exit("demo-person: the server closed")
    version = json.loads(body)
    link = connect(server)
    headers = {
        "Host": "ko", "Upgrade": "websocket", "Connection": "Upgrade", "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": base64.b64encode(os.urandom(16)).decode(),
        "Ko-Protocol": version["protocol"], "Ko-Vt": version["vt"], "Remote-User": login, "Remote-Name": name,
    }
    head, rest = response(link, "GET /client HTTP/1.1\r\n" + "".join(f"{k}: {v}\r\n" for k, v in headers.items()) + "\r\n")
    if " 101 " not in head.split("\r\n")[0]:
        sys.exit("demo-person: " + head + rest.decode(errors="replace"))

    def message(value):
        send(link, 1, json.dumps(value).encode())

    # No sizing, so this person never changes the size of a window.
    message({"type": "hello", "program": "ko", "device": login + "-demo", "remote": False, "webview": "none",
             "focused": True, "sizing": {"type": "disabled"}, "people": True})
    data, commands, request = bytearray(rest), b"", 0
    selector = selectors.DefaultSelector()
    selector.register(link, selectors.EVENT_READ)
    selector.register(0, selectors.EVENT_READ)
    while True:
        for opcode, payload in frames(data):
            if opcode == 9:
                send(link, 10, payload)
            elif opcode == 8:
                return
            elif opcode == 1:
                event = json.loads(payload)
                if event["type"] in ("selected", "people", "refused"):
                    print(payload.decode(), flush=True)
        for key, _ in selector.select():
            if key.fd == 0:
                chunk = os.read(0, 4096)
                if not chunk:
                    return
                commands += chunk
                *lines, commands = commands.split(b"\n")
                for line in filter(None, (line.decode().strip() for line in lines)):
                    request += 1
                    if line in ("next", "previous"):
                        message({"type": "switch", "request": request, "over": "window", "direction": line})
                    else:
                        message({"type": "select", "request": request, "pane": line})
            else:
                data += link.recv(65536) or sys.exit("demo-person: the server closed")


main()
