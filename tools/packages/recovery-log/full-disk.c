// Loaded before the C library into a process whose disk is to be full. It
// refuses one write, flush, link or rename, or that one and all later ones, of
// the files whose path begins with a prefix. Reads and removals go on, as on such a disk.
// It can also fail one flush alone, as a disk does that meets a passing error.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <sys/uio.h>
#include <unistd.h>

static char prefix[4096];
static int refused_from;
static int stays_full;
static int seen;
static int only_flushes;

/** Count from one again. Refuse call `from`, or none when it is 0. */
void fill_disk(const char *path, int from, int stays) {
  snprintf(prefix, sizeof prefix, "%s", path);
  refused_from = from;
  stays_full = stays;
  only_flushes = 0;
  seen = 0;
}

/** Fail flush `at` of these files with EIO, or none when it is 0. */
void fail_flush(const char *path, int at) {
  fill_disk(path, at, 0);
  only_flushes = 1;
}

int disk_calls(void) { return seen; }

__attribute__((constructor)) static void from_environment(void) {
  const char *path = getenv("FULL_DISK_PREFIX");
  const char *from = getenv("FULL_DISK_FROM");
  if (path && from) fill_disk(path, atoi(from), 1);
}

static int refuses(const char *path, int flushes) {
  if (only_flushes && !flushes) return 0;
  if (!prefix[0] || strncmp(path, prefix, strlen(prefix))) return 0;
  int call = __atomic_add_fetch(&seen, 1, __ATOMIC_SEQ_CST);
  if (!refused_from || call < refused_from) return 0;
  if (call > refused_from && !stays_full) return 0;
  errno = only_flushes ? EIO : ENOSPC;
  return 1;
}

static int is_full(int file, int flushes) {
  if (!prefix[0]) return 0;
  char link[64], path[4096];
  snprintf(link, sizeof link, "/proc/self/fd/%d", file);
  ssize_t length = readlink(link, path, sizeof path - 1);
  if (length < 0) return 0;
  path[length] = 0;
  return refuses(path, flushes);
}

#define REPLACE(type, name, full, given, passed)                                     \
  type name given {                                                            \
    static type(*real) given;                                                  \
    if (!real) real = dlsym(RTLD_NEXT, #name);                                 \
    return full ? -1 : real passed;                                        \
  }

REPLACE(ssize_t, write, is_full(file, 0), (int file, const void *from, size_t size),
        (file, from, size))
REPLACE(ssize_t, writev, is_full(file, 0), (int file, const struct iovec *from, int count),
        (file, from, count))
REPLACE(ssize_t, pwrite64, is_full(file, 0),
        (int file, const void *from, size_t size, off64_t at),
        (file, from, size, at))
REPLACE(int, fsync, is_full(file, 1), (int file), (file))
REPLACE(int, fdatasync, is_full(file, 1), (int file), (file))
// A name can need a new block of its directory.
REPLACE(int, link, refuses(to, 0), (const char *from, const char *to), (from, to))
REPLACE(int, rename, refuses(to, 0), (const char *from, const char *to),
        (from, to))
