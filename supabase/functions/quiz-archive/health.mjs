// Operational thresholds in decimal bytes. These are early warnings, not quota enforcement.
const thresholds = {
  database_bytes: 400_000_000,
  storage_bytes: 800_000_000,
  cold_payload_estimate_bytes: 350_000_000,
  restoring: 10,
  overdue_jobs: 1,
  overdue_cleanup: 1,
  missing_backups: 1,
};

export function healthReport(metrics) {
  const report = { event: "quiz_archive_health", warnings: [], metrics: {} };
  for (const [name, limit] of Object.entries(thresholds)) {
    const value = metrics?.[name];
    if (!Number.isSafeInteger(value) || value < 0) throw Error("Invalid health metric");
    report.metrics[name] = value;
    if (value >= limit) report.warnings.push(name);
  }
  return report;
}
