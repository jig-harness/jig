/-
  Shared zero-dependency JSON serializer for the formal vector emitters.

  Every string is escaped completely: quotes, backslashes and every control
  character, so a scenario or control name containing a newline, tab or other
  control character still produces valid JSON.
-/
namespace JigFormal.Json

def jsonHex4 (n : Nat) : String :=
  let digits := Nat.toDigits 16 n
  String.ofList (List.replicate (4 - digits.length) '0' ++ digits)

def jsonEscape (s : String) : String :=
  let chars := s.toList.flatMap fun c =>
    match c with
    | '"' => ['\\', '"']
    | '\\' => ['\\', '\\']
    | '\n' => ['\\', 'n']
    | '\r' => ['\\', 'r']
    | '\t' => ['\\', 't']
    | '\x08' => ['\\', 'b']
    | '\x0c' => ['\\', 'f']
    -- Every remaining control character is escaped too: emitted bare, it
    -- makes the document invalid JSON for the replay harness.
    | _ =>
      if c.toNat < 0x20 || c.toNat == 0x7f then
        ("\\u" ++ jsonHex4 c.toNat).toList
      else [c]
  "\"" ++ String.ofList chars ++ "\""

def jsonBool (b : Bool) : String := if b then "true" else "false"
def jsonNat (n : Nat) : String := toString n
def jsonList (xs : List String) : String := "[" ++ String.intercalate ", " xs ++ "]"
def jsonObj (kvs : List (String × String)) : String :=
  "{" ++ String.intercalate ", " (kvs.map fun (k, v) => jsonEscape k ++ ": " ++ v) ++ "}"
def jsonOpt (f : α → String) : Option α → String
  | none => "null"
  | some x => f x

end JigFormal.Json
