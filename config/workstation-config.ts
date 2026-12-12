export interface WorkstationConfig {
  region: string;
  availabilityZone: string;
  vpcCidr: string;
  instanceType: string;
  /**
   * Ubuntu 24.04 arm64 AMI, pinned so an AMI change is a deliberate edit (it replaces the
   * instance). Current ID: `aws ssm get-parameter --region us-east-1 --name
   * /aws/service/canonical/ubuntu/server/24.04/stable/current/arm64/hvm/ebs-gp3/ami-id`.
   */
  amiId: string;
  rootVolumeGb: number;
  dataVolumeGb: number;
  shutdown: {
    /** Local time in the schedule's timezone. */
    hour: number;
    minute: number;
    timezone: string;
  };
  backup: {
    /** DLM schedules run in UTC; 09:30 UTC is always after the 01:30 Denver shutdown. */
    cronUtc: string;
    retentionDays: number;
  };
  budget: {
    monthlyLimitUsd: number;
    /** Percentages of the limit that send an email when actual spend passes them. */
    actualAlertPercents: number[];
  };
  /** Longest shutdown hold the power controller accepts, in hours. */
  maxHoldHours: number;
  /**
   * Minutes with no sign of use before the instance stops itself (scripts/idle-shutdown.sh).
   * 0 turns it off and leaves only the nightly stop.
   */
  idleMinutes: number;
  /**
   * AWS managed policies attached to the instance role, by name after `policy/` (for example
   * `ReadOnlyAccess` or `job-function/ViewOnlyAccess`). Every agent on the box can use them,
   * with no login and no MFA. Override per account with `-c instanceManagedPolicies=A,B`.
   */
  instanceManagedPolicies: string[];
}

export const workstationConfig: WorkstationConfig = {
  region: 'us-east-1',
  availabilityZone: 'us-east-1a',
  vpcCidr: '10.40.0.0/16',
  instanceType: 't4g.large',
  // ubuntu-noble-24.04-arm64-server-20261211
  amiId: 'ami-03e203d606963c02c',
  // For new stacks. EBS volumes can't shrink, so a stack first deployed with larger sizes
  // (30 and 50 GB before 2026-12-04) must keep them.
  rootVolumeGb: 20,
  dataVolumeGb: 40,
  // 01:30 happens every night; 02:00 doesn't exist on the spring-forward night.
  shutdown: { hour: 1, minute: 30, timezone: 'America/Denver' },
  backup: { cronUtc: 'cron(30 9 * * ? *)', retentionDays: 7 },
  budget: { monthlyLimitUsd: 40, actualAlertPercents: [50, 80, 100] },
  maxHoldHours: 72,
  idleMinutes: 45,
  instanceManagedPolicies: [],
};

/** Tag the scheduled stop reads to decide whether to skip. Value: ISO-8601 UTC timestamp. */
export const HOLD_TAG_KEY = 'workstation:shutdown-hold-until';

/** Tag DLM uses to find the data volume. */
export const BACKUP_TAG = { key: 'workstation:backup', value: 'daily' };
