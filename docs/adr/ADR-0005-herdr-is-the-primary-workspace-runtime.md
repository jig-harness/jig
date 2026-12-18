---
title: "ADR-0005: Herdr is the primary workspace runtime Jig's tooling targets"
type: adr
status: amended
description: "Jig's practices name no workspace runtime; its runnable tooling is built and tested for Herdr first, and other runtimes are supported through the same interfaces"
lifecycle: permanent
version: "1.1"
last_updated: 2026-10-30
owner: maintainers
decision_date: 2026-10-16
supersedes: ~
superseded_by: ~
tags: [adr, workspaces, launcher, parallel-work]
---

# ADR-0005: Herdr is the primary workspace runtime Jig's tooling targets

**Status:** Approved · **Date:** 2026-10-16 · **Deciders:** Jig's maintainers

## Context

A [workspace runtime](../../GLOSSARY.md) is the app or terminal tool that
creates an agent's workspace, usually a git worktree, and runs the agent
session in it. Jig's practices need one only through
[M12](../../modules/M12-parallel-agent-ergonomics/README.md)'s invariants
(each workspace gets its own ports and locks, a lifecycle with a create and a
remove step), and they name none. Jig's runnable tooling does touch one: the
workspace launcher opened workspaces through a provider per runtime (it left
with the `hub-1.0` cutover and lives on `main`), and the skills that supervise or read agent sessions
run inside whatever runtime started them.

Without a stated target, the only runtime the tooling is built and tested
for is the one Jig's maintainers happen to use. That runtime then reads, to
someone evaluating Jig, as the one Jig is built for, although nothing in
Jig requires it.

[Herdr](https://herdr.dev) is a terminal workspace manager for coding
agents. It runs wherever a terminal does (Linux and macOS, Windows in beta),
on the machine or on a remote host over [SSH](../../GLOSSARY.md), keeps sessions alive across
disconnects, and supports Claude Code, Codex and many other agents. It
creates worktrees and starts and prompts agents through documented commands
and a socket API, and emits lifecycle events (`worktree.created`,
`worktree.removed`) that plugins can hook.

## Decision

Herdr is the primary workspace runtime Jig's runnable tooling targets. Every
part of Jig that touches a workspace runtime (the Herdr workspace tool, M12's
lifecycle mappings, the skills that supervise or read agent sessions) is built to work
in Herdr, on macOS and Linux, and is tested there; a gap in Herdr support
is fixed before the same gap in any other runtime.

The practices stay runtime-neutral: a module names no runtime in its
invariant and maps runtimes in its `mappings.md` as it maps CI providers.
Other runtimes, Conductor among them, keep working through the same
interfaces (a lifecycle hook point, a session runtime interface), and none is
presented as Jig's default.

## Alternatives considered

- **Name no target at all**: rejected; neutrality without a tested target
  leaves the maintainers' own runtime as the only one that works.
- **Conductor as the primary target**: rejected; it is a macOS desktop app,
  so tooling built for it runs on macOS only, and the launcher's Conductor
  provider read the app's private database, which is not a documented
  interface. The launcher supported it as a provider while the launcher
  existed (it lives on `main`).
- **Every runtime equally**: rejected for now; each provider and each hook
  point costs tests to keep working, and an order says which gap is closed
  first.

## Consequences

### Benefits

- One runtime that runs on Linux and on remote hosts is supported first, so
  the tooling is not bound to one desktop operating system.
- Documents written for teams adopting Jig name Herdr where they name a
  runtime, and show any other runtime as one option, not as how Jig is
  meant to be run.

### Costs

- Herdr's workspace tool (once also the launcher's Herdr provider, now on
  `main` only), and checks of the skills inside Herdr, are now ahead of other
  workspace work
  ([#1309](https://github.com/jig-harness/jig/issues/1309) and
  [#1310](https://github.com/jig-harness/jig/issues/1310)).
- Herdr's command line and event names become an interface Jig depends on,
  so a Herdr release that changes them is work for Jig.

## Extraction (decisions-become-checks)

Not yet checked by a gate. `reflect` records Herdr as the session's wrapper
when `HERDR_ENV` is set (`plugin/skills/reflect/__tests__/events.test.ts`).
The Herdr workspace tool carries its own tests (`tools/herdr/__tests__/`; the
launcher's Herdr provider and its tests left with the `hub-1.0` cutover), and the tool's README lists the Herdr commands and output it relies on.

## Amendments

### 2026-10-30 — the dispatcher targets Orca first (v1.1)

Touches the Decision section. The [dispatcher](../../GLOSSARY.md), which
starts the execution line's stages as agent sessions with nobody at the
keyboard, is built and tested for Orca first, through a session runtime
interface a Herdr implementation can join later
([ADR-0011](ADR-0011-the-dispatcher-targets-orca-first.md) gives the
reasons). Every other part of Jig that touches a workspace runtime (the
Herdr workspace tool, M12's lifecycle mappings, the tools that open, attach
to, steer, resume and remove a worktree with its agent) keeps Herdr as its
first target.
