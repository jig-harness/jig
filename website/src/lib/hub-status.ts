/**
 * The documents say in their own words how far the hub is. A page shows
 * HubStatus.astro instead, which names the version, so it leaves the
 * document's paragraph out rather than saying it twice.
 */
export const isHubStatus = (paragraph: string): boolean =>
  paragraph.trimStart().startsWith("The hub runs Jig's own development");
