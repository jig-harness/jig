import {
  Children,
  isValidElement,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { Check, ChevronDown } from "lucide-react";

type Props = {
  "aria-label": string;
  children: ReactNode;
  value: string;
  leading?: ReactNode;
  onChange: (event: { target: { value: string } }) => void;
};

export default function Picker({
  children,
  value,
  leading,
  onChange,
  "aria-label": label,
}: Props) {
  const options = Children.toArray(children).flatMap((o) => {
    if (!isValidElement<{ value?: string; children: string }>(o)) return [];
    return [
      { label: o.props.children, value: o.props.value ?? o.props.children },
    ];
  });
  const selected = Math.max(
    0,
    options.findIndex((item) => item.value === value),
  );
  const [active, setActive] = useState<number | null>(null);
  const expanded = active !== null;
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const keys = useRef({ text: "", time: 0 });

  useLayoutEffect(() => {
    if (!expanded) return;
    const menu = list.current;
    const anchor = button.current;
    if (!menu || !anchor) return;
    menu.showPopover();
    const position = () => {
      const r = anchor.getBoundingClientRect();
      const width = document.documentElement.clientWidth;
      const height = document.documentElement.clientHeight;
      if (r.bottom < 0 || r.top > height || !r.width) {
        setActive(null);
        return;
      }
      const spaceBelow = height - r.bottom - 14;
      const above =
        spaceBelow < menu.scrollHeight + 2 && r.top - 14 > spaceBelow;
      const available = above ? r.top - 14 : spaceBelow;
      menu.style.minWidth = Math.min(width - 16, Math.max(r.width, 194)) + "px";
      menu.style.maxHeight = Math.min(360, Math.max(available, 42)) + "px";
      menu.style.left =
        Math.max(8, Math.min(r.left, width - menu.offsetWidth - 8)) + "px";
      menu.style.top =
        (above ? r.top - menu.offsetHeight - 6 : r.bottom + 6) + "px";
    };
    const dismiss = (event: Event) => {
      if (
        !menu.contains(event.target as Node) &&
        !anchor.contains(event.target as Node)
      )
        setActive(null);
    };
    position();
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    document.addEventListener("pointerdown", dismiss, true);
    return () => {
      menu.hidePopover();
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
      document.removeEventListener("pointerdown", dismiss, true);
    };
  }, [expanded]);

  useLayoutEffect(() => {
    if (active === null) return;
    const menu = list.current;
    if (!menu) return;
    const option = menu.querySelector<HTMLElement>('[data-active="true"]');
    if (!option) return;
    const bottom = option.offsetTop + option.offsetHeight;
    if (bottom > menu.scrollTop + menu.clientHeight)
      menu.scrollTop = bottom - menu.clientHeight + 4;
    if (option.offsetTop < menu.scrollTop)
      menu.scrollTop = option.offsetTop - 4;
  }, [active]);

  function commit(i: number) {
    setActive(null);
    button.current?.focus({ preventScroll: true });
    const next = options[i]?.value;
    if (next !== undefined && next !== value)
      onChange({ target: { value: next } });
  }

  function typeahead(e: KeyboardEvent<HTMLButtonElement>, current: number) {
    const key = e.key.toLowerCase();
    const previous = keys.current;
    const text =
      e.timeStamp - previous.time < 700 && previous.text !== key
        ? previous.text + key
        : key;
    keys.current = { time: e.timeStamp, text };
    const start = text.length === 1 ? current + 1 : current;
    for (let i = 0; i < options.length; i++) {
      const index = (start + i) % options.length;
      if (options[index].label.toLowerCase().startsWith(text)) {
        setActive(index);
        break;
      }
    }
  }
  function navigate(key: string, current: number) {
    switch (key) {
      case "Home":
        return setActive(0);
      case "End":
        return setActive(options.length - 1);
      case "ArrowUp":
        return setActive(Math.max(0, current - 1));
      case "ArrowDown":
        return setActive(Math.min(options.length - 1, current + 1));
    }
  }
  function selectKey(e: KeyboardEvent<HTMLButtonElement>) {
    const current = active ?? selected;
    if (e.key === "Escape") {
      if (!expanded) return false;
      setActive(null);
    } else if (e.key === "Enter" || e.key === " ") {
      if (expanded) commit(current);
      else setActive(selected);
    } else if (e.key.length === 1) typeahead(e, current);
    else if (["Home", "End", "ArrowUp", "ArrowDown"].includes(e.key))
      navigate(e.key, current);
    else return false;
    return true;
  }
  function onKey(e: KeyboardEvent<HTMLButtonElement>) {
    if (e.key === "Tab") {
      setActive(null);
      return;
    }
    if (e.nativeEvent.isComposing || e.ctrlKey || e.metaKey || e.altKey) {
      if (expanded) e.stopPropagation();
      return;
    }
    if (!selectKey(e)) return;
    e.stopPropagation();
    e.preventDefault();
  }
  return (
    <>
      <button
        type="button"
        className="pick"
        ref={button}
        role="combobox"
        aria-label={label}
        aria-expanded={expanded}
        aria-controls={id}
        aria-activedescendant={expanded ? id + "-" + active : undefined}
        onClick={() => setActive(expanded ? null : selected)}
        onBlur={() => setActive(null)}
        onKeyDown={onKey}
      >
        {leading}
        <span>{options[selected]?.label}</span>
        <ChevronDown size={16} aria-hidden="true" />
      </button>
      <div
        className="pick-menu"
        ref={list}
        id={id}
        role="listbox"
        aria-label={label}
        popover="manual"
        onMouseDown={(e) => e.preventDefault()}
      >
        <div className="pick-heading" aria-hidden="true">
          {label}
        </div>
        {options.map((item, i) => (
          <button
            type="button"
            tabIndex={-1}
            key={item.value}
            role="option"
            aria-selected={value === item.value}
            id={id + "-" + i}
            data-active={active === i}
            onPointerMove={(e) => {
              if (e.pointerType === "mouse") setActive(i);
            }}
            onClick={() => commit(i)}
          >
            <span>{item.label}</span>
            {value === item.value && <Check size={17} aria-hidden="true" />}
          </button>
        ))}
      </div>
    </>
  );
}
