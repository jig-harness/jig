import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import Queue, { queueSelectionIsVisible } from "./Queue";
import Work from "./Work";
import { items, route, visible } from "./model";
import { queueItems } from "./Queue";

test("the queue route offers only rows in the selected scope for keyboard navigation", () => {
  expect(route("#queue").page).toBe("queue");
  const queue = renderToStaticMarkup(<Queue scope="Cedar" />);
  expect(queue.match(/data-command-row/g)).toHaveLength(2);
  expect(queue).toContain("Resume contact imports");
  expect(queue).not.toContain("Unclaimed");
  expect(queue).not.toContain("Pine");
});

test("queue filter and preview state is separate for each dispatch scope", () => {
  const all = Queue({ scope: "All" });
  expect(Queue({ scope: "Cedar" }).key).not.toBe(all.key);
  expect(Queue({ scope: "All", view: route("#queue/483") }).key).toBe(all.key);
});

test("queue records are available to command destinations", () => {
  expect(queueItems.find(([issue]) => issue === 483)?.[6]).toBe(
    "Resume contact imports from the last successful batch",
  );
  expect(route("#queue/483")).toEqual({ page: "queue", selected: 483 });
});

test("queue navigation preserves controls unless they hide the selected record", () => {
  const filtered = queueItems.filter(([id]) => id === 483);
  expect(queueSelectionIsVisible(filtered, 483)).toBe(true);
  expect(queueSelectionIsVisible(filtered, 481)).toBe(false);
});

test("each visible Work row and its open detail include a sample activity report", () => {
  const page = renderToStaticMarkup(
    <Work
      items={items}
      scope="All"
      order={[]}
      open={0}
      status={() => undefined}
      setScope={() => undefined}
      setOrder={() => undefined}
      selected={79}
    />,
  );
  const rows = visible(items, "All");
  expect(page.match(/data-command-row/g)).toHaveLength(rows.length);
  for (const field of ["Last contact", "Model ", "Account ", "Active "]) {
    expect(
      page
        .split('class="wk-report"')
        .slice(1)
        .filter((part) => part.split("</div>")[0].includes(field)),
    ).toHaveLength(rows.length + 1);
  }
  expect(page).toContain("Build failed · 1h 16m ago");
});
