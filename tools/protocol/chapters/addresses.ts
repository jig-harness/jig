/** The chapter on the stations an address names, generated from `STATIONS`. */
import { STATIONS } from "../../../plugin/shared/address.ts";
import type { Chapter, DataValue, FieldSpec } from "../chapter.ts";
import { table } from "../markdown.ts";

const STATIONS_FILE = "plugin/shared/address.ts";
const KEY_TEXT = {
  item: "the tracker's item key",
  "pull-request": "the pull request's number",
  account: "the provider account's name in the local machine file",
  none: "none: the address names the repository alone",
} as const;

const values: DataValue[] = Object.entries(STATIONS).map(([name, value]) => ({
  kind: "station",
  name,
  key: value.key,
  meaning: value.meaning,
}));

const FIELDS: Readonly<Record<string, FieldSpec>> = {
  kind: {
    type: "string",
    nullable: false,
    required: true,
    identifies: true,
    description: "Always station.",
  },
  name: {
    type: "string",
    nullable: false,
    required: true,
    identifies: true,
    description: "The station as an address writes it before its @.",
  },
  key: {
    type: "string",
    nullable: false,
    required: true,
    identifies: false,
    description:
      "What the station's address key is: item for the tracker's item key, pull-request for a pull request's number, account for the local provider account name, none for a station whose address names the repository alone.",
  },
  meaning: {
    type: "string",
    nullable: false,
    required: true,
    identifies: false,
    description: "What holding the station means.",
  },
};

export const ADDRESSES: Chapter = {
  id: "addresses",
  title: "Addresses",
  summary:
    "The stations an address names on a piece of work and what each one's key is.",
  version: 1,
  status: "provisional",
  planItems: [
    { item: 36, epic: 539 },
    { item: 42, epic: 541 },
  ],
  module: "tools/protocol/chapters/addresses.ts",
  sections: [
    {
      source: `${STATIONS_FILE}#STATIONS`,
      render: () =>
        table(
          ["Station", "Its key", "Meaning"],
          values.map((value) => [
            `\`${value.name}\``,
            KEY_TEXT[value.key as keyof typeof KEY_TEXT],
            String(value.meaning),
          ]),
        ),
    },
  ],
  fields: FIELDS,
  values: () => values,
  takes: () =>
    Object.keys(STATIONS).map((name) => `${STATIONS_FILE}#STATIONS.${name}`),
  excluded: [],
};
