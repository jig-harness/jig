/**
 * Help: the keys, how to read the page, the words its panels use, every icon
 * with its word, and the legend, in one view a person opens when something is
 * unclear, so the other views stay lean.
 */
import { InContainer, SourceChip, StageChip } from "./icon-word.tsx";
import { ICON_SETS } from "./icons.ts";
import { KEYS } from "./keys.ts";
import { type FoldComponent, Legend } from "./legend.tsx";
import { SOURCE_LEGEND, STAGE_LEGEND, TERMS } from "./status.ts";

/** Every icon the page draws, set by set, each in its family's container with its word: the same map every view draws from. */
function IconsHelp() {
  return (
    <section className="panel" aria-labelledby="h-icons">
      <h2 id="h-icons">Icons</h2>
      <p className="sm mut helpText">
        Each icon stands for one word, which is always beside it or in its hint,
        and a family is told apart by its container as well as its icon. A word
        two sets share with the same meaning keeps one icon. The status marks
        keep their key caps: the legend lists them.
      </p>
      {ICON_SETS.map((set) => (
        <div className="iconSet" key={set.title}>
          <h3 className="helpHead">{set.title}</h3>
          <p className="sm mut">{set.where}</p>
          <ul className="iconList" data-container={set.container}>
            {Object.entries(set.members).map(([key, entry]) => (
              <li key={key}>
                <InContainer container={set.container} entry={entry} />
              </li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}

export function HelpView({ Fold }: { Fold: FoldComponent }) {
  return (
    <>
      <section className="panel pKeys" aria-labelledby="h-keys">
        <h2 id="h-keys" tabIndex={-1}>
          Keys
        </h2>
        <p className="sm mut">
          No key fires while you type in a field. j and k move one focus between
          the cards, so Tab still reaches every control.
        </p>
        <dl className="kv keyList">
          {KEYS.map((k) => (
            <div key={k.does} style={{ display: "contents" }}>
              <dt>
                {k.keys.map((key, i) => (
                  <span key={key}>
                    {i === 0 ? "" : " "}
                    <kbd>{key}</kbd>
                  </span>
                ))}
              </dt>
              <dd className="prose">{k.does}</dd>
            </div>
          ))}
        </dl>
      </section>
      <section className="panel" aria-labelledby="h-reading">
        <h2 id="h-reading">Reading this page</h2>
        <div className="prose helpText">
          <p>
            The dispatcher runs on a timer. Each run, a <b>tick</b>, reads every
            repository, starts what it may, and writes what it found. This page
            shows what the newest tick found: the words at the top say how long
            ago that was, and hovering or tapping them says when the next tick
            is due. When the timer stops or the server stops answering, they
            turn into a warning.
          </p>
          <p>
            Each view answers one question, and its tab carries its count.{" "}
            <b>Merge</b> lists the converged pull requests by the act they ask,
            and only its merge now lane is safe to merge; while it holds one,
            every other view says so at its top. <b>Needs you</b> lists what
            only a person can settle. <b>Running</b> shows each account and the
            sessions holding its slots. <b>Capacity</b> shows model
            configuration, quota headroom, dispatcher and worker slots, and
            recent consumption. <b>Queue</b> is what the next ticks will start,
            hold or report, in the dispatcher's order, which a computer can
            regroup by repository or source. <b>History</b> shows how the recent
            ticks ran, one row per tick with its slowest phase, and the outcome
            log: one row per ended launch with what its closing report
            concluded, filtered by time, repository, stage, account, class,
            reason, the report's cause and who wrote it. A row opens to all runs
            of its work. The filters are the page's address, so a view is a
            link.
          </p>
          <p>
            Words with a dotted underline, chips and the <b>?</b> beside a
            heading open a short explanation when hovered, tapped or focused.
          </p>
          <p>
            The page writes nothing to the host. To answer a parked decision,
            pick an option on its row (1 is always the recommended one), add a
            note or write an answer in your own words, copy the card's answers
            and paste them as one comment on the pull request; the next tick
            re-arms the drive once every decision is answered. Picks stay in
            this browser only and can be undone; a decision framed again drops
            them and says so. A pick that asks for authorization, or of an
            option that cannot be undone, copies on the second step.
          </p>
          <p>
            With a GitHub token pasted under <b>Send from here</b> on What needs
            you, a parked drive's card on github.com also has <b>Send</b>: once
            you pick an option, it posts each decision's answer from this
            browser straight to GitHub, as you, one comment per decision with
            the record <code>jig send</code> writes. Keep one token per GitHub
            account, each naming the repository owners it answers for: a card
            sends with the token for its repository's owner, and one token may
            answer for every owner no other names. The tokens stay in this
            browser and never reach the host. A guarded pick sends on the second
            step, as it copies. Send is offered only over HTTPS, from this
            machine's loopback.
          </p>
        </div>
      </section>
      <section className="panel" aria-labelledby="h-words">
        <h2 id="h-words">Words</h2>
        <h3 className="helpHead">On accounts and sessions</h3>
        <dl className="kv">
          {TERMS.map((t) => (
            <div key={t.word} style={{ display: "contents" }}>
              <dt className="m">{t.word}</dt>
              <dd className="prose">{t.meaning}</dd>
            </div>
          ))}
        </dl>
        <h3 className="helpHead">Stages</h3>
        <dl className="kv">
          {STAGE_LEGEND.map((s) => (
            <div key={s.name} style={{ display: "contents" }}>
              <dt>
                <StageChip stage={s.name} />
              </dt>
              <dd className="prose">{s.meaning}</dd>
            </div>
          ))}
        </dl>
        <h3 className="helpHead">Where a coming item came from</h3>
        <dl className="kv">
          {SOURCE_LEGEND.map((s) => (
            <div key={s.name} style={{ display: "contents" }}>
              <dt>
                <SourceChip source={s.name} />
              </dt>
              <dd className="prose">{s.meaning}</dd>
            </div>
          ))}
        </dl>
      </section>
      <IconsHelp />
      <Legend Fold={Fold} stages={false} />
    </>
  );
}
