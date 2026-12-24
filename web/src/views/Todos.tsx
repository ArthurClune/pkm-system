// pattern: Imperative Shell
// The Todos route. Its finished todos are asked for while the page loads.
import { lazyLoader } from "../components/lazyComponent";
import { useTodoFeedRefresh } from "../todos/TodoFeedProvider";
import { LazyPage } from "./LazyPage";

const loadPage =
  lazyLoader(() => import("../todos/TodosPage").then((m) => m.TodosPage));

export function Todos() {
  useTodoFeedRefresh({ done: true });
  return (
    <LazyPage load={loadPage} className="todos-page"
              heading={<h1 className="page-title">Todos</h1>} />
  );
}
