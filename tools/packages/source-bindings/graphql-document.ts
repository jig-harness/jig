// Scope: the part of GraphQL the fake GitHub needs. It parses one operation
// and holds it to the fake's schema before anything runs, the way GitHub
// does: a field or an argument the schema does not hold, a variable of
// another type, undeclared or unused, and a connection read without `first`
// are defects of the document, whatever the data is.
import { Defect } from "../../../plugin/shared/outcome.ts";

/** An argument's value: a variable's name, or a literal. */
export type Argument = { variable: string } | { literal: unknown };

export interface FieldSelection {
  kind: "field";
  alias: string;
  name: string;
  args: Record<string, Argument>;
  selection: Selection[] | null;
}

interface FragmentSelection {
  kind: "fragment";
  on: string;
  selection: Selection[];
}

export type Selection = FieldSelection | FragmentSelection;

export interface GraphQLDocument {
  operation: "query" | "mutation";
  name: string;
  /** Each declared variable's type, as written. */
  variables: Record<string, string>;
  selection: Selection[];
}

/** A field of the fake's schema: the type it returns (null for a scalar) and its arguments' types. */
interface SchemaField {
  type: string | null;
  args?: Record<string, string>;
}

export type Schema = Readonly<
  Record<string, Readonly<Record<string, SchemaField>>>
>;

/** A document GitHub would refuse before running it: a bug in the code under test. */
function documentDefect(problem: string): Defect {
  return new Defect(`the fake GitHub refuses the GraphQL document: ${problem}`);
}

const TOKEN =
  /[\s,]+|(\.\.\.|[{}()[\]:$!]|"(?:\\.|[^"\\\n])*"|-?\d+|[A-Za-z_]\w*)/gy;

function tokensOf(text: string): string[] {
  const tokens: string[] = [];
  let end = 0;
  for (const match of text.matchAll(TOKEN)) {
    if (match[1] !== undefined) tokens.push(match[1]);
    end = match.index + match[0].length;
  }
  if (end !== text.length)
    throw documentDefect(`it cannot be read at ${text.slice(end, end + 20)}`);
  return tokens;
}

const LITERALS: Readonly<Record<string, unknown>> = {
  true: true,
  false: false,
  null: null,
};

/** A recursive-descent reader over one document's tokens. */
class Reader {
  readonly #tokens: string[];
  #at = 0;

  constructor(text: string) {
    this.#tokens = tokensOf(text);
  }

  document(): GraphQLDocument {
    const operation = this.#next();
    if (operation !== "query" && operation !== "mutation")
      throw documentDefect("it does not name its operation");
    const name = this.#next();
    const variables = this.#peek("(") ? this.#declarations() : {};
    const selection = this.#selection();
    if (this.#at !== this.#tokens.length)
      throw documentDefect("it holds more than one operation");
    return { operation, name, variables, selection };
  }

  #next(): string {
    const token = this.#tokens[this.#at];
    if (token === undefined) throw documentDefect("it ends early");
    this.#at += 1;
    return token;
  }

  #peek(token: string): boolean {
    return this.#tokens[this.#at] === token;
  }

  #expect(token: string): void {
    const found = this.#next();
    if (found !== token)
      throw documentDefect(`it has ${found} where ${token} belongs`);
  }

  #declarations(): Record<string, string> {
    const variables: Record<string, string> = {};
    this.#expect("(");
    while (!this.#peek(")")) {
      this.#expect("$");
      const name = this.#next();
      this.#expect(":");
      const type = this.#next();
      const required = this.#peek("!");
      if (required) this.#expect("!");
      variables[name] = required ? `${type}!` : type;
    }
    this.#expect(")");
    return variables;
  }

  #selection(): Selection[] {
    const selection: Selection[] = [];
    this.#expect("{");
    while (!this.#peek("}"))
      selection.push(this.#peek("...") ? this.#fragment() : this.#field());
    this.#expect("}");
    if (selection.length === 0) throw documentDefect("a selection is empty");
    return selection;
  }

  #fragment(): FragmentSelection {
    this.#expect("...");
    this.#expect("on");
    return { kind: "fragment", on: this.#next(), selection: this.#selection() };
  }

  #field(): FieldSelection {
    const first = this.#next();
    const aliased = this.#peek(":");
    if (aliased) this.#expect(":");
    return {
      kind: "field",
      alias: first,
      name: aliased ? this.#next() : first,
      args: this.#peek("(") ? this.#arguments() : {},
      selection: this.#peek("{") ? this.#selection() : null,
    };
  }

  #arguments(): Record<string, Argument> {
    const args: Record<string, Argument> = {};
    this.#expect("(");
    while (!this.#peek(")")) {
      const name = this.#next();
      this.#expect(":");
      args[name] = this.#argument();
    }
    this.#expect(")");
    return args;
  }

  #argument(): Argument {
    const token = this.#next();
    if (token === "$") return { variable: this.#next() };
    if (Object.hasOwn(LITERALS, token)) return { literal: LITERALS[token] };
    if (!/^["\d-]/.test(token))
      throw documentDefect(`${token} is no argument this fake reads`);
    const literal: unknown = JSON.parse(token);
    return { literal };
  }
}

/** Holds one document to a schema, and notes each variable it uses. */
class Check {
  readonly #schema: Schema;
  readonly #document: GraphQLDocument;
  readonly #used = new Set<string>();

  constructor(schema: Schema, document: GraphQLDocument) {
    this.#schema = schema;
    this.#document = document;
  }

  run(): void {
    this.#selection(
      this.#document.operation === "query" ? "Query" : "Mutation",
      this.#document.selection,
    );
    const unused = Object.keys(this.#document.variables).find(
      (name) => !this.#used.has(name),
    );
    if (unused !== undefined)
      throw documentDefect(`$${unused} is declared but not used`);
  }

  #selection(type: string, selection: readonly Selection[]): void {
    for (const part of selection) {
      if (part.kind === "fragment") this.#selection(part.on, part.selection);
      else if (part.name !== "__typename") this.#field(type, part);
    }
  }

  #field(type: string, field: FieldSelection): void {
    const known = this.#schema[type]?.[field.name];
    if (known === undefined)
      throw documentDefect(`${type} has no field ${field.name}`);
    for (const [name, value] of Object.entries(field.args))
      this.#argument(`${type}.${field.name}`, name, value, known.args?.[name]);
    if (known.args?.first !== undefined && field.args.first === undefined)
      throw documentDefect(`${type}.${field.name} is read without first`);
    if ((known.type === null) !== (field.selection === null))
      throw documentDefect(
        `${type}.${field.name} ${known.type === null ? "has no fields to select" : "needs a selection"}`,
      );
    if (known.type !== null && field.selection !== null)
      this.#selection(known.type, field.selection);
  }

  #argument(
    field: string,
    name: string,
    value: Argument,
    type: string | undefined,
  ): void {
    if (type === undefined)
      throw documentDefect(`${field} takes no argument ${name}`);
    if ("literal" in value) return;
    const declared = this.#document.variables[value.variable];
    if (declared?.replace(/!$/, "") !== type)
      throw documentDefect(
        `$${value.variable} is ${declared ?? "not declared"} where ${field} takes ${type} for ${name}`,
      );
    this.#used.add(value.variable);
  }
}

/** Whether GitHub reads `value` as a `GitObjectID`. */
export const isGitObjectId = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{40}$/.test(value);

/** The scalar types whose values GitHub checks before it runs a document. */
const VALUES: Readonly<Record<string, (value: unknown) => boolean>> = {
  GitObjectID: isGitObjectId,
  String: (value) => typeof value === "string",
};

/** Whether `value` is one of `type`, as a document declares it. */
function fits(value: unknown, type: string): boolean {
  if (value === null || value === undefined) return !type.endsWith("!");
  return VALUES[type.replace(/!$/, "")]?.(value) ?? true;
}

/** `text` as one operation `schema` can answer, with a value of its type for every variable it requires. */
export function readDocument(
  text: string,
  schema: Schema,
  values: Record<string, unknown>,
): GraphQLDocument {
  const document = new Reader(text).document();
  new Check(schema, document).run();
  for (const [name, type] of Object.entries(document.variables))
    if (!fits(values[name], type))
      throw documentDefect(`the value of $${name} is no ${type}`);
  const undeclared = Object.keys(values).find(
    (name) => !Object.hasOwn(document.variables, name),
  );
  if (undeclared !== undefined)
    throw documentDefect(`a value is given for $${undeclared}, not declared`);
  return document;
}
