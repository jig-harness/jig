// Scope: the functions and operators that the Hub's statements use and
// PostgreSQL doesn't have.
//
// A value from a stored document is `jsonb` here: a number or a text that knows
// which of the two it is, as in SQLite. A true is 1, a false is 0, and an
// object or a list is a list with its text as the one member, so that it can
// still go into another document as what it is.
//
// A document that a statement builds is `bpchar`: the driver reads that as a
// text, and `json_quote` knows it from a text that needs quotes.
//
// SQLite turns a stored value into the type of a column to compare the two, and
// not for any other operand. So a column has another type here than a literal or
// a parameter: `text` and not `varchar`, `bigint` and not `integer` or `numeric`.

import type { TransactionSQL } from "bun";
import {
  ACTION_DESTINATION_PREFIX,
  CHAT_LINK_FAMILY,
  CHAT_LINK_OBJECT_PREFIX,
  REDACTED_RECEIPT_PREFIX,
} from "../chat-row-keys.ts";
import { HubStorageError } from "../connection.ts";

const compared = ["=", "<>", "<", "<=", ">", ">="] as const;
const TURNED = {
  "=": "=",
  "<>": "<>",
  "<": ">",
  "<=": ">=",
  ">": "<",
  ">=": "<=",
};
const NAMES = {
  "=": "eq",
  "<>": "ne",
  "<": "lt",
  "<=": "le",
  ">": "gt",
  ">=": "ge",
};

/** Both orders of one comparison between a stored value and another type. */
const comparison = (type: string, as: (sign: string) => string) =>
  compared
    .map((sign) => {
      const name = `hub_${NAMES[sign]}`;
      return `CREATE FUNCTION ${name}(a jsonb, b ${type}) RETURNS boolean IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN ${as(sign)};
CREATE FUNCTION ${name}(b ${type}, a jsonb) RETURNS boolean IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN ${as(TURNED[sign])};
CREATE OPERATOR ${sign} (FUNCTION=${name}, LEFTARG=jsonb, RIGHTARG=${type});
CREATE OPERATOR ${sign} (FUNCTION=${name}, LEFTARG=${type}, RIGHTARG=jsonb);`;
    })
    .join("\n");

/** What a value becomes that no column of whole numbers can hold: a number that
 * the Hub never stores (`requireSafeIntegers` in `schema.ts`). */
const NO_INTEGER = "(-9223372036854775807)";

/** Every number is less than every text. */
const isGreater = (sign: string) =>
  sign === ">" || sign === ">=" || sign === "<>";
const isLess = (sign: string) => sign === "<" || sign === "<=" || sign === "<>";

/** What the operators of a comparison between types do, for the planner. */
const comparisons = [
  // A whole number of 64 bits is a column's. SQLite turns a text that looks like
  // a number into one to compare it with a column.
  comparison("bigint", (sign) =>
    sign === "="
      ? // An index can answer this one.
        "hub_integer(a) = b"
      : `CASE WHEN hub_number(a) IS NOT NULL THEN hub_number(a) ${sign} b ELSE ${isGreater(sign)} END`,
  ),
  ...["integer", "numeric", "float8"].map((type) =>
    comparison(
      type,
      (sign) =>
        `CASE WHEN jsonb_typeof(a)='number' THEN a::numeric ${sign} b::numeric ELSE ${isGreater(sign)} END`,
    ),
  ),
  comparison("text", (sign) => `as_text(a) ${sign} b`),
  comparison(
    "varchar",
    (sign) =>
      `CASE WHEN jsonb_typeof(a)<>'number' THEN as_text(a) ${sign} b::text ELSE ${isLess(sign)} END`,
  ),
].join("\n");

const joined = ["text", "varchar", "bigint"]
  .map(
    (
      type,
    ) => `CREATE FUNCTION hub_join(a jsonb, b ${type}) RETURNS text IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN as_text(a) || b::text;
CREATE FUNCTION hub_join(a ${type}, b jsonb) RETURNS text IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN a::text || as_text(b);
CREATE OPERATOR || (FUNCTION=hub_join, LEFTARG=jsonb, RIGHTARG=${type});
CREATE OPERATOR || (FUNCTION=hub_join, LEFTARG=${type}, RIGHTARG=jsonb);`,
  )
  .join("\n");

const functions = String.raw`
CREATE FUNCTION as_text(a jsonb) RETURNS text IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN a ->> 0;
CREATE FUNCTION hub_number(a jsonb) RETURNS numeric IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql
RETURN CASE WHEN jsonb_typeof(a)='number' THEN a::numeric
  WHEN as_text(a) ~ '^\s*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?\s*$' THEN btrim(as_text(a),E' \t\n\v\f\r')::numeric END;
CREATE FUNCTION hub_integer(a jsonb) RETURNS bigint IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql
RETURN CASE WHEN hub_number(a) BETWEEN -9007199254740991 AND 9007199254740991 AND hub_number(a)=trunc(hub_number(a))
  THEN hub_number(a)::bigint ELSE ${NO_INTEGER} END;
CREATE FUNCTION hub_rank(a jsonb) RETURNS integer IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN CASE jsonb_typeof(a) WHEN 'number' THEN 0 ELSE 1 END;
CREATE FUNCTION hub_place(a jsonb) RETURNS jsonb IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN CASE jsonb_typeof(a) WHEN 'number' THEN a ELSE to_jsonb(as_text(a)) END;
CREATE FUNCTION hub_path(path text) RETURNS text[] IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql
RETURN (SELECT coalesce(array_agg(coalesce(m[1],m[2],replace(m[3],'#','')) ORDER BY n),'{}')
  FROM regexp_matches(path,'\."([^"]+)"|\.([^.\["]+)|\[(#?-?\d+)\]','g') WITH ORDINALITY AS r(m,n));
CREATE FUNCTION hub_json(body text) RETURNS bpchar IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql
RETURN regexp_replace(body::json::text,'("(?:[^"\\]|\\.)*")|\s+','\1','g')::bpchar;
CREATE FUNCTION hub_json(body jsonb) RETURNS bpchar IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN hub_json(as_text(body));
-- Without the rows that the schema's own triggers keep: no decision writes them.
CREATE FUNCTION total_changes() RETURNS bigint VOLATILE LANGUAGE sql
RETURN (SELECT coalesce(sum(n_tup_ins+n_tup_upd+n_tup_del),0)::bigint FROM pg_stat_xact_user_tables
  WHERE relname<>'head_change');
-- In plpgsql, because the server parses the document again for each use of a parameter.
CREATE FUNCTION hub_value(part json) RETURNS jsonb IMMUTABLE STRICT PARALLEL SAFE LANGUAGE plpgsql AS $$
DECLARE kind text := json_typeof(part);
BEGIN
  IF kind IN ('string','number') THEN RETURN part::jsonb; END IF;
  IF kind='null' THEN RETURN NULL; END IF;
  IF kind='boolean' THEN RETURN CASE part::text WHEN 'true' THEN '1'::jsonb ELSE '0'::jsonb END; END IF;
  RETURN jsonb_build_array(hub_json(part::text));
END $$;
CREATE FUNCTION json_extract(body text, path text) RETURNS jsonb IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql
RETURN hub_value(body::json #> hub_path(path));
CREATE FUNCTION json_extract(body jsonb, path text) RETURNS jsonb IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql
RETURN hub_value(as_text(body)::json #> hub_path(path));
CREATE FUNCTION json_extract(body json, path text) RETURNS jsonb IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql
RETURN hub_value(body #> hub_path(path));
-- A document that several values are read from.
CREATE FUNCTION hub_document(body text) RETURNS json IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN body::json;
-- The same value as text, for a comparison with a word.
CREATE FUNCTION hub_text(body text, path text) RETURNS text IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql
RETURN body::json #>> hub_path(path);
CREATE FUNCTION hub_text(body jsonb, path text) RETURNS text IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql
RETURN as_text(body)::json #>> hub_path(path);
CREATE FUNCTION hub_text(body json, path text) RETURNS text IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql
RETURN body #>> hub_path(path);
CREATE FUNCTION hub_part(body text, path varchar) RETURNS bpchar IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql
RETURN hub_json((body::json #> hub_path(path))::text);
CREATE OPERATOR -> (FUNCTION=hub_part, LEFTARG=text, RIGHTARG=varchar);
CREATE FUNCTION hub_type(part json) RETURNS text IMMUTABLE PARALLEL SAFE LANGUAGE sql
RETURN CASE json_typeof(part) WHEN 'string' THEN 'text' WHEN 'boolean' THEN part::text
  WHEN 'number' THEN CASE WHEN part::text ~ '[.eE]' THEN 'real' ELSE 'integer' END ELSE json_typeof(part) END;
CREATE FUNCTION json_type(body text, path text) RETURNS text IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql
RETURN hub_type(body::json #> hub_path(path));
CREATE FUNCTION json_type(body jsonb, path text) RETURNS text IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql
RETURN json_type(as_text(body),path);
CREATE FUNCTION json_type(body text) RETURNS text IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN json_type(body,'$');
CREATE FUNCTION json_array_length(body text) RETURNS bigint IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql
RETURN CASE json_typeof(body::json) WHEN 'array' THEN json_array_length(body::json) ELSE 0 END;
CREATE FUNCTION json_array_length(body jsonb) RETURNS bigint IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql
RETURN json_array_length(as_text(body));
CREATE FUNCTION json_valid(body text) RETURNS boolean IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN body IS JSON;
CREATE FUNCTION json_each(body text, path text DEFAULT '$', OUT key jsonb, OUT value jsonb, OUT type text)
  RETURNS SETOF record IMMUTABLE STRICT PARALLEL SAFE ROWS 25 LANGUAGE plpgsql AS $$
DECLARE found json := body::json #> hub_path(path);
BEGIN
  IF json_typeof(found)='array' THEN
    RETURN QUERY SELECT to_jsonb(n-1),hub_value(v),hub_type(v) FROM json_array_elements(found) WITH ORDINALITY AS e(v,n);
  ELSIF json_typeof(found)='object' THEN
    RETURN QUERY SELECT to_jsonb(k),hub_value(v),hub_type(v) FROM json_each(found) AS e(k,v);
  ELSIF found IS NOT NULL THEN
    RETURN QUERY SELECT NULL::jsonb,hub_value(found),hub_type(found);
  END IF;
END $$;
CREATE FUNCTION json_each(body jsonb, path text DEFAULT '$', OUT key jsonb, OUT value jsonb, OUT type text)
  RETURNS SETOF record IMMUTABLE STRICT PARALLEL SAFE ROWS 25 LANGUAGE sql AS $$ SELECT * FROM json_each(as_text(body),path) $$;
-- The members of a list as a column of that type is compared with them.
CREATE FUNCTION hub_values(body text) RETURNS jsonb[] IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql
RETURN (SELECT coalesce(array_agg(value),'{}') FROM json_each(body));
CREATE FUNCTION hub_texts(body text) RETURNS text[] IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql
RETURN (SELECT coalesce(array_agg(as_text(value)),'{}') FROM json_each(body) WHERE jsonb_typeof(value) IS DISTINCT FROM 'number');
CREATE FUNCTION hub_integers(body text) RETURNS bigint[] IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql
RETURN (SELECT coalesce(array_agg(hub_integer(value)),'{}') FROM json_each(body));
CREATE FUNCTION as_text(a text) RETURNS text IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN a;
CREATE FUNCTION as_text(a bigint) RETURNS text IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN a::text;
CREATE FUNCTION as_integer(a text) RETURNS bigint IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql
RETURN coalesce(substring(a from '^\s*([+-]?\d+)')::bigint,0);
CREATE FUNCTION as_integer(a bigint) RETURNS bigint IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN a;
CREATE FUNCTION as_integer(a boolean) RETURNS bigint IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN a::int::bigint;
CREATE FUNCTION as_integer(a jsonb) RETURNS bigint IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql
RETURN CASE jsonb_typeof(a) WHEN 'number' THEN trunc(a::numeric)::bigint ELSE as_integer(as_text(a)) END;
CREATE FUNCTION as_real(a jsonb) RETURNS float8 IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql
RETURN CASE jsonb_typeof(a) WHEN 'number' THEN a::float8 ELSE coalesce(substring(as_text(a) from '^\s*([+-]?\d+(?:\.\d+)?)')::float8,0) END;
CREATE FUNCTION as_real(a bigint) RETURNS float8 IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN a::float8;
CREATE FUNCTION typeof(a jsonb) RETURNS text IMMUTABLE PARALLEL SAFE LANGUAGE sql
RETURN CASE WHEN a IS NULL THEN 'null' WHEN jsonb_typeof(a)<>'number' THEN 'text' WHEN a::text ~ '[.eE]' THEN 'real' ELSE 'integer' END;
CREATE FUNCTION typeof(a bigint) RETURNS text IMMUTABLE PARALLEL SAFE LANGUAGE sql RETURN CASE WHEN a IS NULL THEN 'null' ELSE 'integer' END;
CREATE FUNCTION typeof(a text) RETURNS text IMMUTABLE PARALLEL SAFE LANGUAGE sql RETURN CASE WHEN a IS NULL THEN 'null' ELSE 'text' END;
CREATE FUNCTION instr(a text, b text) RETURNS integer IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN strpos(a,b);
CREATE FUNCTION max(a bigint, b bigint) RETURNS bigint IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN greatest(a,b);
CREATE FUNCTION min(a bigint, b bigint) RETURNS bigint IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN least(a,b);
CREATE FUNCTION lower(a jsonb) RETURNS text IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN lower(as_text(a));
CREATE FUNCTION length(a jsonb) RETURNS integer IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN length(as_text(a));
CREATE FUNCTION substr(a jsonb, b integer) RETURNS text IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN substr(as_text(a),b);
CREATE FUNCTION substr(a text, b integer, c bigint) RETURNS text IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN substr(a,b,c::integer);
CREATE FUNCTION substr(a text, b bigint) RETURNS text IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN substr(a,b::integer);
CREATE FUNCTION hub_greater(a jsonb, b jsonb) RETURNS jsonb IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql
RETURN CASE WHEN jsonb_typeof(a)=jsonb_typeof(b) THEN greatest(a,b) WHEN jsonb_typeof(a)<>'number' THEN a ELSE b END;
CREATE FUNCTION hub_less(a jsonb, b jsonb) RETURNS jsonb IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql
RETURN CASE WHEN jsonb_typeof(a)=jsonb_typeof(b) THEN least(a,b) WHEN jsonb_typeof(a)<>'number' THEN b ELSE a END;
CREATE AGGREGATE max(jsonb) (SFUNC=hub_greater, STYPE=jsonb);
CREATE AGGREGATE min(jsonb) (SFUNC=hub_less, STYPE=jsonb);
-- The character that stands for NUL (values.ts), as a document has it.
CREATE FUNCTION hub_escaped(quoted text) RETURNS text IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN replace(quoted,U&'\FDD0\FDD1','\ufdd0' || U&'\FDD1');
CREATE FUNCTION json_quote(a text) RETURNS text IMMUTABLE PARALLEL SAFE LANGUAGE sql RETURN CASE WHEN a IS NULL THEN 'null' ELSE hub_escaped(to_json(a)::text) END;
CREATE FUNCTION json_quote(a bigint) RETURNS text IMMUTABLE PARALLEL SAFE LANGUAGE sql RETURN coalesce(a::text,'null');
CREATE FUNCTION json_quote(a jsonb) RETURNS text IMMUTABLE PARALLEL SAFE LANGUAGE sql RETURN CASE jsonb_typeof(a) WHEN 'array' THEN a ->> 0 ELSE coalesce(hub_escaped(a::text),'null') END;
CREATE FUNCTION hub_list(items text[]) RETURNS bpchar IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN ('[' || array_to_string(items,',') || ']')::bpchar;
CREATE FUNCTION json_quote(a bpchar) RETURNS text IMMUTABLE PARALLEL SAFE LANGUAGE sql RETURN coalesce(a::text,'null');
CREATE FUNCTION json_quote(a boolean) RETURNS text IMMUTABLE PARALLEL SAFE LANGUAGE sql RETURN coalesce(a::int::text,'null');
CREATE FUNCTION hub_append(items text[], a bpchar) RETURNS text[] IMMUTABLE PARALLEL SAFE LANGUAGE sql RETURN items || json_quote(a);
CREATE AGGREGATE json_group_array(bpchar) (SFUNC=hub_append, STYPE=text[], FINALFUNC=hub_list, INITCOND='{}');
CREATE FUNCTION hub_array(items text[]) RETURNS bpchar IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN hub_list(items);
CREATE FUNCTION hub_object(pairs text[]) RETURNS bpchar IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql
RETURN ('{' || (SELECT coalesce(string_agg(to_json(pairs[n])::text || ':' || pairs[n+1],',' ORDER BY n),'') FROM generate_series(1,cardinality(pairs),2) AS n) || '}')::bpchar;
CREATE FUNCTION hub_change(body json, path text[], value text, may_add boolean, may_replace boolean) RETURNS json IMMUTABLE PARALLEL SAFE LANGUAGE plpgsql AS $$
DECLARE name text := path[1]; rest text[] := path[2:]; has boolean; parts text[];
BEGIN
  IF name IS NULL THEN RETURN CASE WHEN may_replace THEN value::json ELSE body END; END IF;
  IF json_typeof(body)<>'object' THEN RETURN body; END IF;
  SELECT coalesce(bool_or(k=name),false) INTO has FROM json_object_keys(body) AS k;
  IF NOT has AND (NOT may_add OR value IS NULL) THEN RETURN body; END IF;
  SELECT array_agg(to_json(k)::text || ':' || CASE WHEN k=name THEN hub_change(v,rest,value,may_add,may_replace)::text ELSE v::text END ORDER BY n) INTO parts
    FROM json_each(body) WITH ORDINALITY AS e(k,v,n) WHERE NOT (k=name AND value IS NULL AND cardinality(rest)=0);
  IF NOT has THEN
    parts := parts || (to_json(name)::text || ':' || CASE WHEN cardinality(rest)=0 THEN value ELSE hub_change('{}',rest,value,may_add,may_replace)::text END);
  END IF;
  RETURN ('{' || coalesce(array_to_string(parts,','),'') || '}')::json;
END $$;
CREATE FUNCTION hub_changes(body text, pairs text[], may_add boolean) RETURNS bpchar IMMUTABLE STRICT PARALLEL SAFE LANGUAGE plpgsql AS $$
DECLARE found json := body::json;
BEGIN
  FOR n IN 1..cardinality(pairs) BY 2 LOOP found := hub_change(found,hub_path(pairs[n]),pairs[n+1],may_add,true); END LOOP;
  RETURN found;
END $$;
CREATE FUNCTION json_set(body text, pairs text[]) RETURNS bpchar IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN hub_changes(body,pairs,true);
CREATE FUNCTION json_replace(body text, pairs text[]) RETURNS bpchar IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN hub_changes(body,pairs,false);
CREATE FUNCTION json_remove(body text, paths text[]) RETURNS bpchar IMMUTABLE STRICT PARALLEL SAFE LANGUAGE plpgsql AS $$
DECLARE found json := body::json; path text;
BEGIN
  FOREACH path IN ARRAY paths LOOP found := hub_change(found,hub_path(path),NULL,false,true); END LOOP;
  RETURN found;
END $$;
CREATE FUNCTION hub_add(a jsonb, b bigint) RETURNS jsonb IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN to_jsonb(a::numeric+b);
CREATE FUNCTION hub_add(a jsonb, b jsonb) RETURNS jsonb IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN to_jsonb(a::numeric+b::numeric);
CREATE FUNCTION hub_subtract(a jsonb, b bigint) RETURNS jsonb IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN to_jsonb(a::numeric-b);
CREATE FUNCTION hub_subtract(a bigint, b jsonb) RETURNS jsonb IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN to_jsonb(a-b::numeric);
CREATE FUNCTION hub_subtract(a jsonb, b jsonb) RETURNS jsonb IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN to_jsonb(a::numeric-b::numeric);
CREATE OPERATOR + (FUNCTION=hub_add, LEFTARG=jsonb, RIGHTARG=bigint);
CREATE OPERATOR + (FUNCTION=hub_add, LEFTARG=jsonb, RIGHTARG=jsonb);
CREATE OPERATOR - (FUNCTION=hub_subtract, LEFTARG=jsonb, RIGHTARG=bigint);
CREATE OPERATOR - (FUNCTION=hub_subtract, LEFTARG=bigint, RIGHTARG=jsonb);
CREATE OPERATOR - (FUNCTION=hub_subtract, LEFTARG=jsonb, RIGHTARG=jsonb);
CREATE FUNCTION hub_or(state bigint, a boolean) RETURNS bigint IMMUTABLE PARALLEL SAFE LANGUAGE sql RETURN greatest(state,a::int);
CREATE FUNCTION hub_and(state bigint, a boolean) RETURNS bigint IMMUTABLE PARALLEL SAFE LANGUAGE sql RETURN least(state,a::int);
CREATE FUNCTION max(a jsonb, b jsonb) RETURNS jsonb IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN hub_greater(to_jsonb(a),to_jsonb(b));
CREATE FUNCTION min(a jsonb, b jsonb) RETURNS jsonb IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN hub_less(to_jsonb(a),to_jsonb(b));
CREATE FUNCTION max(a jsonb, b bigint) RETURNS jsonb IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN hub_greater(to_jsonb(a),to_jsonb(b));
CREATE FUNCTION min(a jsonb, b bigint) RETURNS jsonb IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN hub_less(to_jsonb(a),to_jsonb(b));
CREATE FUNCTION max(a bigint, b jsonb) RETURNS jsonb IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN hub_greater(to_jsonb(a),to_jsonb(b));
CREATE FUNCTION min(a bigint, b jsonb) RETURNS jsonb IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN hub_less(to_jsonb(a),to_jsonb(b));
CREATE FUNCTION max(a bigint, b bigint, c bigint) RETURNS bigint IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN greatest(a,b,c);
CREATE FUNCTION max(a bigint, b bigint, c bigint, d bigint) RETURNS bigint IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN greatest(a,b,c,d);
CREATE FUNCTION json_extract(body text, a text, b text, c text) RETURNS text IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql
RETURN '[' || json_quote(json_extract(body,a)) || ',' || json_quote(json_extract(body,b)) || ',' || json_quote(json_extract(body,c)) || ']';
CREATE FUNCTION hub_like(a jsonb, b varchar) RETURNS boolean IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN as_text(a) ILIKE b;
CREATE FUNCTION hub_unlike(a jsonb, b varchar) RETURNS boolean IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql RETURN as_text(a) NOT ILIKE b;
CREATE OPERATOR ~~* (FUNCTION=hub_like, LEFTARG=jsonb, RIGHTARG=varchar);
CREATE OPERATOR !~~* (FUNCTION=hub_unlike, LEFTARG=jsonb, RIGHTARG=varchar);
CREATE FUNCTION hub_count(state bigint, a boolean) RETURNS bigint IMMUTABLE PARALLEL SAFE LANGUAGE sql RETURN CASE WHEN a IS NULL THEN state ELSE coalesce(state,0)+a::int END;
CREATE AGGREGATE hub_sum(boolean) (SFUNC=hub_count, STYPE=bigint);
CREATE FUNCTION hub_add(state bigint, a bigint) RETURNS bigint IMMUTABLE PARALLEL SAFE LANGUAGE sql RETURN CASE WHEN a IS NULL THEN state ELSE coalesce(state,0)+a END;
CREATE AGGREGATE hub_sum(bigint) (SFUNC=hub_add, STYPE=bigint);
CREATE FUNCTION hub_total(state numeric, a jsonb) RETURNS numeric IMMUTABLE PARALLEL SAFE LANGUAGE sql RETURN CASE WHEN a IS NULL THEN state ELSE coalesce(state,0)+coalesce(hub_number(a),0) END;
CREATE AGGREGATE hub_sum(jsonb) (SFUNC=hub_total, STYPE=numeric, FINALFUNC=to_jsonb);
CREATE AGGREGATE max(boolean) (SFUNC=hub_or, STYPE=bigint);
CREATE AGGREGATE min(boolean) (SFUNC=hub_and, STYPE=bigint);
CREATE FUNCTION hub_append(items text[], a text) RETURNS text[] IMMUTABLE PARALLEL SAFE LANGUAGE sql RETURN items || json_quote(a);
CREATE FUNCTION hub_append(items text[], a bigint) RETURNS text[] IMMUTABLE PARALLEL SAFE LANGUAGE sql RETURN items || json_quote(a);
CREATE FUNCTION hub_append(items text[], a jsonb) RETURNS text[] IMMUTABLE PARALLEL SAFE LANGUAGE sql RETURN items || json_quote(a);
CREATE AGGREGATE json_group_array(text) (SFUNC=hub_append, STYPE=text[], FINALFUNC=hub_list, INITCOND='{}');
CREATE AGGREGATE json_group_array(bigint) (SFUNC=hub_append, STYPE=text[], FINALFUNC=hub_list, INITCOND='{}');
CREATE AGGREGATE json_group_array(jsonb) (SFUNC=hub_append, STYPE=text[], FINALFUNC=hub_list, INITCOND='{}');
${joined}
${comparisons}
-- A row as a recovery entry has it. The row's number is not part of it.
CREATE FUNCTION hub_cells(own json) RETURNS text IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql
RETURN (SELECT '[' || string_agg(hub_escaped(value::text),',' ORDER BY n) || ']' FROM json_each(own) WITH ORDINALITY AS e(key,value,n) WHERE key<>'rowid');
-- What stays of chat rows whose contents moved out: see row-changes.ts.
CREATE FUNCTION chat_link_object(entity text) RETURNS text IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql
RETURN '${CHAT_LINK_OBJECT_PREFIX}sha256:' || encode(sha256(convert_to(entity,'UTF8')),'hex');
CREATE FUNCTION chat_receipt_image(receipt text) RETURNS text IMMUTABLE STRICT PARALLEL SAFE LANGUAGE plpgsql AS $$
DECLARE own text; body json; status text; rev json; digest json; number float8;
BEGIN
  -- An escape of what no text here can hold becomes another character. All that
  -- counts is which word the status is and whether the digest is empty.
  own := regexp_replace(receipt,'(?<!\\)((?:\\\\)*)\\u(?:0000|[dD][89a-fA-F][0-9a-fA-F]{2})','\1\\ufffd','g');
  IF own IS JSON OBJECT THEN body := own::json; END IF;
  IF json_typeof(body->'status')='string' THEN status := body->>'status'; END IF;
  rev := body->'evidenceRev'; digest := body->'evidenceDigest';
  IF status IS NULL OR status NOT IN ('done','refused') THEN RETURN '${REDACTED_RECEIPT_PREFIX}unreadable'; END IF;
  IF rev IS NULL AND digest IS NULL THEN RETURN '${REDACTED_RECEIPT_PREFIX}' || status; END IF;
  IF json_typeof(rev)='number' AND json_typeof(digest)='string' AND digest #>> '{}'<>'' THEN
    -- The nearest number that JavaScript has, if it is a safe whole one.
    IF pg_input_is_valid(rev::text,'float8') THEN number := rev::text::float8; END IF;
    IF number>0 AND number<=9007199254740991 AND number=trunc(number) THEN RETURN receipt; END IF;
  END IF;
  RETURN '${REDACTED_RECEIPT_PREFIX}unreadable';
END $$;
-- Records each row that a decision writes, for its recovery entry.
CREATE FUNCTION redo() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE old_row json; new_row json;
BEGIN
  IF TG_OP<>'DELETE' THEN new_row := row_to_json(NEW); END IF;
  IF TG_OP<>'INSERT' THEN
    IF TG_TABLE_NAME='event_record' THEN
      IF OLD.family='${CHAT_LINK_FAMILY}' AND NOT starts_with(OLD.entity,'${CHAT_LINK_OBJECT_PREFIX}') THEN
        OLD.entity := chat_link_object(OLD.entity); OLD.binding := NULL; OLD.body := NULL;
      END IF;
    ELSIF TG_TABLE_NAME='pending_delivery' THEN
      IF starts_with(OLD.destination,'${ACTION_DESTINATION_PREFIX}') THEN OLD.receipt := chat_receipt_image(OLD.receipt); END IF;
    END IF;
    old_row := row_to_json(OLD);
  END IF;
  INSERT INTO pg_temp.recovery_changes(table_name,before_row,after_row) VALUES (TG_TABLE_NAME,hub_cells(old_row),hub_cells(new_row));
  RETURN NULL;
END $$;
`;

const OWN = "Jig Hub ";
const mark =
  OWN + new Bun.CryptoHasher("sha256").update(functions).digest("hex");

/** The functions hold no data, so a Hub with others replaces them all. They
 * stand in a schema of their own, whose comment tells which ones they are. */
export const LIBRARY = "hub_functions";

async function markOf(tx: TransactionSQL): Promise<string | undefined> {
  const [found] = await tx.unsafe(
    `SELECT COALESCE(obj_description(oid,'pg_namespace'),'') AS mark
      FROM pg_namespace WHERE nspname='${LIBRARY}'`,
  );
  return found?.mark;
}

export const hasLibrary = async (tx: TransactionSQL): Promise<boolean> =>
  (await markOf(tx)) === mark;

/** Whether something that isn't the library's stands in its schema or uses it,
 * such as the check of a domain. It would go with the library. */
async function isUsed(tx: TransactionSQL): Promise<boolean> {
  const [other] = await tx.unsafe(`
    WITH space AS (SELECT oid FROM pg_namespace WHERE nspname='${LIBRARY}'),
    own(kind,id) AS (
      SELECT 'pg_namespace'::regclass::oid,oid FROM space
      UNION ALL SELECT 'pg_proc'::regclass::oid,oid FROM pg_proc WHERE pronamespace=(SELECT oid FROM space)
      UNION ALL SELECT 'pg_operator'::regclass::oid,oid FROM pg_operator WHERE oprnamespace=(SELECT oid FROM space)
      -- The triggers of the Hub's own tables: recordRows makes them again.
      UNION ALL SELECT 'pg_trigger'::regclass::oid,t.oid FROM pg_trigger AS t JOIN pg_class AS c ON c.oid=t.tgrelid
        WHERE c.relnamespace=current_schema()::regnamespace)
    SELECT 1 FROM pg_depend AS d JOIN own ON own.kind=d.refclassid AND own.id=d.refobjid
    WHERE NOT EXISTS (SELECT 1 FROM own AS o WHERE o.kind=d.classid AND o.id=d.objid) LIMIT 1`);
  return other !== undefined;
}

/** The caller has made sure that no other program has functions here. Says
 * whether it changed them. */
export async function installLibrary(tx: TransactionSQL): Promise<boolean> {
  const found = await markOf(tx);
  if (found === mark) return false;
  if (found !== undefined && !found.startsWith(OWN))
    throw new HubStorageError(
      "invalid-database",
      `foreign PostgreSQL database: ${LIBRARY} is not the Hub's`,
    );
  if (await isUsed(tx))
    throw new HubStorageError(
      "invalid-database",
      `foreign PostgreSQL database: another program uses ${LIBRARY}`,
    );
  const [{ path }] = await tx.unsafe(
    "SELECT current_setting('search_path') AS path",
  );
  await tx
    .unsafe(`DROP SCHEMA IF EXISTS ${LIBRARY} CASCADE;
CREATE SCHEMA ${LIBRARY};
COMMENT ON SCHEMA ${LIBRARY} IS '${mark}';
SET LOCAL search_path TO ${LIBRARY};
${functions}`)
    .simple();
  await tx`SELECT set_config('search_path',${path},true)`;
  return true;
}
