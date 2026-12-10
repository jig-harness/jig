---
release: patch
---

### Fixed

- A review drive can continue when a same-user process with an unreadable
  environment belongs to a container: a candidate whose own cgroup is
  readable and is not the pass's is no longer mistaken for a background task
  a pass left behind (a process inherits its cgroup at fork, and adoption
  does not move it) — once it also lives in a PID namespace below the scan's,
  the layer a container runtime creates for the processes it starts, and its
  live ancestry shows no process carrying the pass token or in the pass's
  process group. A helper the pass starts can move itself or its child into
  another cgroup, so the cgroup alone never rules a candidate out; a move
  cannot put a live process into another PID namespace. A live ancestor older
  than the pass, or a readable token-free ancestor outside the pass's process
  group and cgroup, rules a candidate out too. An unreadable environment is
  never proof by itself, and neither is a chain that ends at the init process,
  which can adopt a pass descendant whose parent exited, nor one that stops at
  the ancestry walk's depth bound.
