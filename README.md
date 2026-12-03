# t3code-workstation

A persistent cloud workstation on EC2 for running T3 Code, reached through T3 Connect and Tailscale SSH. Built with the AWS CDK in TypeScript. The full design is in [docs/t3-cloud-workstation-spec.md](docs/t3-cloud-workstation-spec.md).

## Status

Parked, not deployed. Phase 1 (infrastructure) and Phase 2 (bootstrap scripts) are written and tested; Phase 3 was never started. See the note at the top of the [spec](docs/t3-cloud-workstation-spec.md) for why. The setup that replaced it is [docs/work-mac-setup.md](docs/work-mac-setup.md). If it's revived, follow [docs/setup.md](docs/setup.md) after deploy.

## Layout

| Path | Contents |
|---|---|
| `bin/app.ts` | CDK app entry point |
| `config/workstation-config.ts` | Region, AZ, sizes, schedule, budget |
| `lib/workstation-stack.ts` | The stack: wires the constructs, budget, and outputs |
| `lib/constructs/` | `workstation` (VPC, security group, instance), `persistent-storage` (data volume), `power-controller` (Lambda, Function URL, nightly schedule), `backup-policy` (DLM snapshots) |
| `lambda/power-controller/handler.ts` | Start, stop, status, and shutdown hold |
| `scripts/` | First-boot bootstrap: `mount-storage.sh` (data volume at `/home/ubuntu`), `install-system.sh` (swap, packages, gh, Docker, AWS CLI, SSM Agent), `configure-tailscale.sh`, `install-user-tools.sh` (nvm/Node, pnpm, CDK, uv, Claude Code) |
| `test/` | CDK assertion tests, handler unit tests, mount script tests (stubbed disk commands), shellcheck |

## Prerequisites

- Node.js 24 and pnpm on your `PATH`. CDK's Lambda bundler calls `pnpm` directly, so `corepack pnpm` alone is not enough; run `corepack enable pnpm` or install pnpm another way.
- The `blk` AWS profile, with the account CDK-bootstrapped in `us-east-1`.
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
pnpm cdk synth --profile blk
pnpm cdk diff --profile blk
```

Changing anything in `scripts/` restarts the instance on the next deploy; see [docs/setup.md](docs/setup.md#updating-the-scripts-later).

`cdk.context.json` pins the Ubuntu AMI. Delete its `ssm:` entry and synth again only when you mean to move to a new AMI, which replaces the instance (see spec section 3.1).

## Power controller

After deploy, the stack outputs `PowerControllerUrl` and `TokenSecretName`. Read the token with:

```bash
aws secretsmanager get-secret-value --profile blk --secret-id <TokenSecretName> --query SecretString --output text
```

| Request | Effect |
|---|---|
| `POST ?action=start` | Start the instance |
| `POST ?action=stop` | Stop the instance (ignores any hold) |
| `GET ?action=status` | Instance state and any active hold |
| `POST ?action=hold&hours=N` | Skip the 2 AM shutdown for N hours (0 clears, max 72) |

Every request needs `Authorization: Bearer <token>`.
