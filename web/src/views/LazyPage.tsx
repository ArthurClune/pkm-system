// pattern: Imperative Shell
// A route whose page loads on the first visit, so that the entry chunk goes
// without it. Until then its heading stands alone.
import type { ComponentType, ReactNode } from "react";
import { useLazy, type Loader } from "../components/lazyComponent";
import { LoadFailure } from "../components/LoadFailure";

export function LazyPage({ load, className, heading }: {
  load: Loader<ComponentType>;
  /** The loaded page's own, so that the heading does not move. */
  className: string;
  heading: ReactNode;
}) {
  const loaded = useLazy(load);
  if (loaded.status === "ok") {
    const Page = loaded.value;
    return <Page />;
  }
  return (
    <article className={className}>
      {heading}
      {loaded.status === "error"
        ? (
          <p className="error upload-error" role="alert">
            <LoadFailure message={`Could not load the page: ${loaded.message}`}
                         retry={loaded.retry} again={loaded.again} />
          </p>
        )
        : <p className="loading">Loading…</p>}
    </article>
  );
}
