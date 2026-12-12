/**
 * Runs scripts/idle-shutdown.sh against stubbed commands (t3, curl for instance metadata,
 * loginctl, pgrep, systemctl), so the stop-or-stay decision can be tested on any machine.
 * The real signals are verified on the instance in Phase 4.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

const SCRIPT = path.join(__dirname, '../scripts/idle-shutdown.sh');
const NOW = 1_796_400_000; // 2026-12-04T15:20:00Z
const iso = (epoch: number) => new Date(epoch * 1000).toISOString();

const STUBS: Record<string, string> = {
  // `t3 thread list --json --project DIR` prints $STATE/threads-<basename>.json, or fails.
  t3: `
    echo "t3 $*" >> "$STATE/calls"
    dir="\${@: -1}"; f="$STATE/threads-$(basename "$dir").json"
    [ -f "$f" ] && cat "$f" && exit 0
    echo "not a project" >&2; exit 1`,
  // runuser -u USER -- CMD...: run CMD as-is.
  runuser: `while [ "$1" != "--" ]; do shift; done; shift; exec "$@"`,
  // IMDSv2: PUT returns a token; GET of the hold tag returns $STATE/hold or a 404 (curl -f exits 22).
  curl: `
    case "$*" in
      *api/token*) echo tok ;;
      *tags/instance/*) [ -f "$STATE/hold" ] && cat "$STATE/hold" && exit 0; exit 22 ;;
      *) exit 7 ;;
    esac`,
  loginctl: `[ -f "$STATE/sessions" ] && cat "$STATE/sessions"; exit 0`,
  // Like Linux: -x matches the 15-character comm, -f the full command line.
  pgrep: `
    [ -f "$STATE/ssm" ] || exit 1
    case "$1" in
      -x) [ "$2" = ssm-session-wor ] ;;
      -f) case "/usr/bin/ssm-session-worker ssm-user-abc i-0abc" in *"$2"*) exit 0 ;; esac; exit 1 ;;
      *) exit 1 ;;
    esac`,
  systemctl: `echo "systemctl $*" >> "$STATE/calls"`,
};

interface Env {
  dir: string;
  state: string;
  projects: string;
  stateFile: string;
  loadavg: string;
}

function setup(opts: { load5?: string; lastActive?: number } = {}): Env {
  const dir = mkdtempSync(path.join(tmpdir(), 'idle-shutdown-'));
  const bin = path.join(dir, 'bin');
  const state = path.join(dir, 'state');
  const projects = path.join(dir, 'projects');
  mkdirSync(bin);
  mkdirSync(state);
  mkdirSync(projects);
  for (const [name, body] of Object.entries(STUBS)) {
    const file = path.join(bin, name);
    writeFileSync(file, `#!/bin/bash\n${body}\n`);
    chmodSync(file, 0o755);
  }
  writeFileSync(path.join(state, 'calls'), '');
  const loadavg = path.join(dir, 'loadavg');
  writeFileSync(loadavg, `0.02 ${opts.load5 ?? '0.05'} 0.01 1/200 4242\n`);
  const stateFile = path.join(dir, 'run', 'last-active');
  if (opts.lastActive !== undefined) {
    mkdirSync(path.dirname(stateFile));
    writeFileSync(stateFile, `${opts.lastActive}\n`);
  }
  return { dir, state, projects, stateFile, loadavg };
}

function addProject(env: Env, name: string, threads: object[] | null) {
  mkdirSync(path.join(env.projects, name));
  if (threads) writeFileSync(path.join(env.state, `threads-${name}.json`), JSON.stringify(threads));
}

function run(env: Env, extra: Record<string, string> = {}) {
  return spawnSync('bash', [SCRIPT], {
    encoding: 'utf8',
    env: {
      PATH: `${path.join(env.dir, 'bin')}:/usr/bin:/bin`,
      STATE: env.state,
      NOW: String(NOW),
      IDLE_MINUTES: '45',
      HOLD_TAG_KEY: 'workstation:shutdown-hold-until',
      PROJECTS_DIR: env.projects,
      STATE_FILE: env.stateFile,
      LOADAVG_FILE: env.loadavg,
      T3_BIN: 't3',
      ...extra,
    },
  });
}

const calls = (env: Env) => readFileSync(path.join(env.state, 'calls'), 'utf8');
const poweredOff = (env: Env) => /^systemctl poweroff$/m.test(calls(env));
const lastActive = (env: Env) => Number(readFileSync(env.stateFile, 'utf8').trim());
const IDLE_SINCE = NOW - 46 * 60;

const quietThread = { status: 'idle', pendingBackgroundTasks: [], updatedAt: iso(NOW - 3 * 3600) };

describe('idle-shutdown.sh', () => {
  test('first run after boot records now as the last activity and stays up', () => {
    const env = setup();
    const res = run(env);
    expect(res.status).toBe(0);
    expect(existsSync(env.stateFile)).toBe(true);
    expect(lastActive(env)).toBe(NOW);
    expect(poweredOff(env)).toBe(false);
  });

  test('powers off after IDLE_MINUTES with no activity', () => {
    const env = setup({ lastActive: IDLE_SINCE });
    addProject(env, 'app', [quietThread]);
    const res = run(env);
    expect(res.status).toBe(0);
    expect(poweredOff(env)).toBe(true);
  });

  test('stays up when idle for less than IDLE_MINUTES', () => {
    const env = setup({ lastActive: NOW - 44 * 60 });
    run(env);
    expect(poweredOff(env)).toBe(false);
    expect(lastActive(env)).toBe(NOW - 44 * 60);
  });

  test.each([
    ['a running thread', { status: 'running', pendingBackgroundTasks: [], updatedAt: iso(NOW - 3 * 3600) }, NOW],
    ['a pending background task', { status: 'idle', pendingBackgroundTasks: [{ id: 'b1' }], updatedAt: iso(NOW - 3 * 3600) }, NOW],
    ['a thread updated inside the idle window', { status: 'idle', pendingBackgroundTasks: [], updatedAt: iso(NOW - 10 * 60) }, NOW - 10 * 60],
  ])('counts %s as activity', (_label, thread, expected) => {
    const env = setup({ lastActive: IDLE_SINCE });
    addProject(env, 'quiet', [quietThread]);
    addProject(env, 'busy', [thread]);
    run(env);
    expect(poweredOff(env)).toBe(false);
    expect(lastActive(env)).toBe(expected);
  });

  test('a recent update starts the idle clock at its own time, not at each check', () => {
    // Updated 46 minutes ago: a check 5 minutes earlier saw it inside the window, but the
    // instance must still stop 45 minutes after the update, not 45 minutes after that check.
    const env = setup({ lastActive: IDLE_SINCE - 3600 });
    addProject(env, 'app', [{ status: 'idle', pendingBackgroundTasks: [], updatedAt: iso(IDLE_SINCE) }]);
    run(env, { NOW: String(NOW - 5 * 60) });
    expect(poweredOff(env)).toBe(false);
    run(env);
    expect(poweredOff(env)).toBe(true);
  });

  test('a running thread wins over a recently updated one in another project', () => {
    const env = setup({ lastActive: IDLE_SINCE });
    addProject(env, 'a-recent', [{ status: 'idle', pendingBackgroundTasks: [], updatedAt: iso(NOW - 10 * 60) }]);
    addProject(env, 'b-busy', [{ status: 'running', pendingBackgroundTasks: [], updatedAt: iso(NOW - 3 * 3600) }]);
    run(env);
    expect(lastActive(env)).toBe(NOW);
  });

  test('an older thread update does not move the idle clock back', () => {
    const env = setup({ lastActive: NOW - 2 * 60 });
    addProject(env, 'app', [{ status: 'idle', pendingBackgroundTasks: [], updatedAt: iso(NOW - 10 * 60) }]);
    run(env);
    expect(lastActive(env)).toBe(NOW - 2 * 60);
  });

  test('one unparseable timestamp does not hide a running thread', () => {
    const env = setup({ lastActive: IDLE_SINCE });
    addProject(env, 'app', [
      { status: 'idle', pendingBackgroundTasks: [], updatedAt: '2026-12-04T15:00:00+00:00' },
      { status: 'running', pendingBackgroundTasks: [] },
    ]);
    run(env);
    expect(poweredOff(env)).toBe(false);
  });

  test('logs a failed T3 query instead of hiding it', () => {
    const env = setup({ lastActive: IDLE_SINCE });
    addProject(env, 'scratch', null);
    const res = run(env);
    expect(res.stdout + res.stderr).toMatch(/\[idle-shutdown\] t3 thread list failed for .*scratch \(exit 1\): not a project/);
  });

  test('asks T3 about every directory under PROJECTS_DIR, as the ubuntu user', () => {
    const env = setup({ lastActive: IDLE_SINCE });
    addProject(env, 'one', [quietThread]);
    addProject(env, 'two', [quietThread]);
    run(env);
    expect(calls(env)).toContain(`t3 thread list --json --project ${path.join(env.projects, 'one')}`);
    expect(calls(env)).toContain(`t3 thread list --json --project ${path.join(env.projects, 'two')}`);
  });

  test('ignores directories T3 does not know and still decides on the rest', () => {
    const env = setup({ lastActive: IDLE_SINCE });
    addProject(env, 'scratch', null);
    const res = run(env);
    expect(res.status).toBe(0);
    expect(poweredOff(env)).toBe(true);
  });

  test('skips the T3 check when the t3 binary is missing', () => {
    const env = setup({ lastActive: IDLE_SINCE });
    addProject(env, 'busy', [{ status: 'running', pendingBackgroundTasks: [], updatedAt: iso(NOW) }]);
    const res = run(env, { T3_BIN: path.join(env.dir, 'no-such-t3') });
    expect(res.status).toBe(0);
    expect(calls(env)).not.toMatch(/^t3 /m);
    expect(poweredOff(env)).toBe(true);
  });

  test('counts a login session as activity', () => {
    const env = setup({ lastActive: IDLE_SINCE });
    writeFileSync(path.join(env.state, 'sessions'), '  3 1000 ubuntu  pts/0 active no -\n');
    run(env);
    expect(poweredOff(env)).toBe(false);
  });

  test('counts a Session Manager shell as activity', () => {
    const env = setup({ lastActive: IDLE_SINCE });
    writeFileSync(path.join(env.state, 'ssm'), '');
    run(env);
    expect(poweredOff(env)).toBe(false);
  });

  test('counts a 5-minute load average at or above the threshold as activity', () => {
    const env = setup({ lastActive: IDLE_SINCE, load5: '0.80' });
    run(env);
    expect(poweredOff(env)).toBe(false);
  });

  test('a future hold tag keeps the instance up', () => {
    const env = setup({ lastActive: IDLE_SINCE });
    writeFileSync(path.join(env.state, 'hold'), iso(NOW + 3600));
    run(env);
    expect(poweredOff(env)).toBe(false);
    expect(lastActive(env)).toBe(NOW);
  });

  test('an expired hold tag does not', () => {
    const env = setup({ lastActive: IDLE_SINCE });
    writeFileSync(path.join(env.state, 'hold'), iso(NOW - 60));
    run(env);
    expect(poweredOff(env)).toBe(true);
  });

  test('an unreadable hold tag does not', () => {
    const env = setup({ lastActive: IDLE_SINCE });
    writeFileSync(path.join(env.state, 'hold'), 'tomorrow');
    run(env);
    expect(poweredOff(env)).toBe(true);
  });

  test('IDLE_MINUTES=0 turns the idle shutdown off', () => {
    const env = setup({ lastActive: NOW - 24 * 3600 });
    const res = run(env, { IDLE_MINUTES: '0' });
    expect(res.status).toBe(0);
    expect(poweredOff(env)).toBe(false);
  });
});
