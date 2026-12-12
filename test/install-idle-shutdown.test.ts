/** Checks the systemd units scripts/install-idle-shutdown.sh writes, with systemctl stubbed. */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

const SCRIPT = path.join(__dirname, '../scripts/install-idle-shutdown.sh');

function run(extra: Record<string, string> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'install-idle-'));
  const bin = path.join(dir, 'bin');
  const unitDir = path.join(dir, 'units');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'systemctl'), `#!/bin/bash\necho "systemctl $*" >> "${dir}/calls"\n`);
  chmodSync(path.join(bin, 'systemctl'), 0o755);
  writeFileSync(path.join(dir, 'calls'), '');
  const res = spawnSync('bash', [SCRIPT], {
    encoding: 'utf8',
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      UNIT_DIR: unitDir,
      IDLE_MINUTES: '45',
      HOLD_TAG_KEY: 'workstation:shutdown-hold-until',
      ...extra,
    },
  });
  const read = (f: string) => readFileSync(path.join(unitDir, f), 'utf8');
  return { res, read, calls: () => readFileSync(path.join(dir, 'calls'), 'utf8') };
}

describe('install-idle-shutdown.sh', () => {
  test('writes a oneshot service that runs the idle check with the configured settings', () => {
    const { res, read } = run();
    expect(res.status).toBe(0);
    const service = read('workstation-idle-shutdown.service');
    expect(service).toContain('Type=oneshot');
    expect(service).toMatch(/^ExecStart=\/bin\/bash \/opt\/workstation\/idle-shutdown\.sh$/m);
    expect(service).toContain('Environment=IDLE_MINUTES=45');
    expect(service).toContain('Environment=HOLD_TAG_KEY=workstation:shutdown-hold-until');
  });

  test('writes a timer that runs every 5 minutes from boot', () => {
    const { read } = run();
    const timer = read('workstation-idle-shutdown.timer');
    expect(timer).toContain('OnBootSec=5min');
    expect(timer).toContain('OnUnitActiveSec=5min');
    expect(timer).toContain('WantedBy=timers.target');
  });

  test('enables and starts the timer', () => {
    const { calls } = run();
    expect(calls()).toMatch(/^systemctl daemon-reload$/m);
    expect(calls()).toMatch(/^systemctl enable --now workstation-idle-shutdown\.timer$/m);
  });

  test('fails without IDLE_MINUTES', () => {
    const { res } = run({ IDLE_MINUTES: '' });
    expect(res.status).not.toBe(0);
  });
});
