// pattern: Functional Core
// The wording of the backup warning. The server judges what is stale.
import type { BackupJobStatus } from "./api/payloads";

const LABELS: Record<BackupJobStatus["job"], string> = {
  "backup": "Last backup on the Mac",
  "icloud-backup": "Last iCloud copy",
};

const DAY = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long" });

export function backupWarning(jobs: BackupJobStatus[]): string | null {
  const behind = jobs.filter((j) => j.stale);
  if (behind.length === 0) return null;
  const when = behind.map((j) =>
    `${LABELS[j.job]}: ${j.last_success === null ? "never" : DAY.format(j.last_success)}.`);
  return ["Backups have stopped.", ...when,
          "On the Mac, check System Settings → General → Login Items & Extensions."].join(" ");
}
