The settings for the ko server are managed in the `~/.config/ko/config.yaml`
configuration file on the server's host, under the `server:` key.

In the reference below (which is generated directly from the JSON Schema of the
configuration file), a name such as `scrollback.lines` is the key `lines` in
`scrollback`:

```yaml
server:
  scrollback:
    lines: 100000
```
