# The Hub installer on a fresh machine

This starts a clean Ubuntu 24.04 in a virtual machine and runs the whole
[Hub installer](../hub-install/README.md) in it, as a person would from a
clone. The walk is
[`hub-install-clean-machine.test.ts`](../packages/hub-install-clean-machine.test.ts).
It runs [once a week](../../.github/workflows/hub-install-machine.yml), and by
hand with the same command:

```sh
bun install --frozen-lockfile
JIG_HUB_INSTALL_MACHINE=1 bun run --no-orphans test ./tools/packages/hub-install-clean-machine.test.ts
```

It needs Linux on x86-64, `/dev/kvm` open to your account, 4 GB of free memory,
8 GB of free disk, and `qemu-system-x86`, `qemu-utils`, `cloud-image-utils`,
`curl`, `git` and an SSH client. It tests the commit that is checked out,
not changes that are not committed. Set `JIG_HUB_INSTALL_MACHINE_DIR` to a
folder to keep the downloaded image and the logs there.

A walk that is stopped or killed takes its machine with it. What was on disk
stays: delete the `run-*` folder in yours, or `jig-hub-machine-*` in the
temporary one.

## What it does

1. Fetches Ubuntu's cloud image and checks it against the sum in `machine.ts`.
2. Prepares one machine as the installer's guide says (`inside/prepare.sh`),
   with a key made for this run, and shuts it down.
3. On a fresh copy: runs the installer twice, compares every settings and unit
   file, and runs the isolation proof of `hub-install-hub.test.ts` as root.
4. On a second fresh copy: holds the installer in the middle of its protected
   copy to `/opt/jig`, cuts the power, starts the machine again, and runs the
   same command to its end.

## What it does not show

Tailscale, GitHub CLI, the agent and GitHub are stand-ins (`inside/`), and the
tokens are made up. So it shows no real sign-in, no second device and no agent
at work. Only the machine itself trusts the stand-in for GitHub.
