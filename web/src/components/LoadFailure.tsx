// pattern: Imperative Shell
// What a part of the app that did not load shows: why, a Retry, and once a
// retry has failed too, a reload of the page. The app never reloads by
// itself here, because only the reader knows what they have not sent.
import { useState, type ReactNode } from "react";
import { reloadPage } from "../cleanReload";

export function LoadFailure({ message, retry, again }: {
  message: ReactNode; retry: () => void; again: boolean;
}) {
  const [noAnswer, setNoAnswer] = useState(false);
  const reload = () => {
    setNoAnswer(false);
    void reloadPage().then((reloading) => { setNoAnswer(!reloading); });
  };
  return (
    <>
      {noAnswer ? "Server unreachable." : message}
      <button type="button" className="btn-secondary btn-compact"
              onClick={retry}>Retry</button>
      {again && (
        <button type="button" className="btn-secondary btn-compact"
                onClick={reload}>Reload the page</button>
      )}
    </>
  );
}
