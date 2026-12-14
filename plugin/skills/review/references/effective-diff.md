# The review's effective diff — what setup writes and a lens reads

Read this before setup writes the diff, and before a lens concludes on
one: the review reads a bounded diff, and every file the bound leaves out
stays reviewable through the complete diff beside it. `<skill-dir>` stands
for the directory holding this skill's `SKILL.md`, and `<session>` for the
setup's session folder.

## The effective file list

One list is stored outside both trees, separated by null bytes. Git
supplies null-byte-delimited output; no shell splits or unquotes it. The
helper deduplicates it and rejects line breaks because a configured
validation plan receives one path per line. Deleted paths remain in the
list for classification and catalog routing; content checks skip files that
no longer exist. Every later step reads this same list.

## The effective diff

Beside the list, setup writes the effective diff: the tracked paths
against the merge base, then each untracked file, and under `--files` each
named file, against nothing (so all its lines count as added). Every
setting that could change what the diff or the list shows is fixed on the
command line: no colour, external diff or textconv, no rename detection,
paths from the root with the `a/` and `b/` prefixes, submodules never
ignored and written as one-line commit moves, and attributes read from the
merge base (`--attr-source`), so neither the caller's configuration nor a
clean filter the change assigns in its own attributes file can hide an
edit.

`--attr-source` needs git 2.41 or later: setup checks the version first
and stops, naming that requirement, on an older git. Each git call runs
alone and its exit status is checked; any failure discards the diff and
stops the review.

## What is bounded, and the complete diff

A lockfile, bundle or generated output is left out of the effective diff,
and a file whose patch would pass the byte cap is represented by a stat
line. Both are named in a `# ` footer after the last patch; a footer that
stops at a count names the file listing every omitted path.

The complete diff is written beside the effective one, holding every
touched path's patch. Each brief names its path and requires its lens to
enumerate every omitted file, from the footer or that list, and read its
patch there before it concludes, rather than reviewing the change as if it
had none.

Selecting lenses reads the complete diff, so a line trigger on a path the
effective diff leaves out still runs its lens.
