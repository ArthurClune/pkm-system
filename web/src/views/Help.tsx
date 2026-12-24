// pattern: Imperative Shell
// The Help route. Its page holds all of docs/keyboard.md.
import { lazyLoader } from "../components/lazyComponent";
import { LazyPage } from "./LazyPage";

const loadPage =
  lazyLoader(() => import("../help/HelpPage").then((m) => m.HelpPage));

export function Help() {
  return (
    <LazyPage load={loadPage} className="help-page" heading={<h1>Help</h1>} />
  );
}
