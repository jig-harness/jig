### Fixed

- Source-binding registries now require an explicit record before a tracker namespace proves unmanaged, refuse verified absence for a repository with forge transfer history, propagate each pass's stop signal and remaining deadline into adapter calls (stopping requests and child processes, with readback after an interrupted write), and the local Git adapter reports no protection because `receive.*` settings do not govern direct ref writes.
