/** The browser's own device hints. This is a review safeguard, not a proof of
 * device identity. Unknown devices get the phone rules. */
export function computerBrowser(headers: Headers): boolean {
  const agent = headers.get("user-agent") ?? "";
  return (
    headers.get("sec-ch-ua-mobile") !== "?1" &&
    !/mobile|android|iphone|ipad|ipod|tablet/i.test(agent) &&
    /Windows NT|Macintosh|X11;.*Linux|CrOS/.test(agent) &&
    /Firefox\/|Chrome\/|Safari\//.test(agent)
  );
}
