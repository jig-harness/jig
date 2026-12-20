import Select from "./Picker";
import {
  createContext,
  useContext,
  useState,
  useEffect,
  useRef,
  type ReactNode,
} from "react";
import { FlaskConical } from "lucide-react";
import {
  change,
  labels,
  pulls,
  scenes,
  start,
  type Entry,
  type Scene,
  type Signal,
} from "./flow";

function params() {
  return new URLSearchParams(location.hash.split("?")[1]);
}
function sample() {
  const raw = params().get("state");
  return raw && Object.hasOwn(scenes, raw) ? (raw as Scene) : "overview";
}
const Context = createContext({
  version: "A",
  choose: (_v: string): void => undefined,
  board: start("overview"),
  scene: "overview" as Scene,
  phone: false,
  locked: false,
  send: (_id: number, _event: Signal): void => undefined,
  reset: (): void => undefined,
});

export const useDemo = () => useContext(Context);
function Clock({ entry, id }: { entry: Entry; id: number }) {
  const { send } = useDemo();
  useEffect(() => {
    if (!entry.running || entry.dependency) return;
    const signal =
      entry.phase === "checking"
        ? "pass"
        : entry.phase === "unknown"
          ? "github"
          : entry.phase === "enabled"
            ? "clear"
            : entry.phase === "recheck"
              ? "pass"
              : undefined;
    if (!signal) return;
    const timer = setTimeout(
      () => send(id, signal),
      signal === "github" ? 3500 : 7000,
    );
    return () => clearTimeout(timer);
  }, [entry, id]);
  return null;
}
export function Demo({ children }: { children: ReactNode }) {
  const [scene, setScene] = useState(sample);
  const [board, set] = useState(() => start(scene));
  const [version, choose] = useState(() =>
    params().get("phone") === "B" ? "B" : "A",
  );
  const [phone, resize] = useState(
    () => matchMedia("(max-width: 800px)").matches,
  );
  const prior = useRef(board);
  const currentScene = useRef(scene);
  const [message, announce] = useState("");
  const locked = phone && version === "A";
  function reset() {
    set(start(scene));
    announce(scenes[scene]);
  }
  function send(id: number, event: Signal) {
    if (
      scene === "offline" ||
      scene === "empty" ||
      (locked && ["request", "acknowledge", "enable", "lift"].includes(event))
    )
      return;
    set((b) => change(b, id, event));
  }
  useEffect(() => {
    const media = matchMedia("(max-width: 800px)");
    const update = () => resize(media.matches);
    function load() {
      if (!params().has("state")) return;
      const s = sample();
      if (s === currentScene.current) return;
      currentScene.current = s;
      setScene(s);
      set(start(s));
      if (params().has("phone"))
        choose(params().get("phone") === "B" ? "B" : "A");
      announce(scenes[s]);
    }
    media.addEventListener("change", update);
    window.addEventListener("hashchange", load);
    return () => {
      media.removeEventListener("change", update);
      window.removeEventListener("hashchange", load);
    };
  }, []);
  useEffect(() => {
    const states = pulls.filter(
      (r) => board[r.issue].phase !== prior.current[r.issue].phase,
    );
    prior.current = board;
    if (states.length)
      announce(
        states
          .map((r) => `${r.title}. ${labels[board[r.issue].phase]}`)
          .join(". "),
      );
  }, [board]);
  const offline = scene === "offline";
  return (
    <Context.Provider
      value={{ board, scene, send, phone, locked, version, choose, reset }}
    >
      <div className="sr-only" role="status">
        {message}
      </div>
      {pulls.map((r) => (
        <Clock key={r.issue} entry={board[r.issue]} id={r.issue} />
      ))}
      {offline && (
        <section className="merge-outage" role="alert">
          <strong>Can’t reach the Hub.</strong> Last update on 18 Dec 2026 at
          14:05 UTC. Merge controls are off.
        </section>
      )}
      {children}
    </Context.Provider>
  );
}
export function Picker() {
  const { scene, version, choose, phone, send, board, reset } = useDemo();
  const checking = board[83].phase === "checking";
  const dependency =
    scene !== "offline" && board[90].phase === "enabled" && !board[90].running;
  const phase = board[83].phase;
  const paused = !board[83].running && ["checking", "unknown"].includes(phase);
  return (
    <div className="merge-demo">
      <div className="merge-scenario">
        <FlaskConical size={14} /> Demo only
        <Select
          aria-label="Demo only · State"
          value={scene}
          onChange={(e) => {
            const s = e.target.value;
            if (s === "run") return send(83, "run");
            if (s === "approval") return send(90, "run");
            if (s === "fail" && checking) return send(83, "fail");
            if (s === scene) {
              reset();
              return;
            }
            location.hash =
              (["overview", "offline", "empty"].includes(s)
                ? "merge"
                : "merge/83") +
              "?state=" +
              s +
              (phone ? `&phone=${version}` : "");
          }}
        >
          {paused && <option value="run">Run demo</option>}
          {checking && <option value="fail">Fail check on #201</option>}
          {dependency && <option value="approval">Approve #412</option>}
          {Object.entries(scenes).map(([v, name]) => (
            <option key={v} value={v}>
              {name}
            </option>
          ))}
        </Select>
      </div>
      {phone && (
        <Select
          aria-label="Demo only · Phone version"
          value={version}
          onChange={(e) => {
            choose(e.target.value);
            const u = new URL(location.href);
            const q = params();
            q.set("phone", e.target.value);
            u.hash = `${location.hash.split("?")[0]}?${q}`;
            history.replaceState(null, "", u);
          }}
        >
          <option value="A">Phone A</option>
          <option value="B">Phone B</option>
        </Select>
      )}
    </div>
  );
}
