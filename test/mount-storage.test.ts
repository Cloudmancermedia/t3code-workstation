/**
 * Runs scripts/mount-storage.sh against stubbed disk commands (blkid, mkfs.ext4, mount, ...),
 * so the format-or-not and fstab decisions can be tested on any machine. The real disk
 * behaviour is verified on the instance in Phase 4.
 */
import { spawnSync } from 'node:child_process';
import { randomFillSync } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

const SCRIPT = path.join(__dirname, '../scripts/mount-storage.sh');

const STUBS: Record<string, string> = {
  // `blkid -p DEV` exits 2 when it finds nothing; `blkid -s UUID -o value DEV` prints the UUID.
  blkid: `
    echo "blkid $*" >> "$STATE/calls"
    if [ "$1" = "-p" ]; then [ -f "$STATE/fs" ] && exit 0; [ -f "$STATE/blkid-error" ] && exit 4; exit 2; fi
    [ -f "$STATE/fs" ] && cat "$STATE/fs"; exit 0`,
  'mkfs.ext4': `echo "mkfs.ext4 $*" >> "$STATE/calls"; echo "uuid-new" > "$STATE/fs"`,
  mount: `echo "mount $*" >> "$STATE/calls"; [ $# -eq 1 ] && touch "$STATE/mounted"; exit 0`,
  // A real unmount leaves the mount directory empty again.
  umount: `echo "umount $*" >> "$STATE/calls"; find "$1" -mindepth 1 -delete`,
  mountpoint: `[ -f "$STATE/mounted" ]`,
  systemctl: `echo "systemctl $*" >> "$STATE/calls"`,
  sleep: `echo "sleep $*" >> "$STATE/calls"`,
};

interface Env {
  dir: string;
  state: string;
  device: string;
  home: string;
  fstab: string;
  dropinDir: string;
}

function setup(
  opts: { deviceExists?: boolean; existingFs?: boolean; blkidError?: boolean; pseudorandom?: boolean } = {},
): Env {
  const dir = mkdtempSync(path.join(tmpdir(), 'mount-storage-'));
  const bin = path.join(dir, 'bin');
  const state = path.join(dir, 'state');
  mkdirSync(bin);
  mkdirSync(state);
  for (const [name, body] of Object.entries(STUBS)) {
    const file = path.join(bin, name);
    writeFileSync(file, `#!/bin/bash\n${body}\n`);
    chmodSync(file, 0o755);
  }
  const device = path.join(dir, 'dev-vol0abc');
  if (opts.deviceExists !== false) {
    // A new EBS volume reads as zeros or, when encrypted, as pseudorandom bytes (EBS data
    // protection docs). The first 4 KiB read as zeros on the instance we deployed.
    const bytes = Buffer.alloc(1024 * 1024);
    if (opts.pseudorandom) randomFillSync(bytes, 4096);
    writeFileSync(device, bytes);
  }
  if (opts.existingFs) writeFileSync(path.join(state, 'fs'), 'uuid-existing\n');
  if (opts.blkidError) writeFileSync(path.join(state, 'blkid-error'), '');
  const home = path.join(dir, 'home-ubuntu');
  mkdirSync(home);
  writeFileSync(path.join(home, '.bashrc'), '# from the AMI\n');
  const fstab = path.join(dir, 'fstab');
  writeFileSync(fstab, 'LABEL=cloudimg-rootfs / ext4 discard,errors=remount-ro 0 1\n');
  writeFileSync(path.join(state, 'calls'), '');
  return { dir, state, device, home, fstab, dropinDir: path.join(dir, 'user@1000.service.d') };
}

function run(env: Env, extra: Record<string, string> = {}) {
  return spawnSync('bash', [SCRIPT], {
    encoding: 'utf8',
    env: {
      PATH: `${path.join(env.dir, 'bin')}:/usr/bin:/bin`,
      STATE: env.state,
      VOLUME_ID: 'vol-0abc',
      DEVICE: env.device,
      MOUNT_POINT: env.home,
      FSTAB: env.fstab,
      DROPIN_DIR: env.dropinDir,
      WAIT_SECONDS: '10',
      ...extra,
    },
  });
}

const calls = (env: Env) => readFileSync(path.join(env.state, 'calls'), 'utf8');
const fstabLines = (env: Env) => readFileSync(env.fstab, 'utf8').trim().split('\n');

describe('mount-storage.sh', () => {
  test('formats a blank volume, seeds it from the existing home, and mounts it', () => {
    const env = setup();
    const res = run(env);
    expect(res.status).toBe(0);
    expect(calls(env)).toMatch(/^mkfs\.ext4 -L workstation-home .*dev-vol0abc$/m);
    expect(calls(env)).toMatch(new RegExp(`^mount ${env.home}$`, 'm'));
    // The seed copy goes through a temporary mount before the real one.
    const order = calls(env).split('\n');
    const seedMount = order.findIndex((l) => l.startsWith(`mount ${env.device} `));
    const finalMount = order.findIndex((l) => l === `mount ${env.home}`);
    expect(seedMount).toBeGreaterThan(-1);
    expect(seedMount).toBeLessThan(finalMount);
  });

  test('writes one fstab entry by UUID with nofail and keeps the root entry', () => {
    const env = setup();
    run(env);
    const lines = fstabLines(env);
    expect(lines[0]).toMatch(/^LABEL=cloudimg-rootfs \//);
    expect(lines.filter((l) => l.includes(env.home))).toEqual([
      `UUID=uuid-new ${env.home} ext4 defaults,nofail,x-systemd.device-timeout=5min 0 2`,
    ]);
  });

  test('gates the ubuntu user manager on the mount', () => {
    const env = setup();
    run(env);
    const dropin = readFileSync(path.join(env.dropinDir, 'require-home-mount.conf'), 'utf8');
    expect(dropin).toContain('[Unit]');
    expect(dropin).toContain(`RequiresMountsFor=${env.home}`);
    expect(calls(env)).toMatch(/^systemctl daemon-reload$/m);
  });

  test('never formats a volume that already has a filesystem', () => {
    const env = setup({ existingFs: true });
    const res = run(env);
    expect(res.status).toBe(0);
    expect(calls(env)).not.toMatch(/mkfs/);
    expect(calls(env)).not.toMatch(new RegExp(`^mount ${env.device} `, 'm'));
    expect(fstabLines(env)).toContain(`UUID=uuid-existing ${env.home} ext4 defaults,nofail,x-systemd.device-timeout=5min 0 2`);
  });

  test('is idempotent: a second run neither formats nor duplicates fstab', () => {
    const env = setup();
    run(env);
    writeFileSync(path.join(env.state, 'calls'), '');
    const res = run(env);
    expect(res.status).toBe(0);
    expect(calls(env)).not.toMatch(/mkfs/);
    expect(calls(env)).not.toMatch(new RegExp(`^mount ${env.home}$`, 'm'));
    expect(fstabLines(env).filter((l) => l.includes(env.home))).toHaveLength(1);
  });

  test('fails without formatting when the device never appears', () => {
    const env = setup({ deviceExists: false });
    const res = run(env, { WAIT_SECONDS: '10' });
    expect(res.status).not.toBe(0);
    expect(calls(env)).not.toMatch(/mkfs/);
    expect(res.stdout + res.stderr).toMatch(/did not appear/);
  });

  test('refuses to continue when blkid cannot tell whether the volume is blank', () => {
    const env = setup({ blkidError: true });
    const res = run(env);
    expect(res.status).not.toBe(0);
    expect(calls(env)).not.toMatch(/mkfs/);
  });

  test('formats a new encrypted volume whose unwritten blocks read as pseudorandom bytes', () => {
    const env = setup({ pseudorandom: true });
    const res = run(env);
    expect(res.status).toBe(0);
    expect(calls(env)).toMatch(/^mkfs\.ext4 -L workstation-home .*dev-vol0abc$/m);
  });

  test('derives the NVMe by-id path from the volume ID', () => {
    const res = spawnSync('bash', [SCRIPT, '--print-device'], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', VOLUME_ID: 'vol-0123456789abcdef0' },
    });
    expect(res.stdout.trim()).toBe('/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_vol0123456789abcdef0');
  });
});
