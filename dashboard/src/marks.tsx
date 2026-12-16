/**
 * The small shapes the page repeats: the status mark, the strip and the
 * logo; the icons' containers are `icon-word.tsx`'s. No hooks, so the page a refused request gets can use them with no script.
 */
import type { ReactNode } from "react";
import { RelayLogo } from "./relay-logo.tsx";
import type { Role } from "./status.ts";

/** A role's key cap. The recorded word always stands beside it. */
export function Mark({ role }: { role: Role }) {
  return (
    <span className={`mk ${role.rc}`} aria-hidden="true">
      {role.glyph}
    </span>
  );
}

/**
 * The status strip: sticky on every viewport, carrying how fresh the page is,
 * the views, and the page's own tools. It holds no hooks; the live page passes
 * its interactive parts in.
 */
export function Strip({
  fresh,
  alarm,
  nav,
  tools,
}: {
  /** How fresh what the page shows is, in a few words. */
  fresh: ReactNode;
  alarm: boolean;
  nav?: ReactNode;
  tools?: ReactNode;
}) {
  return (
    <header className={alarm ? "relayBar strip alarm" : "relayBar strip"}>
      <div className="relayStrip stripIn">
        <div className="relayLogo brand">
          <RelayLogo />
          <span className="vh">Jig Dispatch</span>
        </div>
        {nav}
        <div className="tick" aria-live="polite">
          {fresh}
        </div>
        {tools === undefined ? null : (
          <div className="relayControls stripTools">{tools}</div>
        )}
      </div>
    </header>
  );
}

/** Freshness as plain words, for the page that runs no script. */
export function FreshWords({
  short,
  alarm,
}: {
  short: string;
  alarm: boolean;
}) {
  return (
    <span className={alarm ? "fresh late" : "fresh"}>
      <span className="dot" aria-hidden="true" />
      {short}
    </span>
  );
}
