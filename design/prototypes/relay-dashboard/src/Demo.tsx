import { FlaskConical } from "lucide-react";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  change,
  type Entry,
  labels,
  type Phase,
  pulls,
  type Scene,
  type Signal,
  scenes,
  start,
} from "./flow";
import Select from "./Picker";

function params() {
  return new URLSearchParams(location.hash.split("?")[1]);
}
function sample() {
  const raw = params().get("state");
  return raw && Object.hasOwn(scenes, raw) ? (raw as Scene) : "overview";
}
const Context = createContext({
  board: start("overview"),
  scene: "overview" as Scene,
  send: (_id: number, _event: Signal): void => undefined,
  reset: (): void => undefined,
});

export const useDemo = () => useContext(Context);
const steps: Partial<Record<Phase, [Signal, number]>> = {
  hub: ["dispatch", 2200],
  dispatch: ["check", 2400],
  checking: ["pass", 5500],
  unknown: ["github", 3500],
  enabled: ["clear", 7000],
  recheck: ["pass", 7000],
};
function Clock({ entry, id }: { entry: Entry; id: number }) {
  const { send } = useDemo();
  useEffect(() => {
    if (!entry.running || entry.dependency) return;
    const step = steps[entry.phase];
    if (!step) return;
    const [signal, delay] = step;
    const timer = setTimeout(() => send(id, signal), delay);
    return () => clearTimeout(timer);
  }, [entry, id]);
  return null;
}
export function Demo({ children }: { children: ReactNode }) {
  const [scene, setScene] = useState(sample);
  const [board, set] = useState(() => start(scene));
  const prior = useRef(board);
  const currentScene = useRef(scene);
  const [message, announce] = useState("");
  function reset() {
    set(start(scene));
    announce(scenes[scene]);
  }
  function send(id: number, event: Signal) {
    if (scene === "offline" || scene === "empty") return;
    set((b) => change(b, id, event));
  }
  useEffect(() => {
    function load() {
      if (!params().has("state")) return;
      const s = sample();
      if (s === currentScene.current) return;
      currentScene.current = s;
      setScene(s);
      set(start(s));
      announce(scenes[s]);
    }
    window.addEventListener("hashchange", load);
    return () => {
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
    <Context.Provider value={{ board, scene, send, reset }}>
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
  const { scene, send, board, reset } = useDemo();
  const checking = board[83].phase === "checking";
  const dependency =
    scene !== "offline" && board[90].phase === "enabled" && !board[90].running;
  const phase = board[83].phase;
  const paused =
    !board[83].running &&
    ["hub", "dispatch", "checking", "unknown"].includes(phase);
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
            const page = ["overview", "offline", "empty"].includes(s)
              ? "merge"
              : "merge/83";
            location.hash = `${page}?state=${s}`;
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
    </div>
  );
}
