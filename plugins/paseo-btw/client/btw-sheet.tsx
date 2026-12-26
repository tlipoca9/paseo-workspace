// Prioritize the answer and draft. Keep controls secondary on the host card with 8/16px gaps.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useComposer, useSettings, useSubscription, type PluginComposer } from "@getpaseo/plugin/client";
import { Alert, Badge, Button, Combobox, CopyButton, IconButton, Markdown, SegmentedControl, Select } from "@getpaseo/plugin/client/ui";
import { FloatingComposerPopover, useImeGuard } from "@paseo-ws/kit/client";
import { btwSettings, btwSubscribe, defaults, type Snapshot, type Tone, type Turn } from "../shared/contracts.ts";
import { quoted, type Controller, type Panel } from "./controller.ts";
import { SelectionBar } from "./selection-bar.tsx";
import { choices, useCatalog } from "./settings.tsx";

function Response({ turn }: { turn: Turn }) {
  return <article className="btw-turn">
    {turn.kind === "ask" && <strong>{turn.question}</strong>}
    {turn.answer && <Markdown>{turn.answer}</Markdown>}
    {turn.error && <Alert tone="error" title="Side session failed" description={turn.error} />}
    <div className="btw-row">
      {turn.model && <small>{[turn.model, turn.mode, turn.thinking].filter(Boolean).join(" · ")}</small>}
      {turn.status === "running" && <Badge tone="info" label={turn.activity || "Responding…"} />}
      {turn.status === "canceled" && <Badge label="Canceled" />}
      {turn.answer && <CopyButton text={turn.answer} size="sm" />}
    </div>
  </article>;
}

function Candidates({ turn, composer, original }: { turn: Turn; composer: PluginComposer; original: string }) {
  const [applied, setApplied] = useState<string>();
  const changed = composer.prompt !== (applied ?? original);
  return <>
    {changed && <Alert tone="warning" title="Draft changed. Copy a suggestion to keep your edits." />}
    {turn.candidates.map(({ prompt, title, rationale }, index) => <article className="btw-turn" key={index}>
      <strong>{title}</strong>
      <Markdown>{prompt}</Markdown>
      {rationale && <small>{rationale}</small>}
      <div className="btw-row">
        <Button size="sm" variant="secondary" disabled={changed || prompt === applied}
          onPress={() => { composer.setPrompt(prompt); setApplied(prompt); }}>Use draft</Button>
        <CopyButton size="sm" text={prompt} />
        {applied === prompt && <Button variant="ghost" size="sm" disabled={changed}
          onPress={() => { composer.setPrompt(original); setApplied(undefined); }}>Undo</Button>}
      </div>
    </article>)}
  </>;
}

function Sheet({ controller, view, composer }: { controller: Controller; view: Panel; composer: PluginComposer }) {
  const { agentId, channel, quote, draft } = view;
  const ask = channel === "ask";
  const [state, setState] = useState<Snapshot>();
  const stream = useSubscription(btwSubscribe, { agentId }, setState);
  const [original] = useState(composer.prompt);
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

  return <FloatingComposerPopover className="paseo-card btw-panel" onDismiss={controller.close}>
    <header className="btw-row">
      <strong>{ask ? "/btw" : draft?.trim() ? "Rewrite draft" : "Suggest next steps"}</strong>
      {ask && !!state?.turns.length && <IconButton size="sm" icon="Trash2" label="Clear side conversation"
        onPress={() => void controller.control("clear")} />}
      <IconButton size="sm" icon="X" label="Close" onPress={controller.close} />
    </header>
    {stream.status === "error" && <Alert tone="error" title={stream.error.message} />}
    {(view.error || error) && <Alert tone="error" title={view.error || error} />}
    <div className="btw-history" ref={history} role="log" aria-label="Side conversation" aria-live="polite">
      {ask ? state?.turns.map(turn => <Response key={turn.id} turn={turn} />) : last && <>
        <Response turn={last} />
        <Candidates key={last.id} turn={last} original={original} composer={composer} />
      </>}
    </div>
    {ask ? <>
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
    </> : <SegmentedControl<Tone> value={tone} size="sm" onValueChange={setTone} options={[
      { label: "Concise", value: "concise" }, { label: "Balanced", value: "balanced" },
      { label: "Detailed", value: "detailed" },
    ]} />}
    <div className="btw-row">
      <Combobox title="Model" icon="Cpu" value={models.find(item => item.id === selectedTarget) ?? null}
        search={async ({ query }) => models.filter(item => item.label.toLowerCase().includes(query.toLowerCase()))}
        onSelect={({ item }) => { setTarget(item.id); setThinking(""); setMode(""); }} />
      {ask && <Select title="Mode" icon="Shield" value={mode ?? values.defaultMode} options={options.modes}
        onValueChange={({ value }) => setMode(value)} />}
      <Select title="Thinking" icon="Brain" value={thinking ?? values.defaultThinking} options={options.thinking}
        onValueChange={({ value }) => setThinking(value)} />
      {busy ? <Button size="sm" variant="secondary" disabled={view.pending}
        onPress={() => void controller.control("cancel", last?.id)}>Stop</Button>
        : <Button size="sm" variant="primary" onPress={submit} disabled={ask && !text.trim()}>
          {ask ? "Ask" : "Regenerate"}
        </Button>}
    </div>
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
