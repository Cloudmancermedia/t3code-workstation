# t3code-workstation

Two ways to keep [T3 Code](https://github.com/pingdotgg/t3code) running on one machine and drive it from your phone or another computer through T3 Connect. Code, credentials, and agent runs live on the host; the other devices are remotes.

| | Option A: a Mac you own | Option B: a cloud workstation |
|---|---|---|
| Host | A Mac running T3 as a background service | An EC2 instance (`t4g.large`, Ubuntu ARM64) built with the AWS CDK |
| Cost | $0 | About $14–38/month depending on use; about $6/month while stopped (spec section 9, unverified rates) |
| Available when | The Mac is awake, logged in, and online | The instance is running: started on demand, stopped after 45 idle minutes and at 01:30 |
| Setup | [docs/local-host-setup.md](docs/local-host-setup.md) | Deploy this repo, then [docs/cloud-setup.md](docs/cloud-setup.md) |
| Status | In use, tested 2026-12-04 | First deployed 2026-12-04; validation in progress |

Pick A when you already have a Mac that can stay plugged in with the lid open. Pick B when you don't, or when the host shouldn't depend on a laptop being home and awake.

The rest of this README covers Option B. The full design is in [docs/t3-cloud-workstation-spec.md](docs/t3-cloud-workstation-spec.md).

## Option B status

Phase 1 (infrastructure), Phase 2 (first-boot bootstrap and the idle stop), and Phase 3 (the `t3` binary on the instance) are written and tested. Phase 4, deploying and checking it on a real instance, ran from 2026-12-04 to 2026-12-12 and ended with a teardown. Agents ran from the phone; sign-ins survived stops, starts and an instance replacement; the idle stop, phone buttons and snapshot restore worked. [docs/first-deploy-log.md](docs/first-deploy-log.md) has the timeline, the errors, and the few items still unconfirmed. Setup, step by step: [docs/cloud-setup.md](docs/cloud-setup.md). After that: [docs/ios-shortcuts.md](docs/ios-shortcuts.md) for the phone buttons, [docs/disaster-recovery.md](docs/disaster-recovery.md) when something breaks.

## Layout

| Path | Contents |
|---|---|
| `bin/app.ts` | CDK app entry point |
| `config/workstation-config.ts` | Region, AZ, sizes, schedule, budget |
| `lib/workstation-stack.ts` | The stack: wires the constructs, budget, and outputs |
| `lib/constructs/` | `workstation` (VPC, security group, instance), `persistent-storage` (data volume), `power-controller` (Lambda, Function URL, nightly schedule), `backup-policy` (DLM snapshots) |
| `lambda/power-controller/handler.ts` | Start, stop, status, and shutdown hold |
| `scripts/` | First-boot bootstrap: `mount-storage.sh` (data volume at `/home/ubuntu`), `install-system.sh` (swap, packages, gh, Docker, AWS CLI, SSM Agent), `configure-tailscale.sh`, `install-user-tools.sh` (nvm/Node, pnpm, CDK, uv, Claude Code), `idle-shutdown.sh` and `install-idle-shutdown.sh` (stop after 45 idle minutes) |
| `test/` | CDK assertion tests, handler unit tests, mount and idle-shutdown script tests (stubbed commands), shellcheck |

## Prerequisites

- Node.js 24 and pnpm on your `PATH`. CDK's Lambda bundler calls `pnpm` directly, so `corepack pnpm` alone is not enough; run `corepack enable pnpm` or install pnpm another way.
- An AWS profile for the account you deploy to, CDK-bootstrapped in `us-east-1`. Export it once per shell so the commands below and the AWS CLI pick it up: `export AWS_PROFILE=<your-profile>`.
- `t4g.large` offered in the configured AZ (`us-east-1a` in `config/workstation-config.ts`). AZ names map to different zones in each account, so check before the first deploy:

  ```bash
  aws ec2 describe-instance-type-offerings --region us-east-1 --location-type availability-zone \
    --filters Name=instance-type,Values=t4g.large --query 'InstanceTypeOfferings[].Location'
  ```
- A budget alert email, kept out of the repo. Put it in `~/.cdk.json`:

  ```json
  { "context": { "budgetEmail": "you@example.com" } }
  ```

## Commands

```bash
pnpm install
pnpm typecheck
pnpm lint       # shellcheck on scripts/
pnpm test
pnpm cdk synth
pnpm cdk diff
```

Changing anything in `scripts/` restarts the instance on the next deploy; see [docs/cloud-setup.md](docs/cloud-setup.md#updating-the-scripts-later).

`config/workstation-config.ts` pins the Ubuntu AMI (`amiId`), and its comment has the command that prints the current one. Change it only when you mean to move to a new AMI, which replaces the instance (see spec section 3.1). The stack makes no account lookups, so synth writes no `cdk.context.json`; the file is gitignored.

## Power controller

After deploy, the stack outputs `PowerControllerUrl` and `TokenSecretName`. Read the token with:

```bash
aws secretsmanager get-secret-value --secret-id <TokenSecretName> --query SecretString --output text
```

| Request | Effect |
|---|---|
| `POST ?action=start` | Start the instance; 409 while it is still stopping |
| `POST ?action=stop` | Stop the instance (ignores any hold); 409 while it is still starting |
| `GET ?action=status` | Instance state and any active hold |
| `POST ?action=hold&hours=N` | Skip the 01:30 stop and the idle stop for N hours (0 clears, max 72) |

Every request needs `Authorization: Bearer <token>`.
