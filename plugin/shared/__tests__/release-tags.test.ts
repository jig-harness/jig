import { describe, expect, it } from "bun:test";
import {
  releaseTag,
  SHARED_RELEASE_LIMIT,
  sharedReleaseTags,
} from "../records/release-tags.ts";

describe("releaseTag", () => {
  it("accepts a safe reference prefix followed by a semantic version", () => {
    expect(releaseTag("releases/v1.2.3-rc.1+build.4")).toBe(true);
  });

  it("rejects a tag without a version suffix or with an unsafe prefix", () => {
    expect(releaseTag("releases/current")).toBe(false);
    expect(releaseTag("releases/+v1.2.3")).toBe(false);
  });
});

describe("sharedReleaseTags", () => {
  it("takes only a complete, valid, bounded list, without repeats", () => {
    expect(sharedReleaseTags(["v1.2.3", "v1.2.3", "v1.2.4"])).toEqual([
      "v1.2.3",
      "v1.2.4",
    ]);
    expect(sharedReleaseTags([])).toBeUndefined();
    expect(sharedReleaseTags(["v1.2.3", "main"])).toBeUndefined();
    expect(sharedReleaseTags("v1.2.3")).toBeUndefined();
    expect(
      sharedReleaseTags(
        Array.from({ length: SHARED_RELEASE_LIMIT + 1 }, (_, i) => `v1.0.${i}`),
      ),
    ).toBeUndefined();
  });
});
