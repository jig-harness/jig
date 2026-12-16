/**
 * Upper-right Relay theme selector offering System, Light, and Dark modes.
 */
import { Monitor, Moon, Sun } from "lucide-react";
import { pickTheme, type Theme } from "./theme.ts";

const THEME_LABEL: Record<Theme, string> = {
  system: "System",
  light: "Light",
  dark: "Dark",
};

export function ThemeSelector({
  theme,
  setTheme,
}: {
  theme: Theme;
  setTheme: (theme: Theme) => void;
}) {
  const Icon = theme === "system" ? Monitor : theme === "dark" ? Moon : Sun;
  return (
    <label className="relayTheme" title={`Theme · ${THEME_LABEL[theme]}`}>
      <Icon size={18} aria-hidden="true" />
      <select
        aria-label="Theme"
        value={theme}
        onChange={(event) => setTheme(pickTheme(event.currentTarget.value))}
      >
        <option value="system">System</option>
        <option value="light">Light</option>
        <option value="dark">Dark</option>
      </select>
    </label>
  );
}
