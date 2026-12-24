// pattern: Imperative Shell
import { ROUTES } from "../routeMeta";
import { useOverdueCount } from "../todos/TodoFeedProvider";
import { NavRouteLink } from "./NavRouteLink";

/** The Todos link with how many are overdue. Its own component, so that a new
 * count renders nothing else in the nav. */
export function TodosNavLink({ onNavigate }: { onNavigate: () => void }) {
  const overdue = useOverdueCount();
  return (
    <NavRouteLink to={ROUTES.todos} className="nav-link primary"
                  label={overdue > 0 ? `Todos, ${overdue} overdue` : undefined}
                  onNavigate={onNavigate}>
      Todos
      {overdue > 0 && <span className="nav-count">{overdue}</span>}
    </NavRouteLink>
  );
}
