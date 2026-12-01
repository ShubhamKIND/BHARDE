import fs from 'node:fs/promises';
import path from 'node:path';

export function createEvidence(runId) {
  const outputDir = path.resolve(process.cwd(), 'artifacts', 'phase5_7', runId);
  const reportPath = path.join(outputDir, 'report.json');
  return {
    runId,
    startedAt: new Date().toISOString(),
    stages: [],
    records: [],
    scenarios: {},
    stage(name) {
      this.stages.push({ name, at: new Date().toISOString() });
    },
    record(name, value) {
      this.records.push({ name, at: new Date().toISOString(), value });
    },
    scenario(name, value) {
      this.scenarios[name] = { name, at: new Date().toISOString(), ...value };
    },
    allScenariosPassed() {
      return ['A', 'B', 'C', 'D', 'E', 'F', 'G'].every((name) => this.scenarios[name]?.status === 'PASS');
    },
    finalize(status) {
      this.status = status;
      this.finishedAt = new Date().toISOString();
    },
    async write() {
      await fs.mkdir(outputDir, { recursive: true });
      await fs.writeFile(reportPath, `${JSON.stringify({
        runId: this.runId,
        status: this.status,
        startedAt: this.startedAt,
        finishedAt: this.finishedAt,
        stages: this.stages,
        records: this.records,
        scenarios: this.scenarios,
      }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      return reportPath;
    },
  };
}
