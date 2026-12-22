import { expect, test } from "vitest";
import type { BackupJobStatus } from "./api/payloads";
import { backupWarning } from "./backupStatus";

const at = (y: number, m: number, d: number) => new Date(y, m - 1, d, 3, 30).getTime();
const local = (last_success: number | null, stale: boolean): BackupJobStatus =>
  ({ job: "backup", last_success, stale });
const icloud = (last_success: number | null, stale: boolean): BackupJobStatus =>
  ({ job: "icloud-backup", last_success, stale });
const WHERE = "On the Mac, check System Settings → General → Login Items & Extensions.";

test("says nothing while every job is current, or none is reported", () => {
  expect(backupWarning([])).toBeNull();
  expect(backupWarning([local(at(2026, 12, 22), false), icloud(null, false)])).toBeNull();
});

test("names both jobs and when each last succeeded", () => {
  expect(backupWarning([local(at(2026, 11, 20), true), icloud(at(2026, 11, 19), true)]))
    .toBe("Backups have stopped. Last backup on the Mac: 20 November. "
      + `Last iCloud copy: 19 November. ${WHERE}`);
});

test("names only the job that is behind", () => {
  expect(backupWarning([local(at(2026, 12, 22), false), icloud(at(2026, 12, 1), true)]))
    .toBe(`Backups have stopped. Last iCloud copy: 1 December. ${WHERE}`);
});

test("says never for a job with no recorded success", () => {
  expect(backupWarning([local(null, true)]))
    .toBe(`Backups have stopped. Last backup on the Mac: never. ${WHERE}`);
});
