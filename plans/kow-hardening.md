# Harden new kow deployments

Use the NSA advisory *Immediate Actions to Push Toward Post-Quantum*
(PP-26-4956) to prioritize the work. The target is stronger protection
for recorded traffic and a verified bootstrap, not CNSA 2.0 compliance.
The current hybrid options use ML-KEM-768. The CNSA 2.0 profile calls
for ML-KEM-1024 and sets separate signature requirements.

Use one feature branch and one manager per phase. Keep the Astra
planner available to the managers and use Astra for reviews. Merge only
after the complete change passes the closing demo.

## Phase 1: inventory and establish a baseline

- Record the effective client and server policy, the negotiated TLS
  version and key exchange, and the relevant package or app build for
  each connection: operator SSH, Caddy HTTPS over TCP and HTTP/3,
  Kido's TCP probe and fallback, and device enrollment. Record ACME
  issuance and renewal separately. Record the SSH host and operator
  keys, mTLS device signatures and pins, public certificate chain,
  apt repository keys, and release digests and signing.
- Add a separate, read-only transport check in `kow/kow`. Keep the
  pairing, revocation and firewall smoke test separate. Check the
  OpenSSL and curl backends used by the tools; an unsupported option is
  not a rejected handshake. Require certificate and hostname
  verification and print no credentials. Distinguish tool support,
  effective policy and verified negotiation. Save the Debian baseline
  before changing defaults.

## Phase 2: protect SSH from the first connection

- Check that the selected local OpenSSH supports
  `mlkem768x25519-sha256` before creating infrastructure. Require that
  key exchange in the generated client config for all `kow` operations,
  including rsync. Install the matching server policy at bootstrap,
  not after the first provision. Test the effective policy with
  `ssh -G`, `sshd -T`, and real positive and negative handshakes.
- Split apply from install. After creation, stop for independently
  verified host-key material. A proposed `kow NAME pin SHA256:…`
  compares the scanned public key to the operator's verified
  fingerprint and records it atomically under the SSH alias and
  droplet ID. Never silently replace a pin or reuse it for a new ID.
  Apply strict verification to SSH, rsync and smoke. Use fresh
  workspaces for the hardened path; do not silently migrate old
  workspaces or change their access settings.
- Test whether the independent virtual console shows the public host
  fingerprint printed by cloud-init. Do not rely on the SSH-based
  Droplet Console or on account fingerprints, which identify operator
  keys. Rehearse the fallback: boot the Recovery ISO, read the host's
  public key from the mounted disk, then reboot from disk. Verify the
  equivalent bootstrap using the local VM's serial console.
- Keep per-deployment operator keys, key-only login, and explicit
  `ssh_cidrs`. Use the narrowest workable source range on the test
  droplet. Document and rehearse a provider recovery path before
  enforcing policy. Check that normal installs and repeated installs
  do not rewrite the host key or relax the policy.

## Phase 3: verify TLS and then enforce it

- On disposable Debian, confirm verified TLS 1.3 and hybrid
  `X25519MLKEM768` on both Caddy hostnames. Exercise H3-only and
  TCP-only connections. Use the actual macOS and iOS clients: the Rust
  transport's H3, TCP probe and fallback, and the shared Foundation
  enrollment client. Keep mTLS, enrollment host separation, device
  revocation, and resumption checks. Do not change the default policy
  for unrelated `ko_client` endpoints.
- Verify ACME issuance and renewal with the proposed Caddy policy and
  port 80 closed. Start with ACME staging. Test a genuine renewal, not
  just a second initial issuance. If the validator cannot reach the
  challenge under the strict policy, resolve certificate issuance before
  enabling it on the public listener. Evaluate DNS-01 only if needed;
  do not put the existing Cloudflare deployment token on the droplet.
- Make TLS 1.3 and the hybrid group explicit on both managed sites once
  those checks pass. Replace the smoke test that expects TLS 1.2 to
  work with rejection checks for TLS 1.2 and classical-only key
  exchange. Report any operator-imported site outside the managed
  policy. Never silently relax either managed site's setting.
- Enforce this policy at Caddy first. Do not add a blanket
  `ko_client` group restriction: the client has no separate endpoint
  type for kow today. If Apple enrollment cannot limit or report the
  group, use the enforced server policy and a negative server-side
  test to prove what successful enrollment negotiated. Do not weaken
  certificate validation while adding observability.

## Phase 4: harden trust and checks after upgrades

- Pin the expected Caddy repository signing key and source through an
  independently verified input. Keep release digest pins; design
  independently authenticated metadata for version overrides rather
  than treating a download and its same-origin digest as two trust
  sources. Record how to update and rotate these inputs.
- Track classical authentication explicitly: SSH Ed25519, Secure
  Enclave P-256 device identities, public CA and account keys, and
  software signing. Keep the hardware-backed device key and mTLS now;
  do not replace them with software keys merely to claim new algorithms.
  Record owners, migration triggers, and verification after upgrades.

## Test scope and gates

Treat the public verification and fresh-install rollout as a separate
final gate. Provide explicit plan and cleanup commands through `kow`.
Start with local or disposable Debian tests. One one-off DigitalOcean
Droplet is authorized for the public SSH, firewall, ACME and client
checks. Before any OpenTofu plan, show the user the generated templates
and the intended test DNS names, region, size, and source CIDRs for
review. Use a fresh workspace, test-only domain names, and a dedicated
operator key. Do not put credentials into Terraform state or logs.
Keep the droplet only for the test window; destroy it afterward and
verify the test firewall, DNS records and registered SSH key are gone.
Obtain separate approval before installing a test build on the user's
phone. Report what did not pass; do not make strict TLS the default
until the enrollment, renewal and supported-client gates pass.
