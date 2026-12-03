import { Construct } from 'constructs';
import { CfnLifecyclePolicy } from 'aws-cdk-lib/aws-dlm';
import { ManagedPolicy, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { BACKUP_TAG, WorkstationConfig } from '../../config/workstation-config';

export interface BackupPolicyProps {
  config: WorkstationConfig;
}

/** Daily DLM snapshots of every volume carrying the backup tag. */
export class BackupPolicy extends Construct {
  constructor(scope: Construct, id: string, props: BackupPolicyProps) {
    super(scope, id);

    const role = new Role(this, 'Role', {
      assumedBy: new ServicePrincipal('dlm.amazonaws.com'),
      managedPolicies: [ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSDataLifecycleManagerServiceRole')],
    });

    new CfnLifecyclePolicy(this, 'Policy', {
      description: 'T3 workstation daily data volume snapshots',
      state: 'ENABLED',
      executionRoleArn: role.roleArn,
      policyDetails: {
        policyType: 'EBS_SNAPSHOT_MANAGEMENT',
        resourceTypes: ['VOLUME'],
        targetTags: [{ key: BACKUP_TAG.key, value: BACKUP_TAG.value }],
        schedules: [
          {
            name: 'daily',
            copyTags: true,
            createRule: { cronExpression: props.config.backup.cronUtc },
            retainRule: { interval: props.config.backup.retentionDays, intervalUnit: 'DAYS' },
          },
        ],
      },
    });
  }
}
