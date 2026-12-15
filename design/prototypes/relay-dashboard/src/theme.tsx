import { Monitor, Moon, Sun } from "lucide-react";
import { useState, useLayoutEffect } from "react";
export function pickTheme(value: string | null) {
  return value === "light" || value === "dark" ? value : "system";
}
export function ThemeSelector() {
  const [choice, choose] = useState(() => {
    let saved = null;
    try {
      saved = localStorage.getItem("jig-theme");
    } catch {
      // A browser may restrict storage and history for local files. Keep the in-memory choice.
    }
    return pickTheme(
      new URLSearchParams(location.search).get("theme") || saved,
    );
  });
  useLayoutEffect(() => {
    const media = matchMedia("(prefers-color-scheme:dark)");
    const apply = () =>
      (document.documentElement.dataset.theme =
        choice === "system" ? (media.matches ? "dark" : "light") : choice);
    apply();
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [choice]);
  const Icon = choice === "system" ? Monitor : choice === "dark" ? Moon : Sun;
  return (
    <label className="app-theme" title={`Theme · ${choice}`}>
      <Icon size={19} />
      <select
        aria-label="Theme"
        value={choice}
        onChange={(e) => {
          choose(pickTheme(e.target.value));
          try {
            localStorage.setItem("jig-theme", e.target.value);
          } catch {
            // A browser may restrict storage and history for local files. Keep the in-memory choice.
          }
          try {
            const u = new URL(location.href);
            u.searchParams.delete("theme");
            history.replaceState(null, "", u.href);
          } catch {
            // A browser may restrict storage and history for local files. Keep the in-memory choice.
          }
        }}
      >
        <option value="system">System</option>
        <option value="light">Light</option>
        <option value="dark">Dark</option>
      </select>
    </label>
  );
}
