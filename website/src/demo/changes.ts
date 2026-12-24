// The invented changes of the demo's pull requests, by the number of the issue
// or pull request they belong to. The counts a row shows are counted here, so a
// row and its diff agree.

export interface FileChange {
  readonly path: string;
  readonly hunk: string;
}

const file = (path: string, at: string, ...lines: string[]): FileChange => ({
  path,
  hunk: [`@@ ${at} @@`, ...lines].join("\n"),
});

export const changes: Readonly<Record<number, readonly FileChange[]>> = {
  763: [
    file(
      "src/reminder-text.ts",
      "-12,5 +12,7 @@ export function reminderText",
      "   const starts = clock(workshop.startsAt);",
      '-  return workshop.title + " starts at " + starts + ".";',
      '+  const room = workshop.room ? " in " + workshop.room : "";',
      '+  return workshop.title + " starts at " + starts + room + ".";',
      " }",
    ),
    file(
      "src/workshop-lookup.ts",
      "-31,4 +31,5 @@ const fields",
      '   "title",',
      '   "startsAt",',
      '+  "room",',
      " ];",
    ),
    file(
      "tests/reminder-text.test.ts",
      "-20,3 +20,11 @@",
      '+test("names the room when the workshop has one", () => {',
      '+  const text = reminderText({ ...clay, room: "Studio 2" });',
      '+  expect(text).toBe("Clay basics starts at 18:00 in Studio 2.");',
      "+});",
      "+",
      '+test("leaves the room out when nobody has chosen one", () => {',
      '+  expect(reminderText(clay)).toBe("Clay basics starts at 18:00.");',
      "+});",
    ),
  ],
  894: [
    file(
      "src/pass-validity.ts",
      "-8,6 +8,8 @@ export function isValid",
      "-  return sameDay(pass.issuedAt, now);",
      "+  const ends = pass.workshopEndsAt + GRACE_MS;",
      "+  return pass.issuedAt <= now && now <= ends;",
      " }",
    ),
    file(
      "tests/pass-validity.test.ts",
      "-14,3 +14,8 @@",
      '+test("a pass for a late workshop outlives midnight", () => {',
      '+  const pass = passFor({ endsAt: at("00:30") });',
      '+  expect(isValid(pass, at("00:20"))).toBe(true);',
      "+});",
    ),
  ],
  735: [
    file(
      "src/template-archive.ts",
      "-0,0 +1,9 @@",
      "+/** Templates nobody has booked from for a year leave the picker. */",
      "+export function archivable(templates: Template[], now: number) {",
      "+  return templates.filter(",
      "+    ({ lastUsedAt }) => now - lastUsedAt > YEAR_MS,",
      "+  );",
      "+}",
    ),
    file(
      "src/template-picker.ts",
      "-22,4 +22,4 @@ export function choices",
      "-  return templates;",
      "+  return templates.filter(({ archivedAt }) => archivedAt === null);",
      " }",
    ),
  ],
  769: [
    file(
      "src/reminder-preview.ts",
      "-0,0 +1,8 @@",
      "+/** The reminder as its reader gets it, before anybody sends it. */",
      "+export function preview(workshop: Workshop, reader: Reader) {",
      "+  return {",
      "+    subject: subjectFor(workshop),",
      "+    body: reminderText(workshop, reader.language),",
      "+  };",
      "+}",
    ),
    file(
      "src/reminder-form.ts",
      "-40,3 +40,4 @@ export function actions",
      "   return [",
      '+    { name: "Preview", run: () => show(preview(workshop, me)) },',
      '     { name: "Send", run: () => send(workshop) },',
    ),
  ],
  908: [
    file(
      "src/desk-choice.ts",
      "-5,7 +5,8 @@ export function chosenDesk",
      "-  return desks[0];",
      "+  const last = settings.get(DESK_KEY);",
      "+  return desks.find(({ id }) => id === last) ?? desks[0];",
      " }",
    ),
    file(
      "src/check-in.ts",
      "-61,3 +61,4 @@ function pickDesk",
      "   render(desk);",
      "+  settings.set(DESK_KEY, desk.id);",
      " }",
    ),
  ],
  681: [
    file(
      "src/waiting-list-offer.ts",
      "-0,0 +1,8 @@",
      "+/** Keeps a freed spot for the first person who waits for it. */",
      "+export function offerSpot(spot: Spot, waiting: Person[]) {",
      "+  const [first] = waiting;",
      "+  if (!first) return release(spot);",
      "+  return reserve(spot, first, offerEnds(spot));",
      "+}",
    ),
  ],
  694: [
    file(
      "src/workshop-row.ts",
      "-17,4 +17,6 @@ export function row",
      "+  const left = workshop.places - workshop.booked;",
      "   return [",
      "     workshop.title,",
      '+    left > 0 ? left + " places left" : "Full",',
      "   ];",
    ),
  ],
  748: [
    file(
      "src/reminder-batch.ts",
      "-9,6 +9,7 @@ export function batch",
      "-  return bookings.map((booking) => [booking]);",
      "+  const groups = Map.groupBy(bookings, ({ sharedId, id }) => sharedId ?? id);",
      "+  return [...groups.values()];",
      " }",
    ),
    file(
      "tests/reminder-batch.test.ts",
      "-3,2 +3,6 @@",
      '+test("a shared booking gets one reminder", () => {',
      "+  expect(batch([clay, clayAgain])).toHaveLength(1);",
      "+});",
    ),
  ],
  754: [
    file(
      "src/news-preferences.ts",
      "-11,4 +11,5 @@ export function wantsNews",
      "+  if (person.newsPausedUntil > now) return false;",
      "   return person.news;",
      " }",
    ),
  ],
  710: [
    file(
      "src/slot-order.ts",
      "-6,5 +6,7 @@ export function suggest",
      "-  return free.slice(0, count);",
      "+  const runs = consecutive(free);",
      "+  const run = runs.find(({ length }) => length >= count);",
      "+  return (run ?? free).slice(0, count);",
      " }",
    ),
  ],
  772: [
    file(
      "src/receipt.ts",
      "-28,5 +28,6 @@ export function receiptsFor",
      "-  return booking.guests.map((guest) => receipt(guest));",
      "+  const lines = booking.guests.map((guest) => line(guest));",
      "+  return [receipt(booking.owner, lines)];",
      " }",
    ),
  ],
  879: [
    file(
      "src/check-in-sheet.css",
      "-14,3 +14,7 @@",
      "+.sheet.large-print {",
      "+  font-size: 18pt;",
      "+  line-height: 1.6;",
      "+}",
    ),
  ],
  883: [
    file(
      "src/check-in-sheet.ts",
      "-3,4 +3,4 @@ export function heading",
      '-  return "Check in";',
      "+  return words(language).checkIn;",
      " }",
    ),
  ],
  702: [
    file(
      "src/opening-hours.ts",
      "-19,3 +19,4 @@ export function upcoming",
      "   const days = hours.filter(({ date }) => date >= today);",
      "+  days.push(...holidays(nextMonth(today)));",
      "   return days;",
    ),
  ],
  757: [
    file(
      "src/reminder-footer.ts",
      "-2,3 +2,3 @@",
      '-export const footer = "See you soon.";',
      '+export const footer = "Can\'t come? Free your spot in the app.";',
    ),
  ],
};

/** Lines a change adds and removes. */
export function linesOf(files: readonly FileChange[]) {
  const lines = files.flatMap(({ hunk }) => hunk.split("\n").slice(1));
  return {
    additions: lines.filter((line) => line.startsWith("+")).length,
    deletions: lines.filter((line) => line.startsWith("-")).length,
  };
}
