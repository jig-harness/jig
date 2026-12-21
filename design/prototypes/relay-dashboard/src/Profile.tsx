import { useRef } from "react";
import {
  Building2,
  LogOut,
  X,
  UserRound,
  ChevronRight,
  KeyRound,
  ArrowRight,
} from "lucide-react";
import { Logo } from "./Logo";
import { ThemeSelector } from "./theme";
export type Provider = "Managed" | "GitHub" | "Organization";
export const id = "maya-chen";
export const name = id
  .split("-")
  .map((s) => s[0].toUpperCase() + s.slice(1))
  .join(" ");
export const initials = name
  .split(" ")
  .map((w) => w[0])
  .join("");
export function Profile({
  provider,
  end,
}: {
  provider: Provider;
  end: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const managed = provider === "Managed";
  return (
    <>
      <button
        type="button"
        className="viewer-btn"
        aria-label={`Profile for ${name}`}
        title={`${name} · Profile`}
        aria-haspopup="dialog"
        onClick={() => ref.current?.showModal()}
      >
        <span className="avatar">{initials}</span>
      </button>
      <dialog aria-label="Profile" className="viewer" ref={ref} closedby="any">
        <div className="viewer-inner">
          <header>
            <span className="avatar">{initials}</span>
            <div>
              <h2>{name}</h2>
              <small>@{id}</small>
            </div>
            <button
              type="button"
              aria-label="Close profile"
              onClick={() => ref.current?.close()}
            >
              <X size={18} />
            </button>
          </header>
          <a
            className="viewer-account"
            href="#account"
            onClickCapture={() => ref.current?.close()}
          >
            <UserRound size={17} />
            Account
            <ChevronRight size={17} />
          </a>
          <div className="viewer-theme">
            Appearance <ThemeSelector />
          </div>
          {managed ? (
            <p>To sign out, use your organization’s access gateway.</p>
          ) : (
            <button type="button" className="viewer-exit" onClick={end}>
              <LogOut size={17} />
              Sign out
            </button>
          )}
        </div>
      </dialog>
    </>
  );
}
export function SignIn({ start }: { start: (p: Provider) => void }) {
  return (
    <main className="signin">
      <section>
        <header>
          <Logo />
          <ThemeSelector />
        </header>
        <h1>Sign in to Jig</h1>
        <p>Access your work, decisions and dispatches.</p>
        <button type="button" onClick={() => start("GitHub")}>
          <KeyRound size={18} />
          Continue with GitHub
          <ArrowRight size={17} />
        </button>
        <button type="button" onClick={() => start("Organization")}>
          <Building2 size={18} />
          Use organization SSO
          <ArrowRight size={17} />
        </button>
        <footer>
          Offline demo · Both options open a sample session. No credentials are
          requested.
        </footer>
      </section>
    </main>
  );
}
