import { actions, type Controller, type SelectionInfo } from "./controller.ts";

export function SelectionBar({ info, controller }: { info: SelectionInfo; controller: Controller }) {
  const top = info.top >= 52 ? info.top - 48 : Math.min(window.innerHeight - 48, info.bottom + 8);
  const left = Math.max(88, Math.min(window.innerWidth - 88, info.center));
  return <div className="paseo-card btw-selection" role="group" aria-label="Selected text"
    style={{ top, left }} onMouseDown={event => event.preventDefault()}>
    {actions.map(action => <button key={action.id} type="button" className="paseo-btn"
      onClick={() => controller.fromSelection(info, action.id)}>{action[controller.language()]}</button>)}
  </div>;
}
