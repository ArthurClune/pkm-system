// pattern: Imperative Shell
// What a part of the app that did not load shows: why, a Retry, and once a
// retry has failed too, a reload of the page. The app never reloads by
// itself here, because only the reader knows what they have not sent.
import { useRef, useState, type ReactNode } from "react";
import { reloadPage } from "../cleanReload";

export function LoadFailure({ message, retry, again }: {
  message: ReactNode; retry: () => void; again: boolean;
}) {
  const [press, setPress] = useState<"none" | "waiting" | "no answer">("none");
  const button = useRef<HTMLButtonElement>(null);
  const reload = () => {
    if (press === "waiting") return;
    setPress("waiting");
    // Off the page, this has no button, and its press is no longer wanted.
    void reloadPage(() => button.current !== null).then((answered) => {
      setPress(answered ? "none" : "no answer");
    });
  };
  return (
    <>
      {press === "no answer" ? "Server unreachable." : message}
      <button type="button" className="btn-secondary btn-compact"
              onClick={retry}>Retry</button>
      {again && (
        <button type="button" className="btn-secondary btn-compact"
                ref={button} onClick={reload}>
          {press === "waiting" ? "Reloading…" : "Reload the page"}
        </button>
      )}
    </>
  );
}
