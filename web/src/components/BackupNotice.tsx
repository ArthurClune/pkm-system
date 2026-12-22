// pattern: Imperative Shell
// The banner shown while a nightly backup job has stopped succeeding. It has
// no dismiss button: it goes when the next backup succeeds. A failed check
// says nothing about the backups, so it keeps what the last good one said.
import { useEffect, useState } from "react";
import { apiGet } from "../api/typedClient";
import { backupWarning } from "../backupStatus";

export const RECHECK_MS = 60 * 60 * 1000;

export function BackupNotice() {
  const [warning, setWarning] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let checkedAt = 0;
    // Setting an unchanged state can still cost React a commit.
    let shown: string | null = null;
    const check = () => {
      checkedAt = Date.now();
      apiGet("/api/backup-status")
        .then(({ jobs }) => {
          const next = backupWarning(jobs);
          if (cancelled || next === shown) return;
          shown = next;
          setWarning(next);
        })
        .catch(() => undefined);
    };
    // A suspended tab's interval does not run, so waking checks too.
    const onVisibility = () => {
      if (document.visibilityState === "visible"
          && Date.now() - checkedAt >= RECHECK_MS) check();
    };
    check();
    const timer = setInterval(check, RECHECK_MS);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  if (warning === null) return null;
  return <div className="ws-banner" role="alert">{warning}</div>;
}
