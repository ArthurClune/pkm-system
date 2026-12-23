// pattern: Imperative Shell
// The Todos route. The page loads on the first visit, so that the entry
// chunk goes without it; its finished todos are asked for meanwhile.
import { lazyLoader, useLazy } from "../components/lazyComponent";
import { useTodoFeedRefresh } from "../todos/TodoFeedProvider";

const loadPage =
  lazyLoader(() => import("../todos/TodosPage").then((m) => m.TodosPage));

export function Todos() {
  useTodoFeedRefresh({ done: true });
  const loaded = useLazy(loadPage);
  if (loaded.status === "ok") {
    const Page = loaded.value;
    return <Page />;
  }
  return (
    <article className="todos-page">
      <h1 className="page-title">Todos</h1>
      {loaded.status === "error"
        ? <p className="error">Could not load the page: {loaded.message}</p>
        : <p className="loading">Loading…</p>}
    </article>
  );
}
