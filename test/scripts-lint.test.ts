import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import * as path from 'node:path';

const SCRIPTS_DIR = path.join(__dirname, '../scripts');
const SHELLCHECK = path.join(__dirname, '../node_modules/.bin/shellcheck');
const scripts = readdirSync(SCRIPTS_DIR).filter((f) => f.endsWith('.sh'));

test.each(scripts)('%s passes shellcheck', (script) => {
  const res = spawnSync(SHELLCHECK, ['--shell=bash', path.join(SCRIPTS_DIR, script)], {
    encoding: 'utf8',
  });
  expect(res.error).toBeUndefined();
  expect(res.stdout + res.stderr).toBe('');
  expect(res.status).toBe(0);
});
