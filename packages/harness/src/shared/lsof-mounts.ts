/**
 * `lsof`'s warnings about mounts it cannot stat, and which of them say
 * nothing about a tree. `lsof` warns about every such mount, whatever it was
 * asked about, and exits 1 for it, so a reader has to tell a warning that
 * could hide a process in the tree from one that could not.
 */

const UNSTATTABLE_MOUNT =
  /^lsof: WARNING: can't stat\(\) \S+ file system (\/.*)$/;

/**
 * The lines that may follow a warning, in the order `lsof` prints them. The
 * second appears where the mount table supplies a device number, as lsof(8)
 * documents for macOS and the BSDs under "ALTERNATE DEVICE NUMBERS".
 */
const CONTINUATIONS = [
  /^Output information may be incomplete\.$/,
  /^assuming "dev=(?:0x)?[0-9a-f]+" from .+$/,
];

/** Whether `path` is `top` or under it. */
export function inside(path: string, top: string): boolean {
  return path === top || path.startsWith(top.endsWith("/") ? top : `${top}/`);
}

/** The mounts `lsof` warned about, and every line that is no such warning. */
export interface MountWarnings {
  mounts: string[];
  /** A warning whose mount name `lsof` printed escaped is here: it cannot be compared. */
  rest: string[];
}

/** Sort `lsof`'s standard error into its mount warnings and everything else. */
export function readMountWarnings(stderr: string): MountWarnings {
  const mounts: string[] = [];
  const rest: string[] = [];
  /** The first continuation the last warning may still be followed by. */
  let next = CONTINUATIONS.length;
  for (const line of stderr.split("\n").map((one) => one.replace(/\r$/, ""))) {
    if (line.trim() === "") continue;
    const continued = CONTINUATIONS.findIndex(
      (form, i) => i >= next && form.test(line.trim()),
    );
    if (continued >= 0) {
      next = continued + 1;
      continue;
    }
    const mount = UNSTATTABLE_MOUNT.exec(line)?.[1];
    if (mount === undefined || mount.includes("\\")) {
      rest.push(line);
      next = CONTINUATIONS.length;
    } else {
      mounts.push(mount);
      next = 0;
    }
  }
  return { mounts, rest };
}

/**
 * The first of `mounts` that holds the tree or lies inside it, so that a
 * warning about it could hide a process there. `paths` are the names the
 * tree goes by.
 */
export function relatedMount(
  mounts: readonly string[],
  paths: readonly string[],
): string | undefined {
  return mounts.find((mount) =>
    paths.some((path) => inside(path, mount) || inside(mount, path)),
  );
}

/**
 * Whether `lsof`'s standard error holds nothing but warnings about mounts it
 * could not stat that neither hold the tree nor lie inside it. `paths` are
 * the tree as given and as resolved.
 */
export function onlyUnrelatedMountWarnings(
  stderr: string,
  paths: readonly string[],
): boolean {
  const { mounts, rest } = readMountWarnings(stderr);
  return rest.length === 0 && relatedMount(mounts, paths) === undefined;
}
