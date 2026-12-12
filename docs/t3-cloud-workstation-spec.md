# Persistent T3 Code Cloud Workstation

**Technical specification and architectural recommendations**  
Infrastructure: AWS CDK (TypeScript)  
AWS Region: `us-east-1`  
Availability Zone: `us-east-1a`  
Deployment profile: any profile for the target account, set with `AWS_PROFILE`  
Schedule timezone: `America/Denver`

> **Status: built and validated (December 2026).** Phases 1–3 are built and tested. Phase 4 deployed the stack, validated it on a real instance from 2026-12-04 to 2026-12-12, and tore it down; see [first-deploy-log.md](first-deploy-log.md). T3 Connect enrollment stays a manual step. This is Option B in the [README](../README.md). Option A, a Mac kept awake running T3 as a background service, covers the same use for $0/month when such a Mac is available: [local-host-setup.md](local-host-setup.md).

Design decisions made during review are collected in [section 15](#15-decisions). Guiding rule: build the smallest thing that gives a reliable, persistent workstation; skip features that don't change the daily experience.

## 1. Overview

The workstation provides a persistent, remotely accessible Linux development environment hosted on Amazon EC2. A MacBook and mobile device act as clients, while source code, user configuration, credentials, dependencies, and coding-agent history reside on encrypted EBS storage. T3 Connect links the T3 Code clients to the workstation, and Tailscale provides private SSH access. Neither exposes inbound ports to the internet.

The central design principle is to treat EC2 as replaceable compute and the development environment as persistent state. The workstation should not depend on the survival of a particular EC2 instance.

### Architecture decisions

| Component | Original specification | Recommended approach |
|---|---|---|
| Compute | `t4g.large` | Keep initially; make configurable |
| Storage | Single 50 GB root volume | Separate 20 GB root and 40 GB persistent development volumes |
| Networking | Default VPC | Dedicated VPC, one public subnet, no NAT gateway |
| Initial access | EC2 Instance Connect | AWS Systems Manager Session Manager |
| Remote access | Tailscale | T3 Connect for T3 Code; Tailscale for SSH only |
| Scheduling | EventBridge Rule | EventBridge Scheduler with timezone support |
| Power controller | Python Lambda | TypeScript Lambda with AWS SDK v3 |
| Authentication | Custom API key | Secrets Manager bearer token or IAM authentication |
| Backups | Manual snapshots | Automated EBS snapshots (Data Lifecycle Manager) |
| Bootstrap | Manually executed script | Automated, idempotent EC2 user data |
| Monitoring | Budget alert | Budget alert only |
| Instance replacement | Not addressed | Blocked by default; manual runbook |

## 2. Architecture diagram

```mermaid
flowchart TB
    Mac[MacBook: T3 Code client]
    Phone[Phone: T3 Code, SSH, shortcuts]
    Tail[Tailscale mesh: SSH]
    Connect[T3 Connect relay]
    Mac --> Connect
    Phone --> Connect
    Mac --> Tail
    Phone --> Tail
    Phone --> URL

    subgraph AWS[AWS - us-east-1]
        URL[Lambda Function URL]
        Lambda[Power controller Lambda]
        Scheduler[EventBridge Scheduler: nightly shutdown]
        Secret[Secrets Manager: bearer token]
        SSM[Systems Manager Session Manager]
        Backup[Automated EBS snapshots]
        URL --> Lambda
        Scheduler --> Lambda
        Secret -.-> Lambda

        subgraph VPC[Dedicated VPC - public subnet]
            EC2[EC2 t4g.large - Ubuntu ARM64]
            T3[T3 Code service]
            Agent[Claude Code and developer toolchain]
            TD[Tailscale daemon]
            SSMA[SSM Agent]
            EC2 --- T3
            EC2 --- Agent
            EC2 --- TD
            EC2 --- SSMA
        end

        Root[(20 GB encrypted root EBS)]
        Data[(40 GB encrypted retained data EBS)]
        EC2 --- Root
        EC2 --- Data
        Data --> Backup
        Lambda -->|Start, stop, status| EC2
        SSM -.-> SSMA
    end

    Tail --> TD
    T3 -.->|outbound connection| Connect
```

The instance has an automatically assigned public IPv4 address for outbound internet access but no inbound security group rules. The Lambda Function URL is a separate public HTTPS control-plane endpoint; it does not expose the EC2 instance itself.

## 3. Infrastructure specification

### 3.1 Compute and storage

- Instance type: `t4g.large` (AWS Graviton ARM64, 2 vCPUs, 8 GiB RAM).
- Operating system: Ubuntu Server 24.04 LTS ARM64.
- Root volume: 20 GB encrypted gp3 EBS.
- Development volume: 40 GB encrypted gp3 EBS, independently provisioned and retained.
- Enable EC2 API termination protection and CloudFormation stack termination protection.
- Require IMDSv2 with a hop limit of 1, so Docker containers on bridge networks can't reach the instance role. Allow instance tags in metadata (the idle shutdown in 4.5 reads the hold tag there).
- Set OS-initiated shutdown to stop, not terminate.
- Keep the data volume and instance in the same Availability Zone: `us-east-1a`. `t4g.large` is offered in every `us-east-1` zone except `us-east-1e` (checked 2026-12-02 with `describe-instance-type-offerings`).

| Volume | Size | Contents |
|---|---:|---|
| Root | 20 GB | Ubuntu, system packages, systemd, 4 GB swapfile, Docker images (`/var/lib/docker`) |
| Development | 40 GB | Repositories, credentials, agent histories, user configuration |

Mount the development volume at `/home/ubuntu` to preserve the user's working environment:

```text
/home/ubuntu/
├── projects/
├── .t3/
├── .claude/
├── .claude.json
├── .ssh/
├── .aws/
├── .config/
├── .local/
├── .nvm/
├── .gitconfig
└── .bashrc
```

The directory names are illustrative; verify the installed versions' actual state locations. System-wide dependencies, Docker state, and Tailscale machine identity are not automatically preserved by mounting the home directory.

Use a separately managed CDK `Volume` with `RemovalPolicy.RETAIN`. Setting `deleteOnTermination: false` on an instance root volume preserves the old disk but does not automatically attach it to a replacement instance.

The 2026-12-04 cost review cut the volumes to 20 GB root and 40 GB data, saving $1.60/month. The root holds the OS, the 4 GB swapfile, system-wide tools, and Docker images; a fresh Ubuntu 24.04 install with the bootstrap packages fits well inside 20 GB, but heavy Docker use is the thing to watch. gp3 volumes can grow in place later; they can't shrink.

The bootstrap process must wait for the correct data volume, format it only when it is genuinely new (`blkid -p` finds no filesystem or other signature; a new encrypted EBS volume reads as pseudorandom bytes, so a zero check can't be used), and mount it by filesystem UUID or another stable identifier. Initialize the user home directory only on first setup, preserve permissions, and prevent T3 Code from starting if the data volume is not mounted. Never overwrite an existing filesystem during bootstrap.

T3 Code runs as a systemd **user** service with lingering enabled (see 5.2), so it is started by the user's own systemd manager, not by a system unit. Put the mount gate on that manager: a drop-in for `user@1000.service` with `RequiresMountsFor=/home/ubuntu`. Without it, the user manager could start against the empty root-disk `/home/ubuntu`. The unit files for the user service live under `~/.config/systemd/user`, on the data volume.

An EBS volume is Availability Zone-specific. Instance replacement must coordinate detachment and reattachment of the existing data volume; cross-AZ recovery requires snapshot restoration or migration. Retention alone does not automate recovery.

CloudFormation cannot move the data volume to a replacement instance: it creates the new instance and attachment before deleting the old ones, so the new attachment fails while the old instance still holds the volume. Decided approach (Q2, 2026-12-02): make replacement impossible by accident and do it by hand when needed. Replacement should be rare, and losing the instance itself is acceptable because all state lives on the data volume and snapshots.

- Pin the AMI ID in `config/workstation-config.ts` (3.2).
- Keep user-data changes from replacing the instance (the CDK `Instance` default, `userDataCausesReplacement: false`). CloudFormation still **restarts** the instance when user data changes ("Update requires: Some interruptions"), which happens whenever a file in `scripts/` changes.
- Know what does force replacement: `ImageId` and `LaunchTemplate` ("Update requires: Replacement" in the `AWS::EC2::Instance` reference). The stack sets metadata options on the instance itself (`httpTokens`, not `requireImdsv2`), so it has no launch template. Termination protection makes an unplanned replacement fail instead of proceeding.
- Enable EC2 API termination protection, which also makes an unplanned CloudFormation replacement fail instead of proceeding.
- Document the manual procedure in `docs/disaster-recovery.md`: stop the instance, detach the volume, deploy the replacement, attach, verify the mount, re-enroll Tailscale (5.1), and confirm T3 Connect reconnects (5.2). Keep the runbook short.

### 3.2 AMI pinning

A reference to the `current` public SSM parameter is not itself an immutable AMI pin. The stack pins an explicit AMI ID in `config/workstation-config.ts`:

```typescript
const machineImage = MachineImage.genericLinux({ [config.region]: config.amiId });
```

An earlier version cached the SSM lookup in `cdk.context.json`. That file keys every entry by account ID, which doesn't belong in a public repo, so the stack now makes no lookups at all: the AMI comes from config and the stack reports its one configured AZ. To move to a new AMI, read the current ID and edit config:

```bash
aws ssm get-parameter --region us-east-1 \
  --name /aws/service/canonical/ubuntu/server/24.04/stable/current/arm64/hvm/ebs-gp3/ami-id \
  --query Parameter.Value --output text
```

An intentional AMI update replaces the instance and follows the procedure in 3.1.

Ubuntu 26.04 LTS ARM64 AMIs are also published (the matching `26.04` SSM parameter resolved on 2026-12-02). The recommendation is to stay on 24.04 LTS, which is the more mature release and is supported into 2029. Moving to 26.04 later is an AMI update and follows the replacement procedure in 3.1.

### 3.3 Networking and emergency access

- Dedicated VPC with one public subnet, an internet gateway, and no NAT gateway.
- Automatically assigned public IPv4 while the instance is running.
- Outbound traffic permitted; no inbound security group rules, including ports 22, 80, and 443.
- T3 Connect carries T3 Code traffic through an outbound connection from the instance.
- Tailscale handles private SSH access, using its relay infrastructure when direct connections are unavailable.
- Systems Manager Session Manager provides initial and emergency access without opening inbound SSH.
- Ensure the SSM Agent is installed, running, and has connectivity to AWS Systems Manager endpoints.
- Give the instance role only the permissions necessary for systems management and explicitly required operations.

Standard direct EC2 Instance Connect SSH does not work with zero inbound SSH rules. Session Manager is the simpler fallback for this design.

## 4. Power management

### 4.1 Lambda power controller

Implement the power controller in TypeScript using AWS SDK for JavaScript v3. The initial Lambda configuration is 128 MB memory and a 10-second timeout; adjust after testing. Use a configured workstation instance ID, not an instance ID supplied by the caller.

| HTTP method | Query parameter | Operation |
|---|---|---|
| POST | `?action=start` | Start the workstation |
| POST | `?action=stop` | Gracefully stop the workstation |
| GET | `?action=status` | Retrieve instance state and any active hold |
| POST | `?action=hold&hours=N` | Skip the scheduled shutdown until now + N hours |

Start and stop are state-changing operations and should not use GET requests. A successful start response means EC2 accepted the request, not that Tailscale or T3 Code is ready.

There is no dedicated readiness check (Q5): `status` reports EC2 state, and the workstation showing online in the T3 Code app means it's ready.

Example phone shortcut requests:

```bash
curl -X POST "$FUNCTION_URL?action=start" \
  -H "Authorization: Bearer $WORKSTATION_TOKEN"

curl "$FUNCTION_URL?action=status" \
  -H "Authorization: Bearer $WORKSTATION_TOKEN"

curl -X POST "$FUNCTION_URL?action=stop" \
  -H "Authorization: Bearer $WORKSTATION_TOKEN"
```

### 4.2 Authentication

For convenient iOS Shortcut integration, a Function URL with authentication type `NONE` can implement its own bearer-token authentication:

- Generate a random 256-bit token and store it in AWS Secrets Manager.
- Store the secret ARN, rather than the plaintext token, in the Lambda configuration.
- Retrieve the token securely and compare it in constant time.
- Do not commit credentials to Git, embed them in CDK templates, or write them to logs.
- Return `401` for unauthorized requests, `400` for invalid actions, `405` for unsupported methods, and `409` with the current state when start or stop hits an instance that is still changing state.
- Restrict the trusted EventBridge invocation path separately from the public HTTP request path.

With Function URL authentication type `NONE`, AWS does not authenticate callers before invoking the function. Application-level authentication protects the operation, not invocation itself. The stack sets no reserved concurrency: new accounts often have a regional limit of 10, and CloudFormation rejects a reservation that leaves fewer than 10 unreserved. A bad token costs one short Lambda invocation, which the free tier covers many times over. IAM authentication is a stronger alternative if the client can securely sign requests with SigV4.

### 4.3 IAM permissions

Scope start and stop permissions to the workstation's instance ARN. `ec2:DescribeInstances` does not support instance-level resource restrictions and requires a wildcard resource.

```typescript
import { PolicyStatement } from 'aws-cdk-lib/aws-iam';

powerController.addToRolePolicy(
  new PolicyStatement({
    actions: ['ec2:StartInstances', 'ec2:StopInstances'],
    resources: [instanceArn],
  }),
);

powerController.addToRolePolicy(
  new PolicyStatement({
    actions: ['ec2:DescribeInstances'],
    resources: ['*'],
  }),
);
```

Also grant only the required Secrets Manager read permissions for the controller's specific secret. The scheduler role should be limited to invoking the power controller function.

If the tag-based shutdown hold (4.4) is adopted, also grant `ec2:CreateTags` and `ec2:DeleteTags` on the instance ARN, conditioned on the hold tag key with `aws:TagKeys`.

### 4.4 Nightly shutdown

Use EventBridge Scheduler with an explicit timezone rather than a fixed UTC cron expression. A fixed `09:00 UTC` schedule is 2 AM Mountain Standard Time but 3 AM Mountain Daylight Time.

```typescript
import { CfnSchedule } from 'aws-cdk-lib/aws-scheduler';

new CfnSchedule(this, 'NightlyShutdown', {
  scheduleExpression: 'cron(30 1 * * ? *)',
  scheduleExpressionTimezone: 'America/Denver',
  flexibleTimeWindow: {
    mode: 'OFF',
  },
  target: {
    arn: powerController.functionArn,
    roleArn: schedulerRole.roleArn,
    input: JSON.stringify({ action: 'stop' }),
  },
});
```

EventBridge Scheduler handles daylight saving changes. A scheduled local time that does not exist during the spring clock change is skipped. In Denver that hour is 02:00–02:59, which is why the stop runs at 01:30.

Implement an optional shutdown override to avoid interrupting long-running builds and agents. Normal EC2 stops preserve disk contents but not running processes or in-memory execution. Graceful shutdown does not guarantee that ongoing coding-agent tasks can resume where they left off.

Override mechanism (Q3):

- `POST ?action=hold&hours=N` writes a `workstation:shutdown-hold-until` tag (ISO-8601 UTC) on the instance.
- The scheduled stop and the idle stop (4.5) both read the tag and skip the stop while the hold is in the future.
- A manual `POST ?action=stop` ignores the hold.
- A hold expires on its own; no cleanup job is needed. `status` reports any active hold.

The scheduler invokes the Lambda directly with `{ "action": "stop" }`. Function URL events always carry `requestContext.http`, so the handler treats an event without it as the trusted scheduler path and applies the hold check there. Only principals with `lambda:InvokeFunction`, which means the scheduler role, can produce that event shape.

### 4.5 Idle stop

The nightly stop alone leaves the instance running all evening after a short session. The instance also stops itself after 45 minutes with no sign of use (`idleMinutes` in config; 0 turns it off).

A systemd timer runs `scripts/idle-shutdown.sh` as root every 5 minutes. Each run asks whether anything counts as use:

| Signal | How it's read |
|---|---|
| A T3 thread is running, has pending background tasks, or was updated inside the window | `t3 thread list --json --project <dir>` as `ubuntu`, for each directory under `~/projects` |
| Someone is logged in | `loginctl list-sessions`, plus any `ssm-session-worker` process for Session Manager (matched with `pgrep -f`; the kernel cuts process names to 15 characters) |
| The machine is busy | 5-minute load average at or above 0.5 |
| A shutdown hold is active | The hold tag, read from instance metadata (instance metadata tags are enabled), so the instance role needs no EC2 permissions |

Any signal resets the idle clock to now, except a thread that only counts because of a recent update: that sets the clock to the update's own time, so a thread last touched at 10:00 lets the instance stop at 10:45, not 45 minutes after the last check that saw it. The clock never moves backwards. Once the clock is older than the window, the script runs `systemctl poweroff`; the instance's shutdown behaviour is `stop`, so both volumes stay. The clock lives in `/run`, which starts empty on every boot, so a fresh start always gets the full window.

Trade-offs:

- Projects outside `~/projects` are invisible to the T3 check. Keep projects there, or rely on the other signals.
- An agent waiting for approval stops updating its thread. After 45 minutes it looks idle, and the instance stops. Its state is on the data volume, so the thread resumes after a start. Use `hold` before walking away from a long run that might ask for approval.
- A Tailscale SSH session registers with logind (seen on 2026-12-11 as an `ubuntu` session on `pts/1`), so the login-session signal covers it.
- A failed T3 query counts as no activity, so a broken T3 server can't keep the instance running forever. Each failure is logged (`t3 thread list failed for <dir>`), because a T3 server the root-run check can't reach looks exactly like an idle one.
- A thread whose `updatedAt` won't parse loses only that signal; its status and background tasks still count.

## 5. Software and OS environment

### 5.1 System configuration

- Configure a 4 GB swapfile and `vm.swappiness=10` as an initial safeguard against memory exhaustion.
- Install the Tailscale daemon using the official Linux installation instructions.
- Enable lingering for `ubuntu` (`loginctl enable-linger ubuntu`) so T3 Code's user service starts at boot. The linger flag lives on the root disk, so bootstrap must set it on every new instance.
- Enable Tailscale SSH.
- Restrict tailnet access with explicit grants or ACLs for authorized identities and devices.
- Configure T3 Code to start automatically and restart after failures.
- Make bootstrap idempotent; it must safely handle reboot and retry.

Example initial enrollment:

```bash
sudo tailscale up --ssh
```

Tailscale is optional (decided 2026-12-11): T3 Connect and Session Manager cover remote use without it, so enroll it only for plain SSH. Bootstrap still installs the daemon. Tailscale carries SSH only, so it does not need the `--operator=ubuntu` permission, MagicDNS, or HTTPS certificates. Those are needed only for T3 Code's Tailscale Serve mode, which this design does not use.

Tailscale's machine identity is stored outside the user's home directory, at `/var/lib/tailscale/tailscaled.state` on the root disk. It survives stop and start but not instance replacement. Recommended approach: re-enroll a replacement instance by hand through Session Manager, as part of the runbook in 3.1. An auth key stored in Secrets Manager would not work for unattended re-enrollment, because Tailscale auth keys expire after at most 90 days. Do not run two machines concurrently with the same copied identity.

### 5.2 T3 Code service

Sources: the T3 Code user docs (`docs/user/install.md`, `remote-access.md`, `background-service.md`, `faq.md`), plus `t3 --help`, `t3 up --help`, `t3 service --help`, and the `~/.t3` directory of a MacBook running `t3 v0.1.13` (checked 2026-12-02). The MacBook runs T3 Connect through the desktop app with no background service, so the Linux service behavior still needs a check on the instance.

**Commands**

- Install: `curl -fsSL https://t3.codes/install.sh | sh`. The T3 docs say it puts the launcher in `~/.local/bin/t3`; on the MacBook, `t3` 0.1.13 runs from `~/.t3/bin/t3`. Both are on the data volume. `install-user-tools.sh` runs the installer once, and `idle-shutdown.sh` looks in both places. `T3CODE_VERSION=<version>` pins a release.
- `t3 up` sets up remote access **and** installs the background service. Flags: `--connect` / `--no-connect` (T3 Connect), `--lan` / `--no-lan` (LAN and tailnet access protected only by a pairing code), `--yes` (no questions; "a new machine gets T3 Connect"), and `--headless` (sign in with a URL and code on any device, automatic over SSH).
- `t3 service install | restart | uninstall | status` manages the background service directly. On Linux it is a systemd user service, which requires lingering. Never run it as root.
- `t3 service protect` protects the T3 Code server from agents under memory pressure (Linux with systemd; asks for sudo). Run it: an 8 GiB instance running several agents can hit memory pressure.
- `t3 status` (or `--json`) shows the service, T3 Connect, and local network settings.
- `t3 auth connect-device` approves and revokes devices that reach the host through T3 Connect.
- `t3 update` upgrades the binary and the background service together. `t3 doctor` inspects and repairs the data directory.

**State on disk** (`~/.t3`, or `T3CODE_HOME` / `--base-dir`)

| Path | Contents |
|---|---|
| `~/.t3/bin`, `~/.t3/tools` | Downloaded `t3` versions and helper tools (the MacBook has `tools/cloudflared`). Linux will download ARM64 builds. |
| `~/.t3/userdata/statev2.sqlite` | Main database (SQLite in WAL mode, with `-wal` and `-shm` files) |
| `~/.t3/userdata/secrets/` | Signing keys and the T3 Connect credentials (`cloud-relay-environment-credential.bin`, `cloud-link-ed25519-key-pair.bin`, `cloud-linked-user-id.bin`, and others) |
| `~/.t3/userdata/environment-id` | The host's environment identity |
| `~/.t3/userdata/clerk/` | T3 account sign-in tokens |
| `~/.t3/userdata/logs/` | `server.trace.ndjson` (rotated), `relay-client.ndjson`, provider and terminal logs |
| `~/.t3/userdata/settings.json` | Server settings |
| `~/.t3/worktrees/` | Git worktrees T3 Code creates for threads |
| `~/.t3/caches/` | Agent probe caches; safe to lose |

Everything above sits under `/home/ubuntu`, so it lives on the data volume: the database, the T3 Connect enrollment, and the host identity survive stop/start, instance replacement, and snapshot restore. Two consequences:

- A replacement instance that attaches the existing data volume should come back on T3 Connect without re-enrolling. Confirm this the first time the runbook runs.
- Never run two instances at once from copies of the same `~/.t3` (for example, a restored snapshot next to the original). They would share an environment identity and T3 Connect credentials, the same problem as a copied Tailscale identity.
- Snapshots contain these secrets as well as the GitHub, Claude, and AWS credentials (section 7).

**Remote access**

Remote access uses T3 Connect, the same path the MacBooks and iPhone already use (decided 2026-12-02). T3 Connect links devices through T3's relay and the T3 account, so the workstation needs no Tailscale Serve setup and no inbound ports.

- Enroll after bootstrap: connect through Tailscale SSH or Session Manager and run `t3 up --connect --no-lan --headless`. Complete the printed URL and code with the existing T3 account. This also installs the background service.
- Keep LAN access off (`--no-lan`). With it on, anyone who can reach the port needs only a pairing code.
- Turn on "Require approval for new devices". A new device then shows a code, valid for 10 minutes, that must be approved with `t3 auth connect-device approve <code>`. This limits the damage if the T3 account is compromised, since the workstation holds GitHub, Claude, and AWS credentials.
- The mount gate from 3.1 (`RequiresMountsFor=/home/ubuntu` on `user@1000.service`) keeps the service from starting against an empty home directory.
- The hosted web app at `app.t3.codes` requires an HTTPS endpoint, which T3 Connect provides.

Still to confirm on the instance: the systemd unit `t3 up` writes (name, restart policy), and that `t3 service protect` works on Ubuntu 24.04.

### 5.3 Developer toolchain

| Category | Tools |
|---|---|
| Core utilities | Git, build-essential, curl, jq, tmux, unzip, ripgrep |
| JavaScript | Node.js LTS (fnm or nvm), pnpm |
| Python | Python 3, uv |
| Source control | GitHub CLI and GitHub SSH authentication |
| Coding agents | Claude Code CLI and T3 Code |
| AWS development | AWS CLI v2, AWS CDK |
| Optional development services | Docker, Docker Compose |
| Workspace | `~/projects/` |

Authenticate GitHub and Claude Code after bootstrapping:

```bash
gh auth login
claude auth login
```

Use mobile browser-based OAuth where supported. Keep untracked `.env` files, local repositories, and user configuration on the retained encrypted data volume. Verify the persistence locations of any system-wide tools separately.

Avoid assigning broad AWS deployment permissions to the workstation instance role. Coding agents on the machine could inherit those credentials. Prefer limited, separately authenticated AWS deployment roles or profiles.

## 6. Operational workflows

| Scenario | Workflow | Timing |
|---|---|---|
| Daily coding | Open T3 Code on the MacBook or iPhone; the workstation appears through T3 Connect | Immediate when service is ready |
| Start from phone | Invoke the authenticated POST start shortcut; Tailscale and T3 start automatically | About 100 seconds from tap to a working T3 thread (measured 2026-12-12; the OS booted in 8) |
| Nightly shutdown | Scheduler invokes the power controller at 01:30 Mountain Time | Automatic, subject to override and DST behavior |
| Claude OAuth refresh | Before `loginExpiresAt` in `claude auth status` (about 30 days after sign-in, measured 2026-12-12), open a T3 terminal or Session Manager and run `claude auth login` | A few minutes |
| Install dependencies | Use the coding agent or SSH to run the appropriate package manager | Depends on installation |
| Tailscale failure | Connect through AWS Systems Manager Session Manager | Depends on SSM connectivity |
| Hold shutdown | Invoke the authenticated POST hold shortcut with a number of hours | Immediate |
| Disaster recovery | Restore a snapshot or reattach the retained volume, rebuild system configuration, re-enroll Tailscale | Not guaranteed; test the recovery procedure |

## 7. Backups and disaster recovery

- Take automated daily EBS snapshots of the development volume, retaining them for 7 days.
- Use AWS Data Lifecycle Manager (DLM), targeting the data volume by tag. AWS Backup adds vaults and plans that a single volume does not need.
- DLM schedules run in UTC. Schedule the snapshot at 09:30 UTC, which is 2:30 AM MST and 3:30 AM MDT, so it always runs after the 01:30 Denver shutdown. Snapshots then come from a stopped volume and are consistent, unless a shutdown hold kept the instance running.
- Protect the root volume through reproducible bootstrap and, where necessary, root snapshots or AMIs.
- Snapshots contain sensitive credentials and uncommitted work; encrypt them and restrict access.
- Snapshots taken during active writes may be crash-consistent rather than application-consistent. Quiesce applications or take backups after a clean shutdown when practical.
- Periodically test restoration, volume attachment, mount verification, and agent access.

An EBS retained volume is not a backup. It protects against some lifecycle events but not accidental file deletion, data corruption, compromised credentials, or volume loss. Document a recovery procedure for both instance replacement and actual volume loss.

## 8. Compute considerations

| Specification | t4g.large | t4g.xlarge |
|---|---:|---:|
| vCPUs | 2 | 4 |
| RAM | 8 GiB | 16 GiB |
| Baseline CPU utilization | 30% | 40% |
| Assumed hourly cost | $0.0672 | $0.1344 |
| Burstable | Yes | Yes |

Start with `t4g.large`. Multiple coding agents, TypeScript monorepo builds, CDK synthesis, tests, and development servers may eventually require additional CPU and RAM.

T4g instances earn CPU credits while idle and spend them when busy. In Unlimited mode, the AWS default for T4g, the instance keeps running at full speed after credits run out and bills the extra. Standard mode slows the instance to its baseline instead. Keep the default (Q4): no configuration, and the budget alert catches any extra charges.

Cost bounds for `t4g.large` in Unlimited mode (surplus price $0.04 per vCPU-hour, from the AWS Price List API, 2026-12-03):

- It earns 36 credits an hour and banks up to 864. One credit is one vCPU at 100% for one minute.
- Both cores pinned at 100% burn a net 84 credits an hour, so a full bank lasts about 10 hours of flat-out work before any charge.
- Past that, the extra cost is about $0.056 an hour, which brings the instance to roughly the price of a `t4g.xlarge`.
- Worst case, both cores pinned for all 15 hours of every day, adds about $25 a month. Typical development (agents waiting on model APIs, bursty builds) averages under the 30% baseline and adds nothing.
- The main risk is a runaway process pinning the CPU. The nightly shutdown caps that at one day, and the budget alert flags it. If they show up regularly, check `CPUSurplusCreditsCharged` in the CloudWatch console and consider a larger or non-burstable instance. Use the CloudWatch Agent if memory or filesystem monitoring is required. If the workload is consistently CPU-intensive, compare a non-burstable Graviton instance before assuming a larger T4g instance is the most economical choice.

ARM64 Linux shares an instruction-set architecture with Apple Silicon, but macOS and Linux binaries are not interchangeable. Confirm native dependencies and container-image compatibility with Linux ARM64.

## 9. Estimated monthly costs

Target: $30–50/month in normal use, and as little as possible while nobody is using it. The idle stop (4.5) is what makes this work: without it, a nightly stop alone leaves the instance running from whenever it was started until 01:30.

Assumptions: `us-east-1` on-demand prices as listed below (not re-quoted from AWS for this revision), 365/12 days per month, 20 GB root plus 40 GB data gp3, one Secrets Manager secret, and about 15 GB of snapshot data. Every scenario that uses the idle stop adds 0.8 hours a day for the 45-minute idle window plus up to 5 minutes for the timer.

| Resource | Unit rate |
|---|---:|
| EC2 t4g.large | $0.0672/hour running |
| Public IPv4 | $0.005/hour running |
| EBS gp3 | $0.08/GB-month, running or stopped |
| EBS snapshots | $0.05/GB-month of stored data |
| Secrets Manager | $0.40/secret-month |
| Lambda, Scheduler, DLM | Within free usage at this volume |

Fixed cost while stopped: **about $5.95/month** (60 GB of gp3 at $4.80, the secret at $0.40, snapshots at about $0.75).

| Usage | Running hours/month | EC2 | IPv4 | **Total** |
|---|---:|---:|---:|---:|
| Light: 3 hours of use a day | 116 | $7.77 | $0.58 | **$14.30** |
| Workday: 8 hours a day | 268 | $17.99 | $1.34 | **$25.28** |
| Heavy: 14 hours a day, agents working long runs | 450 | $30.25 | $2.25 | **$38.45** |
| Nightly stop only, started at 9 AM (the old design) | 502 | $33.73 | $2.51 | **$42.19** |
| 24/7, holds every night | 730 | $49.06 | $3.65 | **$58.66** |

Excluded: excess CPU credit charges in Unlimited mode (section 8), data transfer, and taxes. An automatically assigned public IPv4 address is released when the instance stops; an Elastic IP would keep billing.

Cost formula:

```text
Monthly runtime hours = average daily runtime × 365 / 12
Total = runtime hours × (0.0672 + 0.005) + provisioned GB × 0.08 + snapshot GB × 0.05 + 0.40
```

The budget is $40/month, with email alerts at 50%, 80%, and 100% of actual spend and at 100% of forecast. A budget alert is not a spending cap; the idle stop and the nightly stop are the controls.

### Options considered and not taken

| Option | Saving | Why not now |
|---|---|---|
| `t4g.medium` (4 GiB) | About half the EC2 line | Too little memory for Docker, a language server, and two agents at once; swap thrashing costs more time than it saves |
| Spot | About 60% of the EC2 line | Interruptions kill running agents, and a persistent Spot request complicates the start/stop button |
| No public IPv4 (IPv6 only, or NAT) | $0.005/hour | Tailscale, T3 Connect, and package mirrors need IPv4 egress; a NAT gateway costs far more |
| Parameter Store instead of Secrets Manager | $0.40/month | CloudFormation can't create a SecureString parameter, so the token would have to be made by hand outside the stack |
| A different provider (Hetzner, a home server) | Varies | Option A already covers the no-cloud case |

## 10. Proposed CDK repository structure

```text
t3-cloud-workstation/
├── bin/
│   └── app.ts
├── lib/
│   ├── workstation-stack.ts
│   └── constructs/
│       ├── workstation.ts
│       ├── persistent-storage.ts
│       ├── power-controller.ts
│       └── backup-policy.ts
├── lambda/
│   └── power-controller/
│       └── handler.ts
├── scripts/
│   ├── bootstrap.sh
│   ├── mount-storage.sh
│   ├── install-system.sh
│   ├── configure-tailscale.sh
│   ├── install-user-tools.sh
│   ├── idle-shutdown.sh
│   └── install-idle-shutdown.sh
├── config/
│   └── workstation-config.ts
├── test/
│   ├── workstation-stack.test.ts
│   ├── power-controller-handler.test.ts
│   ├── mount-storage.test.ts
│   ├── idle-shutdown.test.ts
│   ├── install-idle-shutdown.test.ts
│   └── scripts-lint.test.ts
├── docs/
│   ├── cloud-setup.md
│   ├── first-deploy-log.md
│   ├── ios-shortcuts.md
│   └── disaster-recovery.md
├── cdk.json
├── package.json
├── pnpm-lock.yaml
├── tsconfig.json
├── .gitignore
└── README.md
```

Keep the repository small and avoid unnecessary abstractions. Use TypeScript CDK constructs with destructured imports and AWS SDK v3 for the Lambda handler.

## 11. Additional implementation features

| Feature | Priority | Purpose |
|---|---|---|
| Automated daily EBS snapshots | High | Protect uncommitted work and credentials |
| CloudFormation termination protection | High | Prevent accidental stack deletion |
| IMDSv2 enforcement | High | Improve instance metadata security |
| Mount verification before T3 starts | High | Prevent accidental writes to the root disk |
| Shutdown override | High | Avoid interrupting long-running agents |
| Docker and Docker Compose | Medium | Support local development services |
| AWS CLI v2 | Medium | Support CDK development |
| VS Code Remote SSH | Medium | Alternative MacBook development interface |
| Scheduled morning startup | Optional | Eliminate daily startup delays |

## 12. Recommended configuration

```yaml
region: us-east-1
availabilityZone: us-east-1a
deployProfile: $AWS_PROFILE
instanceType: t4g.large
cpuCredits: unlimited          # AWS default for T4g
architecture: arm64
operatingSystem: ubuntu-24.04

storage:
  rootVolumeGb: 20
  dataVolumeGb: 40
  encrypted: true
  retainDataVolume: true

networking:
  dedicatedVpc: true
  natGateways: 0
  publicIpv4: true
  inboundRules: []

access:
  t3Connect: true
  tailscaleSsh: true
  tailscaleServe: false
  instanceManagedPolicies: []  # AWS managed policies for agents; -c instanceManagedPolicies=ReadOnlyAccess

power:
  nightlyShutdown: true
  shutdownTime: "01:30"        # 02:00 is skipped on the spring-forward night
  timezone: America/Denver
  allowShutdownOverride: true  # tag-based hold

backup:
  enabled: true
  frequency: daily
  retentionDays: 7
  scheduleUtc: "09:30"

budget:
  monthlyLimitUsd: 65
  notificationEmail: <passed at deploy time with -c budgetEmail=...; not committed>
```

## 13. Implementation checklist

- [x] Scaffold the TypeScript CDK repository and initialize Git.
- [x] Configure the target region and Availability Zone (the account comes from `AWS_PROFILE`).
- [x] Resolve and pin the Ubuntu ARM64 AMI.
- [x] Define the dedicated VPC, public subnet, outbound-only security group, and SSM instance role.
- [x] Provision the instance, encrypted root disk, and independently retained data volume.
- [x] Implement safe first-time data volume initialization and repeatable mounting.
- [x] Implement the TypeScript Lambda power controller, secret, IAM policies, and Function URL.
- [x] Implement timezone-aware EventBridge Scheduler shutdown and an override mechanism.
- [x] Implement the idle stop (4.5).
- [x] Configure daily snapshot retention and the budget alerts.
- [x] Implement idempotent OS bootstrap and toolchain installation, including the `t3` binary. T3 Connect enrollment stays manual (`docs/cloud-setup.md` step 4).
- [x] Add CDK assertion tests for network isolation, IAM scope, encryption, retention, and scheduling.
- [x] Write `docs/disaster-recovery.md` and `docs/ios-shortcuts.md`.
- [x] Run `cdk synth`. Review `cdk diff` against the target account before deploying.
- [ ] Deploy the stack and verify initial access via SSM Session Manager.
- [ ] Enroll Tailscale, configure private access policies, and authenticate GitHub and Claude Code.
- [ ] Verify current T3 Code pairing and mobile access procedures.
- [ ] Configure phone shortcuts for start, stop, and status.
- [ ] Test persistence across stop/start cycles and confirm no inbound ports are open.
- [ ] Test instance replacement, snapshot restoration, and shutdown override behavior.
- [ ] Verify each idle-stop signal on the instance, including whether a Tailscale SSH session shows in `loginctl`.
- [ ] Measure startup time and watch real-world costs.

## 14. Remaining implementation risks and validation

1. Persistent volume attachment during CloudFormation instance replacement must be explicitly coordinated; retention policies do not solve this automatically. Handled by blocking accidental replacement and the manual runbook in 3.1 (Q2).
2. The EC2 instance and data volume must reside in the same Availability Zone (`us-east-1a`).
3. Tailscale machine identity needs a deliberate re-enrollment process on replacement (5.1).
4. T3 Code commands and state locations are confirmed from the docs and a MacBook install (5.2). The Linux systemd unit, `t3 service protect`, and T3 Connect reconnecting after replacement still need testing on the instance.
5. The nightly stop can interrupt active coding agents, and the idle stop can stop an agent that has been waiting for approval for 45 minutes. Normal EC2 stop/start does not preserve RAM or running processes; thread state on the data volume survives.
6. Application readiness and disaster recovery durations are not guaranteed; the original 30-second startup and two-minute recovery estimates need measurement.
7. Agent access to credentials, public Function URL invocation abuse, and backup access controls need to be considered before production use.
8. The cost rates in section 9 were not re-quoted from AWS in the 2026-12-04 revision; check them against current pricing before deployment.
9. The idle stop trusts `t3 thread list --json` fields (`status`, `pendingBackgroundTasks`, `updatedAt`) seen in T3 0.1.13. A T3 update that renames them makes the T3 signal go quiet, and the instance then stops on the other signals alone.

## 15. Decisions

All resolved between 2026-12-02 and 2026-12-04. The rest of the spec reflects these answers.

| # | Question | Recommendation | Why | Affects |
|---|---|---|---|---|
| Q1 | How do clients reach T3 Code: Tailscale Serve, or T3 Connect? | **Resolved 2026-12-02: T3 Connect**, with device approval on. Tailscale stays for SSH. | Already used on the MacBooks and iPhone. The review had recommended Tailscale Serve to keep traffic off a third-party relay. | 5.1, 5.2, bootstrap, security model |
| Q2 | How is the instance replaced, given that CloudFormation cannot move the data volume? | **Resolved 2026-12-02:** block accidental replacement; manual runbook | Replacement is rare and losing the instance is acceptable; automating detach and reattach adds custom resources for little gain | 3.1, 3.2, `docs/disaster-recovery.md` |
| Q3 | What is the shutdown override mechanism? | **Resolved:** `POST ?action=hold&hours=N` writes a hold-until tag the scheduled stop respects | One extra Lambda action and two IAM actions; no new resources; expires on its own so a forgotten hold can't run up costs | 4.1, 4.3, 4.4 |
| Q4 | Which T4g CPU credit mode: Unlimited or Standard? | **Resolved:** Unlimited (the default), no dedicated alarm | Zero configuration; the budget alert already catches extra charges | 8, 9 |
| Q5 | Should the power controller confirm T3 Code readiness? | **Resolved:** no; `status` reports EC2 state, and the T3 Code app shows when the workstation is online | The T3 app already answers the question | 4.1, 11 |
| Q6 | How does the design meet a $30–50/month target without paying for idle time? | **Resolved 2026-12-04:** an on-instance idle stop after 45 minutes, smaller volumes (20 + 40 GB), 7-day snapshots, and a $40 budget with early alerts. Stay on on-demand `t4g.large`. | The nightly-only design billed every evening after a short session. Spot and smaller instances were weighed and rejected (section 9). | 3.1, 4.5, 7, 9 |

Settled during the 2026-12-02 review:

- The deploy profile comes from `AWS_PROFILE`; no profile name is committed. The target account must be CDK-bootstrapped in `us-east-1`.
- Availability Zone is `us-east-1a`.
- Root volume is 30 GB (cut to 20 GB, with a 40 GB data volume, in the 2026-12-04 cost review).
- T3 Code is reached through T3 Connect (Q1); Tailscale carries SSH only and needs no operator permission.
- Snapshots run through DLM at 09:30 UTC.
- The OS stays on Ubuntu 24.04 LTS.
- The budget notification email is passed at deploy time, not committed.

## 16. Reference documentation

- [AWS CDK EC2 module](https://docs.aws.amazon.com/cdk/api/v2/docs/aws-cdk-lib.aws_ec2-readme.html)
- [Amazon EBS volumes](https://docs.aws.amazon.com/ebs/latest/userguide/ebs-volumes.html)
- [AWS Systems Manager Session Manager](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager.html)
- [EventBridge Scheduler schedule types](https://docs.aws.amazon.com/scheduler/latest/UserGuide/schedule-types.html)
- [Lambda Function URL authentication](https://docs.aws.amazon.com/lambda/latest/dg/urls-auth.html)
- [EC2 IAM actions and resource types](https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazonec2.html)
- [EC2 burstable performance instances](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/burstable-performance-instances.html)
- [Tailscale documentation](https://tailscale.com/kb/)
- [Tailscale SSH](https://tailscale.com/kb/1193/tailscale-ssh)
- [Amazon Data Lifecycle Manager](https://docs.aws.amazon.com/ebs/latest/userguide/snapshot-lifecycle.html)
- [T3 Code source repository](https://github.com/pingdotgg/t3code)
- [T3 Code install and CLI](https://github.com/pingdotgg/t3code/blob/main/docs/user/install.md)
- [T3 Code remote access and T3 Connect](https://github.com/pingdotgg/t3code/blob/main/docs/user/remote-access.md)
- [T3 Code background service](https://github.com/pingdotgg/t3code/blob/main/docs/user/background-service.md)

---

**Status:** Architecture specification, reviewed 2026-12-02. All design questions are resolved (section 15). Phases 1 and 2 are built and tested; nothing is deployed. The bootstrap commands, T3 Code service configuration, cost assumptions, and recovery workflow require validation during implementation.
