type Check = { name: string; status?: string; state?: string };

function clip(name: string) {
  const spaced = Array.from(name, (char) => char.trim() || " ").join("");
  const flat = spaced.split(" ").filter(Boolean).join(" ");
  const chars = [...flat];
  return chars.length > 40 ? `${chars.slice(0, 39).join("")}…` : flat;
}

const pending = (check: Check) => (check.status ?? check.state) === "pending";

export function checkNote(list: readonly Check[] = [], state?: string | null) {
  const failed = list.filter((c) => (c.status ?? c.state)?.startsWith("fail"));
  if (!failed.length && (state !== "UNSTABLE" || list.some(pending)))
    return undefined;
  const count = failed.length || 1;
  const lead = `${count} non-required check${count === 1 ? "" : "s"} failed`;
  const names = failed.map(({ name }) => clip(name)).filter(Boolean);
  const first = names.slice(0, 3);
  if (names.length < count) first.push("name unknown");
  return [`${lead}: ${first.join(", ")}.`, `${lead}.`] as const;
}
