---
layout: ../../layouts/Docs.astro
title: Deploy with kow
group: kow
order: 1
---

Give Kido.app a personal server that keeps your terminal sessions running when you close the app or put your Mac to sleep. Open Kido again to pick up where you left off. With kow, you can set up the server on DigitalOcean, give it a name in Cloudflare DNS, and pair your Mac over HTTPS.

## Install kow on your Mac

With Homebrew and [Kido.app](../#packages) installed, run:

```sh
brew install andreypopp/tap/kow
```

Homebrew installs Python and OpenTofu with kow. If `command -v rsync` prints no path, run `brew install rsync`. Check your SSH client:

```sh
ssh -Q kex | grep -Fx mlkem768x25519-sha256
```

If the check prints no match, run these commands to use Homebrew OpenSSH. Use the same terminal for the rest of the setup.

```sh
brew install openssh
export PATH="$(brew --prefix openssh)/bin:$PATH"
```

## Set up a workspace

Use a DigitalOcean account with billing enabled and an active Cloudflare zone you control. Check the price of your Droplet size before you deploy: DigitalOcean charges for the server while it is idle, too.

Export these two tokens from your secret manager into your shell:

- `DIGITALOCEAN_TOKEN`: permission to manage the Droplet, firewall, and registered SSH key.
- `CLOUDFLARE_API_TOKEN`: **Zone → Zone → Read** and **Zone → DNS → Edit**, limited to your zone.

```sh
mkdir -p ~/kow-workspaces
cd ~/kow-workspaces
kow kido-lab init
```

In `kido-lab/terraform.tfvars`, set `zone_name` to your exact Cloudflare zone name:

```hcl
zone_name = "example.net"
```

With the default `ko` label, kow creates DNS records for `ko.example.net`, `enroll.ko.example.net`, and `*.ko.example.net`. If those names are in use, set `ko_label` to a free label in the same file. You can also set the Droplet region and size there.

By default, the SSH port is reachable from any IPv4 address. To limit SSH to your network, add `ssh_cidrs = ["192.0.2.42/32"]` with your own public IPv4 address in place of the example. Keep the workspace and its backups private: the SSH key in it gives root access to the server.

## Deploy and pair your Mac

From `~/kow-workspaces`, run the deploy command. Review the plan before you approve it. Deployment creates the Droplet, firewall, and DNS records.

```sh
kow kido-lab deploy
```

When deployment succeeds, install ko and koa. The install command also checks that the server is ready.

```sh
kow kido-lab install
```

On the first install, kow saves the SSH host key of the server it reaches. To verify the key through DigitalOcean first, see [First connection][ssh].

When installation succeeds, get a one-time pairing code:

```sh
kow kido-lab pair
```

In Kido.app, choose **File → Pair Server…**, paste the full `kido-pair:` line, and press Return within two minutes. Keep the code private and check that the terminal shows your device. In Kido, start a session on the new server.

## Use your server

Run `kow kido-lab ssh` to open a shell on the Droplet. Clone your projects there and set up any credentials you need to access private repositories. Your code and files live on the Droplet.

Pair devices you trust: each paired device has root access. To remove a device, find its fingerprint with `kow kido-lab list-devices` and run `kow kido-lab unpair FINGERPRINT`.

Run `kow kido-lab install` again to repeat setup. Debian security updates run automatically. Reboot when it suits you: a reboot ends all running panes.

## Remove the server

Removal deletes the Droplet and its data, including your files and ko state. Save a copy of what you need off the server before you continue.

With the same workspace and provider accounts, load the tokens with permission to delete the deployment resources. Run this command in a terminal:

```sh
kow kido-lab destroy
```

Review the plan, then type `yes` to remove the Droplet, firewall, DNS records, and registered SSH key. Keep the workspace until you [confirm removal][remove] in both provider accounts.

[ssh]: https://github.com/andreypopp/kido/blob/kow/0.2.0/docs/kow.md#first-connection
[remove]: https://github.com/andreypopp/kido/blob/kow/0.2.0/docs/kow.md#remove
