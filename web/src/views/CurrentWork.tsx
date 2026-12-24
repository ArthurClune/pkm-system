// pattern: Imperative Shell
// The Current Work route: the pages worked on lately, by cluster or by time.
import { useLocation, useNavigate } from "react-router";
import { WORK_DAYS, type WorkView, workSearchOf, workViewOf }
  from "./currentWorkView";
import { WorkByTime } from "./WorkByTime";
import { WorkClusters } from "./WorkClusters";

const VIEWS = [["clusters", "Clusters"], ["time", "By time"]] as const;

export function CurrentWork() {
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const shown = workViewOf(search);
  const show = (view: WorkView) => {
    const to = workSearchOf(view);
    // a press of the shown view would add an entry that Back does nothing for
    if (to !== workSearchOf(shown)) void navigate(pathname + to);
  };

  return (
    <article className="current-work">
      <h1 className="page-title">Current Work</h1>
      <div className="work-controls">
        <span className="work-switch" role="group" aria-label="View">
          {VIEWS.map(([view, label]) => (
            <button key={view} type="button" aria-pressed={shown.view === view}
                    className="btn-secondary btn-compact"
                    onClick={() => show({ ...shown, view })}>{label}</button>
          ))}
        </span>
        {shown.view === "clusters" && (
          <span className="work-switch" role="group" aria-label="Edited in the last">
            {WORK_DAYS.map((days) => (
              <button key={days} type="button" aria-pressed={shown.days === days}
                      className="btn-secondary btn-compact"
                      onClick={() => show({ ...shown, days })}>
                {days} days
              </button>
            ))}
          </span>
        )}
      </div>
      {shown.view === "time" ? <WorkByTime />
        : <WorkClusters days={shown.days} />}
    </article>
  );
}
