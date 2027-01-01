# kow: one remote ko server

`kow/kow` ("ko workspace") deploys and operates one ko server on a
Debian 13 x64 DigitalOcean droplet with a Cloudflare DNS zone. It is
one self-contained Python 3 script (3.12 or later, standard library
only) that embeds every file it needs: the OpenTofu configuration and
the whole payload that it installs on the server. Homebrew installs it
as `andreypopp/tap/kow` (docs/release.md, "kow").

The Mac needs OpenTofu, Python 3.12, rsync and an OpenSSH client that
supports `mlkem768x25519-sha256`. Check `ssh -V` and `ssh -Q kex`
in the shell that will run kow. If the system client lacks the group,
put a suitable OpenSSH first on `PATH`. Use a
dedicated DNS zone or label set: this setup owns the ko host,
`enroll.<ko host>` and the wildcard `*.<ko host>`, each an A and an
AAAA record of the droplet, not proxied. Caddy serves only the ko host
and the enrollment host: another name under the wildcard gets no
certificate and fails TLS.

## Commands

    kow NAME init                  make the workspace folder ./NAME
    kow NAME deploy                interactive apply; do not install
    kow NAME plan                  save a creation plan for review
    kow NAME deploy DIGEST         apply the reviewed creation plan
    kow NAME destroy               review and confirm removal in a terminal
    kow NAME plan-destroy          save a removal plan for review
    kow NAME destroy DIGEST        apply the reviewed removal plan
    kow NAME pin ssh-ed25519 KEY   optionally require a known server key
    kow NAME install [OPTIONS]     copy ko, koa and the payload; provision
    kow NAME ssh [COMMAND...]      connect as me
    kow NAME pair [OPTIONS]        sudo ko-pair, with a terminal
    kow NAME set-user FP LOGIN [--full-name N]   sudo ko-set-user
    kow NAME unpair FP             sudo ko-revoke FP
    kow NAME list-devices          sudo ko-devices
    kow NAME check [--host HOST] [ADDRESS]   inspect the transports
    kow NAME smoke [--host HOST] [ADDRESS]   the live smoke test

NAME is the path of the workspace folder, relative to the current
directory or absolute. Its last component is the deployment's name
and must be a DNS label. The commands take the server's address from
the folder's state (the `ipv4` output) or from its `address` file.

`install` takes the ko and koa builds from their GitHub
releases by default: the `ko/<version>` asset
`ko-<version>-linux-x86_64.tar.gz` and the `koa/<version>` asset
`koa-<version>.tar.gz`. kow pins both versions with their SHA-256, and
refuses an archive with another digest. To select a release, give
`--ko VERSION --ko-sha256 HEX` or `--koa VERSION --koa-sha256 HEX`,
or both pairs. Use a three-part version and the 64 hexadecimal digits
of the archive's SHA-256. Even if you name the pinned version, you must
give its pinned digest. Omit the pair to use the default.

Get the digest for that exact archive from an independently
authenticated release record. For example, use the release builder's
record from before upload, confirmed with the maintainer through a
trusted channel. Do not copy the digest from the download API or
compute it from an unverified download. If you have no independent
record, do not override the pin.

`--checkout DIR`, or `KOW_CHECKOUT=DIR` in the environment, builds
both from a Kido checkout instead (`make build-linux
LINUX_ARCHS=x86_64` and `make -C koa build`); the flag wins over the
variable. A checkout excludes all release options. kow never
reads a `.env` file and never detects a checkout on its own.

The hidden options are for tests and releases: `kow --extract DIR`
writes the server payload into DIR, `kow --test` runs the pairing,
bootstrap, transport and artifact tests, `kow --test-provision` runs `provision.sh` in a
disposable container, `kow --test-tls` compares two local Caddy
policies ("Test locally"), and `kow --pin` and `kow --check-pins` rewrite or
check the pinned releases (docs/release.md, "kow").

## The workspace folder

`kow NAME init` makes `./NAME` (mode 0700) and refuses an existing
folder. In the repository, keep workspaces in `kow/`, whose
`.gitignore` ignores everything but the script and its README. The folder holds:

- `id_ed25519`: the deployment's own SSH key pair, without a
  passphrase. Cloud-init gives its public half to `me`. Your own SSH
  keys and your SSH agent are never used.
- `known_hosts`: one Ed25519 host key under NAME (OpenSSH's
  `HostKeyAlias`), with the droplet ID from the local OpenTofu state.
  The first `install` or an explicit `pin` creates the file after
  the server passes the SSH readiness check. The VM rehearsal uses
  the VM address instead of a droplet ID.
- `ssh_config`: the one SSH configuration of every kow command and of
  the smoke test: user `me`, only this key (an absolute
  `IdentityFile` and `UserKnownHostsFile` in the folder), no agent, no
  agent forwarding, no password prompt, strict host key check and
  only the hybrid exchange. Use kow for access. `ssh -F` alone does
  not check the droplet ID against the state.
- `main.tf`, `variables.tf`, `outputs.tf`, `versions.tf`,
  `cloud-init.yaml` and `.terraform.lock.hcl`: the OpenTofu
  configuration. kow runs `tofu` in the folder, so the state
  (`terraform.tfstate`) stays there, in the default workspace only.
  Interactive `deploy` uses `.terraform/`. The saved plan commands,
  including interactive `destroy`, keep provider data and private
  plans under `.kow-plans/`.
- `terraform.tfvars`: the input, a template that you fill in.
- `address`, only for a host without a state, such as the local VM.

Keep the folder safe: its keys give root on the server. Delete it only
after you verify removal ("Remove"). Trust the local folder, including its state,
only if you control it. Before SSH, kow checks the output ID and IPv4
address against the droplet resource in the same local state. This
check cannot prove that the apply succeeded or detect a change that
is not in the state. kow does not query DigitalOcean on each
connection. Do not copy a pin or state between workspaces.

The strict TLS default does not require a new workspace or server.
For a workspace that predates the bound SSH pin or the current
bootstrap policy, use a new folder and server. **Before you upgrade
kow**, keep the matching version of the script for each existing
workspace. A package upgrade replaces the command, not the workspace,
the installed SSH policy or the server. An old SSH configuration or
host file does not establish a bound pin. Do not remove the file to
force first use or copy new templates into an old workspace. Use the
matching script to maintain or remove the old deployment. A new
`init` does not change that server.

`plan` and `deploy` check the generated templates against the current
script. If you ran only `init` with an older script, leave that folder
intact. Run `kow NEWNAME init` in a new folder and enter your settings
in the new `terraform.tfvars`. Review the SSH sources before deployment.

## Install

1. Export `DIGITALOCEAN_TOKEN` and `CLOUDFLARE_API_TOKEN`. Give the
   Cloudflare token **Zone → Zone → Read** for the lookup and
   **Zone → DNS → Edit** for the records. Limit both permissions to
   this zone. Do not put tokens in tfvars. Caddy gets no DNS token.
2. Run `kow NAME init`, then edit `NAME/terraform.tfvars`. Only the
   exact Cloudflare zone name is required:

   ```hcl
   zone_name = "example.net"
   ```

   OpenTofu must find exactly one active zone with that name through
   the token. It does not search for a parent zone. Do not enter a
   zone ID or the full ko host name.

   The default `ko_label` is `ko`. For this example, the hosts are
   `ko.example.net` and `enroll.ko.example.net`. To change the label,
   droplet region or size, uncomment and edit the optional settings.
   Interactive `deploy` also reads `TF_VAR_*` environment variables
   for settings that you omit. Check them before deployment. Reviewed
   plans ignore them. Put overrides in `terraform.tfvars` so both
   workflows use the same settings.

   **By default, SSH is open to every IPv4 source (`0.0.0.0/0`).**
   If you omit `ssh_cidrs` or set it to `[]`, both the cloud firewall
   and the installed nftables rules allow all IPv4 sources and no IPv6
   sources. An explicit `0.0.0.0/0` needs no additional setting.

   To restrict SSH, set `ssh_cidrs = ["192.0.2.42/32"]` with your own
   public IPv4 address in place of the example. A nonempty list replaces
   the default. Include the IPv4 source that reaches the droplet's
   `ipv4` address. Check it again if your VPN or network changes.
   You can also add IPv6 ranges. An IPv6 `/0` opens SSH to every IPv6
   source and requires `allow_ssh_anywhere = true`.
3. Run `kow NAME deploy`. Check the proposed changes before you
   approve the apply. Before it runs OpenTofu, kow checks the local
   SSH policy. After the apply, it stops without contacting SSH. Note
   the droplet ID. Do not install after a failed apply. Once the
   workspace has a pin, `deploy` refuses to apply again.
4. Run `kow NAME install`. This selects strict TLS and Let's Encrypt
   production on a new server (see "Strict TLS"). By default, kow
   trusts the first server that answers at the droplet address and
   passes the SSH checks (see "First connection"). Each install
   stages its files as `me` in
   its own folder `~/ko-install/run-<random>/`: ko in `linux/`, koa in
   `koa/` and the payload in `deploy/`. Then it runs `provision.sh`
   with sudo and removes the folder; a failed install leaves it for
   inspection. You can run `kow NAME install` again at any time
   ("Repeated installs"). The command waits for readiness. Port 80
   stays closed. ACME must use TLS-ALPN-01 on port 443.
5. When the install succeeds, run `kow NAME pair` (see "Devices").

### What install checks

Provisioning requires AppArmor. It installs the Caddy profile in
enforce mode, including on an upgrade from complain mode. A systemd
condition prevents package installation from starting Caddy before
kow loads the profile and validates the configuration. kow checks the
loaded profile and the running service process. The profile also
applies to Caddy commands outside the service. Provisioning runs
Caddy commands as `caddy`, from `/`, with the service account's home.
Pairing and the transport check use the same execution context.
From a private login directory, a root `caddy validate` can exit
successfully even when AppArmor denies its request to bypass file
permissions.

kow checks the journal for Caddy denials since the start of profile
installation. A denial can come from the validator or the service.
Compare the time and PID with the service journal. A capability denial
alone does not identify a path. Do not grant a DAC override or switch
to complain mode to make a check pass.

The readiness probes run on the server, with a 90-second limit.
They need no extra tools on the Mac. If a probe fails and its last
retry times out, kow reports the last failure from that probe. If all
attempts time out, kow names the operation that timed out.

- ko, Caddy and nftables must be active. Both `me` and `caddy` must
  get `/version` from ko. The `caddy` account check tests Unix socket
  access, not a paired request through the proxy. `nobody` must not
  have access to the ko or admin sockets or the device directory.
- For each managed name, kow asks `systemd-resolved` for A and AAAA
  records over DNS. It disables local synthesis and the local cache
  for these queries. A lookup through the system name service can
  return a loopback address from `/etc/hosts` for the server's own
  name instead of the DNS records. Both record types must be present.
  Every address must be public and assigned to this server. One extra
  address for another server fails the check, even if the correct
  addresses are also present. kow checks the certificate chain and
  name at each local HTTPS listener with SNI.
  Production uses Debian's public trust store.
  For staging only, kow gets the [staging roots](https://letsencrypt.org/docs/staging-environment/)
  over verified HTTPS for a temporary trust bundle. It does not add
  them to system trust. The local VM test skips DNS and trusts only
  the supplied certificate.
- Without a device, the ko listener must send the TLS alert that
  requires a client certificate. Enrollment must return 404 for a GET
  and forward a POST to a temporary listener on the pairing port.
  Only this listener has the expected reply. It cannot enroll a device.
  Finish any open pairing before you run install.

If installation fails, do not pair. For a DNS mismatch, compare the
reported addresses with the A and AAAA records for both names in the
zone. Check the wildcard separately. The upstream resolver can still
have cached records. Check which deployment owns each extra record
before you make a change. To repeat a query on the server, use this
command for each name and record type:

```sh
resolvectl --synthesize=no --protocol=dns --cache=no --type=A query ko.example.net.
```

For a service failure, inspect `sudo journalctl -u caddy -u ko -b`
over SSH. For an AppArmor denial, check `sudo journalctl -k -b` for
the operation and the path, if the kernel recorded one. For a
certificate timeout, check DNS, the clock, TCP 443 and the ACME
events in the Caddy journal. Correct the cause and repeat the install.
See "Strict TLS" if kow asks for an explicit issuer.

### Optional extended diagnostics

`kow NAME smoke` tests the external path. It creates and revokes a
test device. Both actions restart Caddy and disconnect clients.
The test takes the fingerprint from its own certificate, so it can
revoke the device even if it loses the enrollment response. It checks
TLS, HTTP/3, the WebSocket, socket access and both firewalls. It
scans all TCP and UDP ports. Only TCP 22 and 443 and UDP 443 should
be open to the test host. The TCP scan takes about a minute. A root
process on the server counts the UDP datagrams that arrive.
See "How smoke selects the policy" for the client tools.

Install does not test the external firewall, a paired connection,
HTTP/3, revocation or renewal. Neither `smoke` nor `check` is an
install step.

## Strict TLS

`kow NAME install` requires TLS 1.3 and `X25519MLKEM768` for both
managed sites. On a new deployment, it selects Let's Encrypt
production. An install on an older server with Caddy's defaults
also selects strict production. For an ordinary production update,
run `kow NAME install` again.

Use `--tls strict-staging` only for tests. The staging certificates
do not have public trust. Repeat the option on each staging install.
To switch from staging to production, run
`kow NAME install --tls strict-production`.

Provisioning creates a strict marker before it changes the system.
The marker does not identify the issuer. On a marked server, an
install without `--tls` proceeds only if the installed Caddyfile
matches the production configuration exactly and no Caddy work is
pending. This check includes markers from earlier versions of kow.
On an unmarked server, kow accepts a missing Caddyfile or an exact
match for one of its non-strict configurations.

If kow cannot confirm the policy, for example on staging or after
an interrupted install, it stops. Inspect the server, correct any
unsafe file or directory permissions and repeat with
`--tls strict-staging` or `--tls strict-production` for the intended
issuer. Do not remove the marker to retry.

An update of kow can change its Caddyfile. Then the installed file
matches no configuration of the new kow, and the install stops in the
same way, before it changes anything. On a server with production
certificates, run `kow NAME install --tls strict-production` once. Later
installs need no option. The kow that added people ("People") is such an
update.

**iOS and production renewal are unverified.** See "Public test results"
for the limits of the macOS and staging tests.

Strict mode can prevent enrollment or access on an unsupported
client. It does not change `ko_client` for other servers. It does
not cover sites that the operator imports. Strict provisioning lists
those files. Review their policy separately.
Keep SSH access while you verify a new installation.

### How smoke selects the policy

Before it pairs a device, `smoke` reads the root-owned marker
`/var/lib/kow/strict-tls` over pinned SSH. It prints the expected
policy. The marker selects strict probes for both issuers. An absent
marker in a valid directory selects the non-strict probes for an older
installation or a local VM with `--tls-cert`.
An SSH error, invalid marker or ambiguous answer stops the test.
If the listener does not match the policy, investigate the install
and the running Caddy configuration. Smoke does not select a weaker
test after a failed handshake.

Use OpenSSL on `PATH` and a curl with HTTP/3. Strict smoke needs
OpenSSL 3.5 or later with QUIC, trace and `X25519MLKEM768`. The curl
backend and the Python `ssl` module used for the WebSocket must also
support the group. A command-line OpenSSL upgrade need not change
either library. For private trust, give `SSL_CERT_FILE` or, if that
is unset, `CURL_CA_BUNDLE` for this invocation only. The probes check
the certificate and name. Do not install staging roots.

- The non-strict test expects TLS 1.2 and 1.3 over TCP. It checks for
  full handshakes on ko reconnects. A failed HTTP/3 request without a
  valid device does not identify the peer alert in this mode.
- Strict smoke tests each name. It verifies the hybrid group on TCP
  and QUIC, and requires specific peer alerts for TLS 1.2 and for a
  TLS 1.3 offer of X25519 alone ("Local TLS comparison"). It checks
  for a TCP session ticket on enrollment and none on ko. This does
  not prove the absence of QUIC resumption. It checks the peer alerts
  for absent, unpaired and revoked devices over TCP and QUIC.
- Both tests require verified HTTP/3 responses, a working paired ko
  connection and a live WebSocket that closes on revocation. A failed
  test can interrupt cleanup. Check `list-devices` and revoke any
  remaining test identity before you continue.

## Verify a public candidate

Use one fresh, private test workspace and a dedicated key. Do not use
an existing server. Before **any** plan, review the generated files,
operator public key, DNS names (including the wildcard), zone, region,
size and SSH sources. Limit SSH to the test operator. Obtain new
approval for each public test. Check that the names are free. Use only provider
environment variables for credentials. Do not run with a trace or
publish a saved plan or state.

A plan starts the reviewed workflow for this folder. Do not mix it
with interactive `deploy`. The digest binds the saved plan to its
purpose, workspace path, generated files, inputs and operator public
key. A removal plan also binds the local state. A new plan replaces
the previous one. An apply consumes its plan even if OpenTofu fails.
Changing an input requires a new review. The digest does not check the
provider account. Keep the same account and zone throughout the test.

1. Run `kow NAME plan`. Review the changes **before** you use the
   printed digest. Check the zone lookup. It must not create or change
   the zone. Expect only one SSH key, one Debian droplet, one firewall
   and six DNS records. Check the addresses that can use SSH,
   TCP and UDP 443, and the absence of an inbound port 80 rule.
2. Run `kow NAME deploy DIGEST` with the exact digest from that review.
   Never substitute a new plan for the reviewed plan. If the apply
   fails, check provider inventories and local state before you do
   anything else. Use "Remove" even for partial creation. Do not start
   a second droplet.
3. Check DNS for both names and both address families. Run
   `kow NAME install --tls strict-staging` (see "First connection").
   Repeat with the same option to check a second install.
4. Check issuance, then renewal, as described below. Keep port 80
   closed. Do not install a staging trust anchor on the server or a
   device. For the public trust test, only after approval, run
   `kow NAME install --tls strict-production`. Repeat verification
   with normal public trust, without staging roots. A switch of issuer
   is **initial issuance** for that issuer, not renewal. Do not infer
   success from an install, a service restart or a staging result.
5. At the end of the authorized window, use "Remove". Report any
   missing observations. Do not extend the test to wait for renewal.

Each strict policy sets one Let's Encrypt issuer and disables HTTP-01.
[CertMagic](https://github.com/caddyserver/certmagic/blob/v0.25.6/acmeissuer.go)
can test against staging on a production retry. It must still obtain
the production certificate. The staging mode does not try production.
Do not set the test directory equal to the primary directory: when
[CertMagic detects a test CA](https://github.com/caddyserver/certmagic/blob/v0.25.6/acmeclient.go),
it omits the ACME `replaces` field. The field can also be absent on
a retry. Check renewal events and the final chain instead.
Use no imported sites in the test. Run `smoke` for the installed
policy. Neither a transport check nor a staging certificate tests
Foundation enrollment, Kido's TCP and HTTP/3 paths or revocation.

### Evidence for each issuer and name

For staging, save the self-signed root PEMs from the [Let's Encrypt
staging page](https://letsencrypt.org/docs/staging-environment/) over
verified HTTPS in a test-only bundle. Do not trust an intermediate or
a certificate from the droplet. Run `SSL_CERT_FILE="$bundle" kow NAME
check` and `SSL_CERT_FILE="$bundle" kow NAME smoke`. Set the variable
only for each test process. For production, run both commands without
any trust overrides. Record the negotiated groups and any
inconclusive result ("Transport check"). Check the actual chain
separately. A tool can use additional system roots.

Use OpenSSL 3.5 or later with `X25519MLKEM768` support. The curl TLS
backend must also support this group. Set `ip` to the verified droplet
IPv4 address, `name` to each DNS name in turn and `roots` to the
staging-only bundle or, for production, a trusted public CA bundle
without staging roots.
Use a new private directory for each observation. Use `timeout` from
GNU coreutils (`gtimeout` on macOS). The ko site can
send a certificate-required alert after it sends its chain. Check
the peer chain even in that case. No client secret is needed:

```sh
timeout 15 openssl s_client -connect "$ip:443" -servername "$name" -showcerts \
  -groups X25519MLKEM768 -verify_hostname "$name" -verify_return_error -CAfile "$roots" \
  -no-CApath -no-CAstore </dev/null |
  awk '/^-----BEGIN CERTIFICATE-----$/, /^-----END CERTIFICATE-----$/' >chain.pem
openssl verify -purpose sslserver -verify_hostname "$name" \
  -CAfile "$roots" -no-CApath -no-CAstore -untrusted chain.pem chain.pem &&
  openssl x509 -in chain.pem -noout -subject -issuer -serial -dates -fingerprint -sha256
```

Require successful verification and the expected issuer for each
name. Confirm that normal public trust rejects the staging chain.
Inspect only the relevant Caddy events through pinned SSH:

```sh
kow NAME ssh 'sudo journalctl -u caddy --no-pager -o cat --grep="served key authentication certificate|certificate obtained successfully|renewing certificate|certificate renewed successfully"'
```

Match timestamps, names and issuer to the [CertMagic
messages](https://github.com/caddyserver/certmagic/blob/v0.25.6/config.go)
for the installed build. Record the TLS-ALPN-01 challenge and initial
obtain events and the CA order reference if available. Keep Caddy
running with the same configuration, account, issuer and persistent
storage. When automatic renewal runs, require **renew** start and
success events for each name and repeat the verified peer
check. Record the new serial, validity dates and changed fingerprint
served on the wire. A renewed certificate does not prove a new
challenge: the CA can reuse an authorization. Record whether each
name has a fresh TLS-ALPN-01 event during renewal.

There is no forced renewal step in this procedure. [A forced Caddy
reload](https://caddyserver.com/docs/command-line#caddy-reload) does
not request renewal. Do not erase storage or change the clock. If
renewal is not due during the test, report it as **not verified**.

### Public test results (2026-12-26)

One disposable deployment used strict TLS with port 80 closed.
These observations predate the policy-aware smoke test.

- **Staging renewal:** a temporary change to `renewal_window_ratio`
  made both staging certificates due for renewal. The account and
  storage stayed the same. Caddy logged renewal start and success
  for both names and served different serial numbers. The normal
  staging policy was restored. The record does not establish a fresh
  challenge during renewal or renewal on the normal schedule.
- **Production issuance:** Let's Encrypt validated both names with
  TLS-ALPN-01. Caddy logged the challenges and initial issuance.
  Both chains verified through YE1 and Root YE to ISRG Root X2.
  Both names negotiated TLS 1.3 with `X25519MLKEM768` over TCP and
  QUIC (`h3`). Without a device, ko sent a certificate-required alert
  on TCP and QUIC (transport error 372). A separate external curl
  request verified the enrollment host and got HTTP/3 404 for
  `/version`. **Production renewal was not tested.**
- **macOS 27.0.1:** a temporary Secure Enclave identity signed the
  enrollment proof. Foundation submitted it. The paired fingerprint
  matched. Kido's TCP probe succeeded. A normal join received a
  welcome and layout over UDP only, consistent with HTTP/3. With
  UDP 443 blocked, a second join received both over TCP only. These
  observations do not report the group from the client. After
  revocation, a fresh TCP probe and a fresh join both failed. The
  device count went from zero to one and back to zero. The test
  identity was removed. This was not a GUI or iOS test.
- **Cleanup:** the reviewed removal deleted all nine resources.
  Provider inventories confirmed that the droplet, firewall, SSH key
  and six DNS records were absent. The test workspace was removed.

### Scope and follow-up

Hybrid key exchange helps protect recorded traffic. It does not
replace classical authentication. This is not CNSA 2.0 compliance:
the exchanges use ML-KEM-768, not ML-KEM-1024, and the profile has
separate signature requirements. Keep the hardware-backed P-256
device identity. A software test key is not a substitute.

For a public candidate after an OpenSSH, Caddy, client or OS update,
check the effective SSH configuration, repeat the transport and smoke
tests and verify the active certificate chains. Record the ACME account key
type separately from the server certificate. A new traffic key exchange
does not change either signature. Kido maintainers still need to
verify enrollment and each supported client path on actual devices.
For that test, verify public issuance and renewal with
port 80 closed. Reassess the SSH host and
operator keys, device identity, CA and account keys, package trust and
release signing when providers and clients support new signature
schemes or withdraw an existing one. Release maintainers must check
the repository and archive inputs separately ("Caddy repository trust"
and docs/release.md, "kow").

## First connection

Only `install` learns a host key automatically. With no `known_hosts`
file, kow lets OpenSSH accept a new Ed25519 key in a private temporary
file. The connection must use `mlkem768x25519-sha256`, authenticate
`me` by public key and confirm that the bootstrap SSH policy is ready.
kow checks the workspace alias and compares the key fingerprint with
OpenSSH's local session log. It checks the droplet ID and address
again, then saves the pin without replacing any file and reports the
SHA256 fingerprint. If a check fails, no install files
are sent. Check the address, source networks and boot status before you
retry. A failure later in the install leaves the pin in place.

All subsequent connections, including the first file transfer, use
strict host key checking. If a pin is invalid or the key or droplet ID
changes, stop. Do not delete the pin to retry. Check the provider
account, local state and disk. Use a fresh workspace for a replacement.

To require a particular host key instead of trusting the first server,
run `kow NAME pin ssh-ed25519 KEY` before `install`. Use the base64
field of the server's public key, without its comment. Obtain it
independently, not from an SSH prompt or network scan. If `pin` fails,
stop. Do not run `install` without the pin: it would trust the first
server that passes the checks.

### Optional key verification and recovery

Use the authenticated DigitalOcean control panel. Match the droplet ID
and address with the workspace before you read a host key. The account
SSH key identifies the operator, not the server. The Droplet Console
uses the network and SSH. Use **Settings → Recovery console → Launch
Console** instead. This is a VNC console. If it shows the first boot,
look for `KOW_SSH_ED25519_PUBLIC_KEY` and
`KOW_SSH_ED25519_FINGERPRINT`. Cloud-init prints them after it checks
and reloads the SSH policy. To check a transcription, run
`printf 'ssh-ed25519 %s\n' KEY | ssh-keygen -lf - -E sha256` locally
and compare the SHA256 fingerprint with the console. Do not assume
that the console keeps that output or that you can log in with a
password.

For disk recovery, use the [DigitalOcean Recovery
ISO](https://docs.digitalocean.com/products/droplets/how-to/recovery/recovery-iso/).
This procedure requires downtime. It is not part of a routine install
and still needs a test on a fresh DigitalOcean droplet.

1. Let first boot finish. Shut down the droplet. If you have no shell,
   **Actions → Turn off** cuts power and can cause data loss. Under
   **Settings → Recovery mode → Edit**, select **Boot from Recovery
   ISO**, save and turn the droplet on.
2. Open the Recovery Console. Select **1** to mount the disk and **6**
   for a shell. Read the installed system's public key, not the rescue
   system's key:

   ```sh
   cat /mnt/etc/ssh/ssh_host_ed25519_key.pub
   ssh-keygen -lf /mnt/etc/ssh/ssh_host_ed25519_key.pub -E sha256
   ```

   Do not copy the private key, connect over SSH to the recovery
   system, or clear the cloud-init cache. Clearing it can replace the
   host keys. If the installed key is missing, stop.
3. Run `poweroff`. Select **Boot from Hard Drive** in Recovery mode,
   save and turn the droplet on. Confirm the ID again before you
   continue.

If your source address changes, use a network that is still in the
list. Do not enable another key exchange. A cloud
firewall change alone cannot restore access through nftables. If no
source works, use the mounted disk to inspect the SSH policy, the
operator public key and the nftables rules. Recover data before you
rebuild. Keep the cloud firewall restricted during recovery.

## Transport check

`kow NAME check` requires an existing workspace pin. It cannot learn a key.
As for `smoke`, use `--host` to supply the ko
host without OpenTofu state and ADDRESS to direct connections to a
specific IP address. Both TLS names must match the server certificate.
The check does not pair a device, change a pin or scan ports. It does
not replace `smoke`. To use a private CA, set `SSL_CERT_FILE` to its
PEM bundle. The check uses that bundle for both probes. If it is not
set, the check uses `CURL_CA_BUNDLE` or the tools' default trust stores.

A zero exit status requires a verified SSH session and its inventory,
an enrollment 404 over TCP and HTTP/3, and an explicit certificate
refusal from the verified ko site over both transports. A missing tool,
an inconclusive refusal or a failed verification gives a nonzero exit
status. The check reports unknown groups separately. It does not
require a particular TLS exchange. SSH uses the workspace policy.

Read the results in three parts:

- A tool version or list of algorithms shows what the tool can do.
  Python, the OpenSSL command and curl can use different TLS libraries.
- `ssh -G` shows the client configuration for this destination.
  `sshd -T` reads the server configuration on disk. It does not show
  which configuration the running server loaded. The managed Caddy
  sites enable HTTP/1.1, HTTP/2 and HTTP/3. A strict configuration
  is not evidence of a negotiation.
- Only a connection shows what the peers selected. The check uses
  OpenSSL for TCP and curl for HTTP/3. It presents no device identity.
  An HTTP 404 from the enrollment site is the expected answer to a
  GET outside the enrollment route. A request for a client certificate
  followed by a refusal is not a successful ko connection. A generic
  connection failure does not identify the cause. An HTTP version
  alone does not identify the key exchange.

### Debian baseline (2026-12-26)

A disposable Debian 13.7 arm64 container ran the SSH and Caddy
configurations from `7fac5966d` on loopback. The test copied the host
public key directly from the server before connecting. It trusted a
local certificate for both names and used a temporary P-256 software
device whose certificate was in the Caddy leaf store. This separate
test could connect to the ko site with mTLS. It had no ko upstream.
Caddy 2.11.9 (Go 1.27.3, quic-go 0.63.0) came from the official
container image, not the deployment's apt repository.

- OpenSSH 10.0p2 (Debian `7+deb13u4`) on both ends listed
  `mlkem768x25519-sha256` first and negotiated it. Both lists also
  permitted classical exchanges. The host and operator keys were
  Ed25519. Both directions used `chacha20-poly1305@openssh.com`.
  The server configuration allowed only `me` and disabled root,
  password and keyboard-interactive login. The client used the
  workspace pin and no agent.
- Caddy's active configuration enabled HTTP/1.1, HTTP/2 and HTTP/3.
  Only the ko site required a pinned client certificate.
  On both names, OpenSSL 3.5.10 over TCP negotiated TLS 1.3,
  `X25519MLKEM768`, `TLS_AES_128_GCM_SHA256` and ECDSA P-256 with
  SHA-256. Both sites also accepted TLS 1.2 with X25519 and TLS 1.3
  with only X25519 on offer. The hybrid exchange was not mandatory.
- curl 8.14.1 (Debian `2+deb13u7`, OpenSSL backend) verified both
  names over HTTP/3. The ko site returned 502 and enrollment returned
  404 for `GET /`. curl did not report the group. Separate verified
  OpenSSL QUIC connections with ALPN `h3` showed TLS 1.3 and
  `X25519MLKEM768` in both ServerHello messages.

Without a device, the check got a 404 on enrollment over TCP and
HTTP/3. It got a certificate-required alert on ko over TCP. On ko over
HTTP/3, curl verified the peer but reported only a QUIC shutdown
(exit 56). The check returned 1. The shutdown did not prove that
Caddy refused the connection for lack of a certificate.

### Local TLS comparison

`kow --test-tls` compares Caddy's defaults with the strict policy
that kow installs. The strict policy requires TLS 1.3 and
`X25519MLKEM768` on both managed names. The test uses the same Caddyfile
renderer as provisioning. It checks how Caddy translates both policies
with and without local certificates. It starts only the configurations
with a local certificate, on loopback, with a temporary CA and device
keys. The clients verify the CA chain and the server name.

The sandbox tests the install probes against a strict listener,
including a failed enrollment request to the wrong upstream. It also
uses the same TLS probes as `smoke`, with additional positive controls
on the listener with Caddy's defaults. On Debian 13
arm64 with Caddy 2.11.9 (Go 1.27.3), OpenSSL 3.5.10 and curl 8.14.1, the test
gave these results on both names:

- OpenSSL verified TLS 1.3 and the hybrid group over TCP and QUIC.
  The QUIC trace showed the server's selected key share and `h3`.
  Separate curl requests forced HTTP/1.1 and HTTP/3. Enrollment
  returned 404 without a device. With a pinned device, ko returned
  502 because the test runs no ko upstream.
- Caddy's defaults accepted TLS 1.2 over TCP and TLS 1.3 with only X25519
  over TCP and QUIC. The ko reconnects with TLS 1.2 and 1.3 showed
  full handshakes. The strict listener refused the restricted offers with
  `protocol_version` (70) and `handshake_failure` (40), respectively.
  The QUIC peer sent transport error `0x128` for the latter. A tool
  error, timeout or generic shutdown does not count as a refusal.

With the strict policy, enrollment SNI and a ko `Host` header gave 421
on HTTP/1.1. On TCP and QUIC, ko refused an absent or unpaired
certificate. After removal of the pin and a Caddy restart, ko refused
the same device and enrollment still worked. The sandbox did not hold a
connection open across the restart. On TCP, OpenSSL read the complete
response through connection close. It saved a TLS 1.3 session ticket
for enrollment but none for ko. This does not test QUIC resumption.

The local test does not run a real ko server, exercise the firewall,
use Apple clients or contact a CA. See "Public test results" for the
separate evidence and the remaining limits.

### What the check cannot measure

- Kido's macOS and iOS clients use BoringSSL for the TCP probe, the
  TCP fallback and HTTP/3 through quiche. At the baseline revision
  `7fac5966d`, `Cargo.lock` selects `boring` 5.5.0 and `quiche` 0.30.1.
  The shared setup in `ko_client/src/endpoint/tls.rs` requires TLS 1.3
  and ECDSA P-256 with SHA-256. It leaves the key exchange to the
  library. The probe always uses TCP. A certificate refusal on HTTP/3
  does not cause a fallback (design-ko.md, section 5).
  Enrollment uses Foundation's `URLSession` and system trust. Neither
  the app and OS builds nor the groups selected on these paths are
  known from a command-line test. The Secure Enclave device key signs
  the enrollment proof and the mTLS handshake. Caddy pins the device
  certificate, not a key exchange group.
- A local test certificate gives no evidence about the public server
  chain or the ACME account key. Initial issuance and renewal need
  separate observations. Neither occurs with `--tls-cert`.
- The deployment uses Debian's archive trust. The NodeSource key is
  in the payload. Its primary fingerprint at the baseline is
  `6F71 F525 2828 41EE DAF8 51B4 2F59 B5F9 9B1B E0B4`. At the baseline
  revision, provisioning got the Caddy repository key and source over
  HTTPS from Cloudsmith without an independent check. A container image does
  not establish which keys a droplet has installed. The ko and koa
  archive digest checks ("Commands") do not verify a publisher
  signature. App signing is separate (design-app.md, "Release signing").

## Caddy repository trust

kow supplies the Caddy stable Debian binary source and its
`signed-by` keyring. It downloads neither input during installation.
Provisioning restores missing or different managed files before apt
runs. If a directory occupies a file path, inspect it and move it
aside before you retry. A failed index update stops installation, even if apt
has a cached index. Correct the cause and repeat the install. This
check cannot validate packages installed under an earlier key or
exclude other sources that an operator added. If a wrong key could
have authorized a package, rebuild from a trusted image.

The [Caddy install guide](https://caddyserver.com/docs/install#debian-ubuntu-raspbian)
identifies the [stable key](https://dl.cloudsmith.io/public/caddy/stable/gpg.key)
and [source](https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt).
The binary URL, suite and component match the [entry from Caddy
maintainer Francis Lavoie](https://github.com/caddyserver/dist/issues/83#issuecomment-1128962313).
kow uses an armored keyring instead of a binary one.
The primary fingerprint is `65760C51EDEA2017CEA2CA15155B6D79CA56EA34`.
Caddy maintainer Matt Holt [confirmed it for stable](https://github.com/caddyserver/dist/issues/130#issuecomment-3695109869).
His [public key](https://github.com/caddyserver/dist/issues/130#issuecomment-3656692649)
and the pinned key have identical bytes after removal of the ASCII
armor. His [signing subkey report](https://github.com/caddyserver/caddy/issues/8095#issuecomment-5934238536)
identifies the signer of the index dated 5 November 2026. Two older
subkeys in this keyring have expired. Debian 13 accepted the index
with the active signing subkey.

For a key or source change, get the full primary fingerprint and source from a
Caddy maintainer independently of the download host. Check the key
with `gpg --show-keys --with-subkey-fingerprint`. Check for extra
primary keys, revocations and changes to subkeys or expiry, even if
the primary fingerprint stays the same. Verify the signed `InRelease`
and the repository identity. Review the key and source together in
`kow/kow`, including the test's key digest and the unattended-upgrades
policy below. In fresh
Debian 13 scratch space, check that apt accepts the index with only
that keyring and rejects it with a different one. Ship the reviewed
revision of kow and repeat `install`. Never import a replacement on
an apt error or disable verification.

## Repeated installs

A repeated `kow NAME install` with the same builds does no work that
is already in place. kow identifies each build: a release by its
version and archive SHA-256, a checkout build by a SHA-256 over its
paths, contents, modes and symlink targets. Provisioning records the
identity of the installed ko in `/opt/ko/.kow-source` and of koa in
`/opt/koa.kow-source`. Before it downloads or copies a build, kow
reads both files over SSH; on an exact match it neither downloads nor
copies that build, and `provision.sh` leaves it in place. The copy
compares checksums, not size and time. kow computes the identity of
a checkout build from a private copy, which it then transfers, and
puts a digest of each transferred tree (paths, contents, modes and
symlink targets) into the payload. Under its lock, `provision.sh`
computes the digest of each staged tree again and stops on a
difference or a missing digest before it changes anything, so a
recorded identity always names the bytes that were installed. Provisioning replaces the ko share tree or the koa tree
whenever its identity differs from the recorded one. A
mismatch, a missing file or a failed or unreadable answer takes the
full path. A `--checkout` install still runs both builds. Provisioning
removes an identity before it changes that build and writes it again
only after the readiness checks pass, so a failed install never leaves an
identity that matches a mixed build. `provision.sh` holds
`/var/lock/kow-install.lock`; a second install that starts while one
provisions stops with a message, and you run it again later.

`provision.sh` checks the bootstrap SSH policy before it changes the
system. A different or missing policy stops the install. Provisioning
does not install the policy again or replace any SSH host key.

`provision.sh` compares each file, symlink, account setting and
permission before it changes it. It runs `apt-get update` and
`apt-get install` only when a listed package is missing or an apt
source or key changed; package updates stay with unattended-upgrades.

unattended-upgrades runs daily (`APT::Periodic` in
`/etc/apt/apt.conf.d/52ko-unattended-upgrades`). It upgrades Debian
security updates and every package of the Caddy and NodeSource
repositories. It never reboots, because a reboot ends every pane:
when `/var/run/reboot-required` exists, `kow NAME install` prints one
line with the packages that need it, and you reboot when convenient
(`kow NAME ssh sudo reboot`). Each
repository pattern names the Origin and Codename of the repository's
Release file and its host (`site=`), because NodeSource's Origin
`. nodistro` is generic. Caddy's Label `source=none` cannot be a
pattern: unattended-upgrades splits a pattern at each `=`. If its
Origin or Codename changes, the repository stops getting updates. The
Caddy package restarts Caddy itself on upgrade. If a new Caddy
changes its default `/etc/caddy/Caddyfile`, dpkg would ask about the
conffile, so unattended-upgrades holds the package back for a manual
upgrade. A Node.js upgrade does not stop running koa panes: they keep
the old Node until they restart.

Work that a change makes necessary (apt, or the restart of ko, Caddy,
nftables or systemd-resolved) has a marker in
`/var/lib/kow/pending/` from the change until it succeeds, so a run
that fails between the change and the restart leaves the work to the
next run. If Caddy starts but the audit fails or finds a denial,
kow must check a fresh start on the next install. A DNS or certificate
timeout alone does not require a restart. Provisioning remembers
which builds it copied while it waits for readiness. Until it records
the installed identities, a retry can transfer the builds again.
A repeated install still does the SSH query, the checksum copy of
the payload, the comparisons, the validations, the
tmpfiles, sysctl and AppArmor loads, `systemctl daemon-reload`,
`enable` and the status checks, and the checks of `me.sh`.

## Agents on the server

Provisioning gives `me` what a Koa pane needs, and no credentials:

- koa, installed in `/opt/koa`, separate from ko. Provisioning
  replaces it when the build changes. The service and login PATH
  include its `bin` directory, after `~/.local/bin`. A koa update
  applies to new panes without a ko restart.
- Node 24 from NodeSource's apt repository (Debian 13 has Node 20;
  koa needs 24). The payload's `files/nodesource.asc` is the
  repository's key, so apt checks it, and updates come through apt.
- Claude Code, at the version of the payload's `tools/package.json`,
  installed by `npm ci` from its lockfile into
  `~/.local/share/ko-tools`, with `claude` in `~/.local/bin`. npm checks
  every package against the lockfile's hash; Claude Code's native binary
  is one of those packages. A changed lockfile installs again on the
  next run. koa does not need it to run: `claude` gives the login that
  pi-claude-bridge uses, and is an agent of its own for a pane. kow does
  not install pi, because koa ships its own copy of pi's packages. An
  install removes the pi of an earlier kow and its link in
  `~/.local/bin`, and leaves `~/.pi`. So `--koa` cannot name a release
  before 0.8, which needs that pi.
- Debian's `fd-find`, linked as `fd` in `~/.local/bin` (Debian names
  it `fdfind`), for koa's @-file completion and find tool.

koa's settings are in `~/.config/koa` (design-koa.md, "The
directories"), and provisioning writes none.

Log in once on the server, in a login shell (`kow NAME ssh`; a
command given to ssh runs without `~/.local/bin` on PATH): run
`claude` once for Claude Code's login, which pi-claude-bridge uses.
For koa, run `koa install npm:pi-claude-bridge`, then start a koa pane
and use `/login` for each other provider.

## Devices

Run `kow NAME pair`. It prints one line `kido-pair: {...}` and the
same text as a QR code. The line carries the server's name, which
Kido shows as the server's title: the machine's hostname, or `--name
NAME` (1 to 64 characters, no control characters). Within 120
seconds, paste the line into Kido.app (Pair Server). The token works
once. Check the device name and fingerprint that `ko-pair` prints: if
they are not your device, someone else used the code; revoke it. Do
not share the line or the QR code.

Use `kow NAME list-devices` to list devices. Use `kow NAME unpair FP`
to revoke a full fingerprint or a unique prefix of at least eight hex
digits. Pairing and revocation restart Caddy. All devices reconnect.
A restart failure leaves the files in their reported state; correct
Caddy and restart it before you trust the result.

The device folder is `/var/lib/ko-devices`. The server state is
`/var/lib/ko`. The build is in `/opt/ko`. Login shells set `KO_STATE_DIR`
and add the ko and koa commands to PATH. The ko host is in
`/etc/ko-pair.json`, with the pairing port; `ko-pair` derives the
enrollment host from it. The pairing listener uses loopback port 8791
only. The Caddy admin socket is `/run/caddy/admin.sock`, mode 0600.

The server's own sites go in `/etc/caddy/sites.d/NAME.caddy`, root-owned
files written with sudo. The `caddy` account must be able to read
these files and traverse their directories. `kow NAME install` never
changes that folder.
A site uses a name under `*.<ko host>`, which DNS already points at
the server, and keeps its files under `/etc/caddy`: Caddy's AppArmor
profile lets it read there, but not in `/srv` or a home folder. A
site that does not validate stops the next install at its `caddy
validate`. Such a site is public unless it adds `tls { client_auth
... }` like the ko host. `sudo systemctl reload caddy` applies it.

### People

Several people can use one server. Each person pairs their own devices,
with a login name that you choose:

```sh
kow NAME pair --user ana --full-name "Ana Lind"
```

ko and koa then know who sends each request. All devices with the same
login name are one person. The full name is optional. It belongs to the
login name: kow keeps the last one that you give, for all devices of that
person, so you give it once. A login name has 1 to 64 letters, digits and
`.`, `_`, `@`, `+` or `-`, and starts with a letter or a digit.

A name is not a right. Each paired device gives root on the server
("Threat model"), whoever it belongs to. So pair only people who you
trust with that.

A device without a user is the owner's. The owner's login name is `me`,
the account on the server. Devices that an earlier kow paired have no
user, so after an update they stay the owner's and need no new pairing.

`kow NAME list-devices` prints for each device its name, fingerprint, time
of pairing, login name and full name. Change the person of a paired device
with its fingerprint, or a prefix as for `unpair`:

```sh
kow NAME set-user 3f9a1c02 ana --full-name "Ana Lind"
kow NAME set-user 3f9a1c02 me     # the owner's again
```

This restarts Caddy, as a pairing does, and the device needs no new
pairing. Messages that the device sent before keep their earlier name.

`--user` needs a server that this kow installed. The names show only with
a ko and a koa that know people.

### Another proxy

ko does not need kow. Another proxy, for example with Authelia, gives ko
the person if it follows the rules in docs/protocol.md, "The person". It
runs as the one account of `ko server --allow-uid UID`, and opens the
socket through a group, as `ko-tmpfiles.conf` in `kow/kow` shows. It must
refuse an unknown person itself, because a request without `Remote-User`
is the owner's. It must set or remove the headers after it handles the
client's `Connection` header (see "Threat model").

## Threat model

The facts that the operator must know:

- A paired certificate and its key give root: the device is `me`,
  and `me` has sudo without a password.
- Caddy refuses a TLS handshake without a certificate from
  `/var/lib/ko-devices`. ko has no TCP listener; only `me` and `caddy`
  can open its socket.
- Caddy is root-equivalent. A request on ko's socket from `caddy`
  (`--allow-uid`) acts as the user, so code that runs inside Caddy
  can start a pane as `me` and use sudo without a password. AppArmor
  and `NoNewPrivileges` do not contain this, because ko starts the
  pane, not Caddy. Such code does not bypass mTLS; the boundary is
  the integrity of Caddy.
- The key of Kido.app is a Secure Enclave key. A copy of the Mac's
  disk does not give access. Malware that runs as the Mac user can
  sign while it runs; revoke that device.
- `ko-pair` runs as root and reads a request from the network, only
  while a pairing is open (120 s at most).
- Certificates do not expire. Revocation is the one control. It
  removes the certificate and restarts Caddy, which ends every open
  connection of every device.
- Revocation closes the door; it does not clean the house. Processes
  and changes that a lost device made stay. After a loss, revoke the
  device, then inspect the droplet or build it again with OpenTofu.
- By default, any IPv4 host can reach the SSH port. To reduce exposure,
  limit SSH to the operator's source networks. SSH accepts only the
  deployment's own key, only for `me`, never root and never a
  password. The private key in the workspace folder gives root: keep
  that folder off shared disks and backups that others read. If a
  key is stolen, remove it from `~me/.ssh/authorized_keys` through
  another session, or build the server again with a new workspace.
- Trust on first use does not prove that the first server is your
  droplet. An attacker who intercepts that connection can accept your
  public key, pass the readiness check and get its own host key pinned.
  Hybrid exchange protects the session secret, not the identity of
  the first server. Host and operator authentication
  still use Ed25519. Cloud-init writes the SSH policy early in boot.
  This does not prove that the provider image never listens before
  cloud-init runs or before the cloud firewall attaches.
- The default install trusts the archive digests in your copy of kow.
  For an override, kow trusts the digest you supply. It checks the
  downloaded bytes, not who gave you the digest. A checkout install
  trusts the local source and build tools.
- The software key in KidoPairing's test fixture
  (`app/Packages/KidoPairing/Tests/KidoPairingTests/testdata`) is
  public test data. Never pair it on a real server.

The decisions behind these facts:

- **One account.** The droplet has one account, `me`, for all people
  ("People"). Every part is judged
  against the fact that a pinned certificate with its key is a shell
  as `me`, and so root.
- **No private CA and no database.** Each device has its own
  self-signed certificate, which Caddy's leaf verifier pins from the
  device folder. The folder is the one store, and a device exists
  while its `.pem` exists: a pairing writes the sidecar first and the
  `.pem` last, and a revocation deletes the `.pem` first.
- **Caddy always names the person.** A request without the headers is the
  owner's for ko, so Caddy sets both on every request, `me` for a device
  without a user. It finds the login name by the SHA-256 fingerprint of
  the client certificate that it verified, in
  `/var/lib/ko-devices/people.map`, which the `ko-` commands make from the
  sidecars. The Caddyfile uses `header_up`, which runs after Caddy removes
  the headers that the request's `Connection` names. With
  `request_header`, a device could send `Connection: Remote-User` and
  become the owner.
- **Revocation is a restart.** Caddy reads the folder's `*.pem` files
  only when its configuration is provisioned, so a removed file has
  no effect on a running Caddy. A connection policy with client
  authentication disables session tickets, so every connection is a
  full handshake with a client signature and a revoked certificate
  cannot resume. After the restart, the only Caddy process read the
  folder after the removal, and no connection of the old process
  exists; this holds by construction and needs no probe with the
  revoked key. A pairing restarts Caddy for the same reason. The
  verifiers run on every connection only from Caddy 2.11.3, and get
  the certificate bytes only from 2.11.4, which is why `provision.sh`
  refuses an older Caddy.
- **`ko-pair` checks the certificate profile.** Caddy's leaf verifier
  checks the handshake signature and that the certificate is in the
  folder. It does not check the EKU or the validity dates of a pinned
  certificate. A `.pem` that Caddy cannot load stops Caddy's start,
  so `ko-pair` runs `caddy validate` before it restarts Caddy and
  removes the new files when the validation fails.
- **The pairing proof.** The device signs the hash of the token and
  of its certificate with the certificate's key, under a prefix that
  separates this use of the key from its TLS signatures (`ko-pair` in
  `kow/kow` and KidoPairing's `Pairing.swift` define the message; a
  fixed vector in the fixture keeps the two sides from agreeing on a
  wrong formula). The signature proves possession of the key without
  a challenge round trip and binds the proof to this token. A request
  with the right token ends the pairing whatever follows, so a token
  works once: someone who reads the QR code first gets a device, the
  operator sees a name and a fingerprint that are not theirs, and
  the legitimate device fails. `ko-pair` keeps only the token's hash;
  the token goes to no disk, no log and no argument list.
- **Two host names.** The enrollment host has no client
  authentication, and the ko host requires it. A request with the
  SNI of the enrollment host and the `Host` of the ko host gets 421
  from Caddy.
- **DNS only.** The records are not proxied: Cloudflare's proxy would
  end the TLS connection, so Caddy would never see the device
  certificate, and it would not pass the UDP of QUIC.
- **A browser on the user's Mac** cannot reach the key, and ko
  refuses every request with an `Origin` header (docs/protocol.md,
  section 1); Caddy passes the header.
- **A pane is `me`.** It can run `sudo ko-pair` and pair a device.
  Nothing defends against it: `sudo` in a pane is the user's own.

## Test locally

`kow --test` extracts the payload into a temporary folder and runs
its `test.sh` against KidoPairing's fixture in the checkout, after the
bootstrap, transport and artifact tests. The workspace test checks
what `init` writes. If `tofu` is on `PATH`, it also runs the zone
lookup condition against sample results and checks the defaults with
`tofu console`. It needs no providers or credentials. The tests check
the smoke client's WebSocket hello against the generated protocol schema in
`share/ko/openapi.json`. Only the test needs `python3-jsonschema`.
The bootstrap and transport tests use simulated tool results. They do
not connect to a deployment. On a Debian 13 host, as root, install
`python3-cryptography`, `python3-jsonschema`, `qrencode`, `openssl`
and `curl`, then run `kow/kow --test`. On a Mac with
Apple's container CLI:

```sh
container run --name kow-local-test \
  --mount type=bind,source="$PWD",target=/work,readonly debian:13 \
  bash -c 'apt-get update && apt-get install -y python3-cryptography python3-jsonschema qrencode openssl curl && python3 /work/kow/kow --test'
container delete kow-local-test
```

To repeat the local TLS comparison, use a fresh Debian 13 container
with Apple's `container` CLI. The commands install Caddy from its
signed repository and prevent a system service from starting. They
mount only a copy of the script, not a workspace.

```sh
(
  set -eu
  work=$(mktemp -d /tmp/kow-test.XXXXXXXX)
  trap 'rm -rf "$work"' EXIT
  cp kow/kow "$work/"
  container run --rm --mount type=bind,source="$work",target=/work,readonly \
    -e KOW_TEST_TLS=1 debian:13 bash -eu -c '
      printf "#!/bin/sh\nexit 101\n" >/usr/sbin/policy-rc.d
      chmod 755 /usr/sbin/policy-rc.d
      apt-get update
      apt-get install -y python3 python3-cryptography qrencode openssl curl ca-certificates
      python3 /work/kow --extract /tmp/payload
      install -m 644 /tmp/payload/files/caddy.asc /usr/share/keyrings/caddy.asc
      echo "deb [signed-by=/usr/share/keyrings/caddy.asc] https://dl.cloudsmith.io/public/caddy/stable/deb/debian any-version main" >/etc/apt/sources.list.d/caddy.list
      apt-get update --error-on=any
      apt-get install -y caddy
      python3 /work/kow --test-tls
    '
)
```

`kow --test-provision` changes the system it runs on. Use a separate
fresh Debian 13 container without Caddy or a `caddy` account. The test
requires `KOW_TEST_PROVISION=1` and
needs `sudo`, `diffutils` and `unattended-upgrades` too. It replaces apt, systemd, Caddy and
the other system commands with stubs that log their arguments, and
installs a fake ko and koa. It checks with the matcher of the real
unattended-upgrades that the installed policy allows the Caddy and
NodeSource repositories only from their own hosts and never reboots. It checks that a
second identical run writes no file, runs no apt or npm and starts or restarts no service,
and that a run which fails after a change completes the apt work and
the ko restart on the next run. It checks the production default,
issuer changes and refusal of ambiguous TLS state. It simulates
package startup, the transition from complain to enforce mode,
process changes, AppArmor denials and readiness failures. It does not
check real systemd or kernel effects.

```sh
container run --rm --mount type=bind,source="$PWD",target=/work,readonly \
  -e KOW_TEST_PROVISION=1 debian:13 \
  bash -c 'apt-get update && apt-get install -y python3-cryptography qrencode openssl curl sudo diffutils unattended-upgrades && python3 /work/kow/kow --test-provision'
```

Tests use a private folder under `/tmp`. Only tests set
`KO_DEVICES_DIR`, `KO_PAIR_RESTART` and `KO_PAIR_SECONDS`.
Tests pass the ko host and port as `ko-pair [OPTIONS] HOST PORT`.
The restart override replaces the complete restart and readiness check.
The pairing duration must be greater than zero and at most 120 seconds.

## Rehearse in a local VM

`kido-vm linux` (docs/build.md, "The Debian guest") runs Debian 13
arm64 with systemd on the Mac, from the same cloud-init as the
droplet (the workspace's `cloud-init.yaml`), with the key of a
workspace folder. It needs no DNS: Caddy cannot get ACME certificates
there, so provisioning takes the server certificate as an input:
`provision.sh --tls-cert CERT KEY KO_HOST SSH_CIDR...` installs the
pair as `/etc/caddy/ko-server.crt` and `.key` and gives both sites
`tls` with it, on every run. This test option cannot replace a strict
installation. If the first VM install stops after apt installs Caddy,
repeat with `--tls-cert`. On an unmarked VM, this option also accepts
the unmodified Caddyfile from the installed package. Without the
option, the sites use ACME.
Make one self-signed certificate with `ko.vm.test` and
`enroll.ko.vm.test` in its SAN.

```sh
make -C app vm && make build-linux LINUX_ARCHS=aarch64
make -C koa build
kow/kow kow/vm init
app/vm/.build/out/Products/Release/kido-vm linux install --deployment kow/vm
app/vm/.build/out/Products/Release/kido-vm linux run
```

Use a fresh guest. The VM has no droplet state, so this rehearsal
uses explicit `pin` instead of `install` to establish trust. The VM
pin binds to the address. If DHCP changes it, stop: the old binding
will not work. The VM helper does not check the binding. Do not
run `linux up`, `linux ssh` or `linux down` before you pin the key.
Those commands can accept a first key without verification. In a
separate shell, use only the current boot's output
in `~/.local/state/kido-vm-linux/console.log`. The file can include
older boots. Record its size before `linux run` and read only the new
bytes. Find the guest's IP address in the boot output or the DHCP
lease for its MAC address. Write that IP alone to `kow/vm/address`.
Read the public key from the new console output. If you cannot
identify this boot and its key, stop. Run `kow/kow kow/vm pin
ssh-ed25519 KEY`, then `kow/kow kow/vm ssh true`. The VM helper uses
`/usr/bin/ssh`, which must also support the hybrid exchange if you
use the helper for SSH after this step.

`kow install` needs a state, so the rehearsal copies by hand: copy
`build/ko/share/ko/linux/aarch64/` to `~/ko-install/linux/`,
`build/koa/` to `~/ko-install/koa/`, the output of `kow/kow --extract
DIR` to `~/ko-install/deploy/`, and the certificate to `~/ko-install`,
with rsync (`-e "ssh -F kow/vm/ssh_config"`). `provision.sh` stops
when the payload has no digest of a staged tree ("Repeated
installs"), and `kow install` is what writes them, so write them in
the guest with the payload's own script, as the source identity too:

```sh
cd ~/ko-install/deploy
python3 tree-identity.py ../linux | tee ko-tree >ko-source
python3 tree-identity.py ../koa | tee koa-tree >koa-source
```

Then run `sudo ~/ko-install/deploy/provision.sh --tls-cert ...
ko.vm.test 192.168.64.0/24 10.99.0.0/24`.

The optional smoke test needs a curl with HTTP/3. Debian provides it.
Run `kow` in the guest, from a network namespace:
its traffic to the guest's address enters through a veth pair, so
nftables applies to it as to an outside client. Create the namespace
after provisioning: in the guest, a systemd reload with the namespace
present made `systemd-ssh-generator` crash in the vsock driver and
the next reload hang. Copy `kow/kow` to `~/ko-install/kow` in the
guest. Copy only the test VM's `address`, `ssh_config`, `id_ed25519`
and `known_hosts` into a folder with the same absolute path in the
guest (owned by `me`, mode 0700). Set `FOLDER` to that path and
remove the copy after the test. Do not copy droplet state or cloud
credentials:

```sh
sudo ip netns add ko-smoke
sudo ip link add ko-smoke-h type veth peer name ko-smoke-c
sudo ip link set ko-smoke-c netns ko-smoke
sudo ip addr add 10.99.0.1/24 dev ko-smoke-h
sudo ip link set ko-smoke-h up
sudo ip netns exec ko-smoke ip addr add 10.99.0.2/24 dev ko-smoke-c
sudo ip netns exec ko-smoke ip link set ko-smoke-c up
sudo ip netns exec ko-smoke ip link set lo up
sudo ip netns exec ko-smoke ip route add default via 10.99.0.1
sudo ip netns exec ko-smoke sudo -u me env \
  SSL_CERT_FILE=$HOME/ko-install/server.crt CURL_CA_BUNDLE=$HOME/ko-install/server.crt \
  python3 ~/ko-install/kow "$FOLDER" smoke --host ko.vm.test
sudo ip netns delete ko-smoke   # also removes the veth pair
```

Use `kow NAME smoke [--host HOST] [ADDRESS]`, not the internal
`smoke.sh` script. kow checks the workspace binding first. The
optional ADDRESS overrides the connection address, not the names
in SNI and `Host`. The smoke test never turns off
certificate checks. The VM has no cloud firewall, so its port scans
check only nftables. A container of Apple's `container` cannot
replace the namespace: it did not reach the guest's address, on its
default network or on one in the guest's subnet.

## Remove

Revoke devices first if you must keep the server for inspection.
Removal deletes the droplet and its data, the firewall, the DNS
records and the registered SSH public key. It requires local state
but not successful bootstrap, SSH or complete outputs. Use the same
provider accounts as for deployment. Check each deletion against the
provider IDs for this deployment. Stop on any unrelated change.

- In a terminal, run `kow NAME destroy`. kow makes a new removal plan
  and shows it before it asks for confirmation. kow discards input
  that is waiting before the prompt. At the prompt, type `yes` to
  apply that plan. Any other answer or end of input cancels removal. kow
  requires a terminal for both input and output. It discards the
  temporary plan even if you cancel. A new plan also invalidates any
  previous saved plan.
- For a script or a separate review, run `kow NAME plan-destroy`.
  After review, run `kow NAME destroy DIGEST` with the printed digest.
  This command applies the reviewed plan without a prompt.

Both forms check the plan, workspace inputs and local state before
apply. If any changed, make and review a new plan. After apply, kow
checks that the local state contains no resources.

Check the DigitalOcean account for the droplet, firewall and registered
operator key. Check the Cloudflare zone for the six A and AAAA records.
Verify that all are absent. An empty state does not prove removal of
resources that OpenTofu failed to record. If anything remains, keep
the private workspace and report the IDs for recovery. Do not delete
the folder or reuse it for another deployment.
