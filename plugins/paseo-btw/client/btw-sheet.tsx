// Prioritize the answer and draft. Keep controls secondary in a 3-tier surface hierarchy.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useComposer, useSettings, useSubscription, type PluginComposer } from "@getpaseo/plugin/client";
import { Alert, Badge, Button, Combobox, CopyButton, Icon, IconButton, Markdown, SegmentedControl, Select } from "@getpaseo/plugin/client/ui";
import { FloatingComposerPopover, useImeGuard } from "@paseo-ws/kit/client";
import { btwSettings, btwSubscribe, defaults, type Snapshot, type Tone, type Turn } from "../shared/contracts.ts";
import { quoted, resolveDraftBaseline, type Controller, type Panel } from "./controller.ts";
import { SelectionBar } from "./selection-bar.tsx";
import { choices, useCatalog } from "./settings.tsx";

function turnMeta(turn?: Turn): string {
  if (!turn) return "";
  return [turn.model, turn.mode, turn.thinking].filter(Boolean).join(" · ");
}

function AskTurn({ turn }: { turn: Turn }) {
  const meta = turnMeta(turn);
  return <article className="btw-card">
    <div className="btw-ask-q">{turn.question}</div>
    {turn.answer && (
      <div className="btw-card-body btw-markdown">
        <Markdown>{turn.answer}</Markdown>
      </div>
    )}
    {turn.error && (
      <div className="btw-card-pad">
        <Alert tone="error" title="Side session failed" description={turn.error} />
      </div>
    )}
    <div className="btw-card-foot">
      <div className="btw-card-meta">
        {turn.status === "running" && <Badge tone="info" size="xs" label={turn.activity || "Responding…"} />}
        {turn.status === "canceled" && <Badge size="xs" label="Canceled" />}
        {meta && <span className="btw-meta-text">{meta}</span>}
      </div>
      {turn.answer && <CopyButton text={turn.answer} size="sm" />}
    </div>
  </article>;
}

function Candidates({ turn, composer, original }: { turn: Turn; composer: PluginComposer; original: string }) {
  const [applied, setApplied] = useState<string>();
  const changed = composer.prompt !== (applied ?? original);
  const multi = turn.candidates.length > 1;
  return <>
    {changed && <Alert tone="warning" title="Draft changed. Copy a suggestion to keep your edits." />}
    {turn.candidates.map(({ prompt, title, rationale }, index) => {
      const isApplied = applied === prompt && !changed;
      const showTitle = multi || (title.trim() && title.trim().toLowerCase() !== "rewrite");
      return <article className="btw-card" key={index}>
        {showTitle && (
          <div className="btw-card-head">
            <span className="btw-card-title">{title}</span>
          </div>
        )}
        <div className="btw-card-body btw-markdown">
          <Markdown>{prompt}</Markdown>
        </div>
        {rationale && <div className="btw-rationale">{rationale}</div>}
        <div className="btw-card-foot">
          <div className="btw-card-meta">
            {isApplied && (
              <span className="btw-applied-tag">
                <Icon name="Check" size={12} />
                <span>Applied</span>
              </span>
            )}
          </div>
          <div className="btw-card-actions">
            <CopyButton size="sm" text={prompt} />
            {isApplied ? (
              <Button
                variant="secondary"
                size="sm"
                onPress={() => {
                  composer.setPrompt(original);
                  setApplied(undefined);
                }}
              >
                Undo
              </Button>
            ) : (
              <Button
                size="sm"
                variant="primary"
                disabled={changed}
                onPress={() => {
                  composer.setPrompt(prompt);
                  setApplied(prompt);
                }}
              >
                Use draft
              </Button>
            )}
          </div>
        </div>
      </article>;
    })}
  </>;
}

function Sheet({ controller, view, composer }: { controller: Controller; view: Panel; composer: PluginComposer }) {
  const { agentId, channel, quote, draft } = view;
  const ask = channel === "ask";
  const [state, setState] = useState<Snapshot>();
  const stream = useSubscription(btwSubscribe, { agentId }, setState);
  const [original, setOriginal] = useState(composer.prompt);
  const baseline = resolveDraftBaseline(original, composer.prompt, draft);
  if (baseline !== original) setOriginal(baseline);
  const [text, setText] = useState("");
  const [tone, setTone] = useState<Tone>("balanced");
  const [target, setTarget] = useState<string>();
  const [mode, setMode] = useState(view.mode);
  const [thinking, setThinking] = useState<string>();
  const settings = useSettings(btwSettings);
  const values = settings.status === "ready" ? settings.values : defaults;
  const { catalog, error } = useCatalog();
  const selectedTarget = target ?? values.defaultTarget;
  const options = choices(catalog, selectedTarget, composer.agent);
  const models = options.targets.map(item => ({ id: item.value, label: item.label }));
  const ime = useImeGuard<HTMLTextAreaElement>();
  const last = ask ? state?.turns.at(-1) : state?.assist?.id === view.turnId ? state?.assist : undefined;
  const hasCandidates = !ask && Boolean(last?.candidates.length);
  const busy = view.pending || last?.status === "running" || (!ask && !!view.turnId && !last && stream.status === "connecting");
  const history = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (history.current) history.current.scrollTop = history.current.scrollHeight;
  }, [last?.answer, last?.id]);

  function submit() {
    if (busy) return;
    const common = { agentId, target, thinkingOptionId: thinking };
    if (ask) {
      if (!text.trim()) return;
      const question = quote ? quoted(quote) + "\n\n" + text.trim() : text.trim();
      void controller.send({ ...common, kind: "ask", question, mode }).then(ok => {
        if (ok) setText(current => current === text ? "" : current);
      });
    } else {
      void controller.send(draft?.trim() ? { ...common, kind: "optimize", draft, tone }
        : { ...common, kind: "suggest", tone });
    }
  }

  const headerMeta = !ask ? turnMeta(last) : "";
  const showAssistStatus = !ask && last && (!last.candidates.length || last.status !== "done" || !!last.error);

  return <FloatingComposerPopover className="paseo-card btw-panel" onDismiss={controller.close}>
    <header className="btw-head">
      <div className="btw-head-title">
        <strong>{ask ? "/btw" : draft?.trim() ? "Rewrite draft" : "Suggest next steps"}</strong>
        {headerMeta && <span className="btw-meta-text">{headerMeta}</span>}
      </div>
      <div className="btw-head-actions">
        {!ask && (
          <div className="btw-seg-wrap">
            <SegmentedControl<Tone> value={tone} size="sm" onValueChange={setTone} options={[
              { label: "Concise", value: "concise" }, { label: "Balanced", value: "balanced" },
              { label: "Detailed", value: "detailed" },
            ]} />
          </div>
        )}
        {ask && !!state?.turns.length && <IconButton size="sm" icon="Trash2" label="Clear side conversation"
          onPress={() => void controller.control("clear")} />}
        <IconButton size="sm" icon="X" label="Close" onPress={controller.close} />
      </div>
    </header>
    {(stream.status === "error" || view.error || error) && (
      <div className="btw-alerts">
        {stream.status === "error" && <Alert tone="error" title={stream.error.message} />}
        {(view.error || error) && <Alert tone="error" title={view.error || error} />}
      </div>
    )}
    <div className="btw-history" ref={history} role="log" aria-label="Side conversation" aria-live="polite">
      {ask ? state?.turns.map(turn => <AskTurn key={turn.id} turn={turn} />) : last && <>
        {showAssistStatus && (
          <div className="btw-status-card">
            {last.status === "running" && <Badge tone="info" label={last.activity || "Generating…"} />}
            {last.status === "canceled" && <Badge label="Canceled" />}
            {last.error && <Alert tone="error" title="Side session failed" description={last.error} />}
            {!last.candidates.length && last.answer && (
              <div className="btw-markdown"><Markdown>{last.answer}</Markdown></div>
            )}
          </div>
        )}
        {last.candidates.length > 0 && (
          <Candidates key={last.id} turn={last} original={original} composer={composer} />
        )}
      </>}
    </div>
    {ask && (
      <div className="btw-ask-compose">
        {quote && <blockquote>{quote}</blockquote>}
        <textarea className="paseo-input" rows={2} autoFocus aria-label="Side question" maxLength={16000}
          placeholder="Ask a side question…" value={text} {...ime.compositionProps}
          onChange={event => setText(event.target.value)}
          onKeyDown={event => {
            if (event.key === "Enter" && !event.shiftKey && !ime.isImeEvent(event)) {
              event.preventDefault();
              submit();
            }
          }} />
      </div>
    )}
    <footer className="btw-foot">
      <div className="btw-foot-controls">
        <Combobox title="Model" icon="Cpu" value={models.find(item => item.id === selectedTarget) ?? null}
          search={async ({ query }) => models.filter(item => item.label.toLowerCase().includes(query.toLowerCase()))}
          onSelect={({ item }) => { setTarget(item.id); setThinking(""); setMode(""); }} />
        {ask && <Select title="Mode" icon="Shield" value={mode ?? values.defaultMode} options={options.modes}
          onValueChange={({ value }) => setMode(value)} />}
        <Select title="Thinking" icon="Brain" value={thinking ?? values.defaultThinking} options={options.thinking}
          onValueChange={({ value }) => setThinking(value)} />
      </div>
      <div className="btw-foot-primary">
        {busy ? <Button size="sm" variant="secondary" disabled={view.pending}
          onPress={() => void controller.control("cancel", last?.id)}>Stop</Button>
          : <Button
              size="sm"
              variant={hasCandidates ? "secondary" : "primary"}
              icon={!ask && hasCandidates ? "RefreshCw" : undefined}
              onPress={submit}
              disabled={ask && !text.trim()}
            >
              {ask ? "Ask" : hasCandidates ? "Regenerate" : "Generate"}
            </Button>}
      </div>
    </footer>
  </FloatingComposerPopover>;
}

export function ComposerControl({ controller }: { controller: Controller }) {
  const composer = useComposer();
  const [anchor, setAnchor] = useState<HTMLSpanElement | null>(null);
  const view = useSyncExternalStore(controller.panel.subscribe, controller.panel.getSnapshot);
  const info = useSyncExternalStore(controller.selection.subscribe, controller.selection.getSnapshot);
  const [error, setError] = useState("");
  if (composer.context !== "agent" || typeof document === "undefined") return null;
  const active = () => controller.agentFor(anchor, composer);
  const agentId = view || info ? active() : undefined;
  return <>
    <span hidden ref={setAnchor} />
    <IconButton label={composer.prompt.trim() ? "Rewrite draft" : "Suggest next steps"} icon="WandSparkles"
      size="sm" active={!!view && view.agentId === agentId} onPress={() => {
        const id = active();
        if (!id) return setError("Select an agent chat first");
        setError("");
        controller.assist(id, composer.prompt);
      }} />
    {error && <Alert tone="error" title={error} />}
    {info && info.agentId === agentId && <SelectionBar info={info} controller={controller} />}
    {view && view.agentId === agentId &&
      <Sheet key={view.revision} view={view} controller={controller} composer={composer} />}
  </>;
}
