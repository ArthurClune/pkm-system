// pattern: Imperative Shell
// Where the app mounts the assistant. The panel and its chat load on the
// first open, so that the entry chunk goes without them.
import type { ComponentType } from "react";
import { lazyLoader, useLazy, type Loader } from "../components/lazyComponent";
import { LoadFailure } from "../components/LoadFailure";

type Props = { open: boolean; onClose: () => void };

const loadPanel = lazyLoader<ComponentType<Props>>(
  () => import("./AssistantPanel").then((m) => m.AssistantPanel));

export function AssistantDock({ open, onClose, load = loadPanel }: Props & {
  load?: Loader<ComponentType<Props>>;
}) {
  const loaded = useLazy(load, !open);
  // The panel holds the chat, the draft and any running turn, so once
  // loaded it stays mounted while closed.
  if (loaded.status === "ok") {
    const Panel = loaded.value;
    return <Panel open={open} onClose={onClose} />;
  }
  if (!open) return null;
  return (
    <section
      className="assistant-panel"
      aria-label="Assistant"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <header className="assistant-header">
        <span className="assistant-title">Assistant</span>
        <button type="button" className="assistant-close"
                aria-label="Close assistant" onClick={onClose}>
          ×
        </button>
      </header>
      <div className="assistant-messages">
        {loaded.status === "error"
          ? (
            <p className="error upload-error" role="alert">
              <LoadFailure
                message={`Could not load the assistant: ${loaded.message}`}
                retry={loaded.retry} again={loaded.again} />
            </p>
          )
          : <p className="loading">Loading…</p>}
      </div>
    </section>
  );
}
