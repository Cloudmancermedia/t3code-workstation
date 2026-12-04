export interface WorkstationConfig {
  region: string;
  availabilityZone: string;
  vpcCidr: string;
  instanceType: string;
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
}

export const workstationConfig: WorkstationConfig = {
  region: 'us-east-1',
  availabilityZone: 'us-east-1a',
  vpcCidr: '10.40.0.0/16',
  instanceType: 't4g.large',
  rootVolumeGb: 20,
  dataVolumeGb: 40,
  // 01:30 happens every night; 02:00 doesn't exist on the spring-forward night.
  shutdown: { hour: 1, minute: 30, timezone: 'America/Denver' },
  backup: { cronUtc: 'cron(30 9 * * ? *)', retentionDays: 7 },
  budget: { monthlyLimitUsd: 40, actualAlertPercents: [50, 80, 100] },
  maxHoldHours: 72,
};

/** Tag the scheduled stop reads to decide whether to skip. Value: ISO-8601 UTC timestamp. */
export const HOLD_TAG_KEY = 'workstation:shutdown-hold-until';

/** Tag DLM uses to find the data volume. */
export const BACKUP_TAG = { key: 'workstation:backup', value: 'daily' };
