// pattern: Imperative Shell
// The Files route.
import { lazyLoader } from "../components/lazyComponent";
import { LazyPage } from "./LazyPage";

const loadPage =
  lazyLoader(() => import("./FilesPage").then((m) => m.FilesPage));

export function Files() {
  return (
    <LazyPage load={loadPage} className="files-page"
              heading={<h1 className="page-title">Files</h1>} />
  );
}
