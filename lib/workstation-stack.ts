import { Construct } from 'constructs';
import { CfnOutput, Stack, StackProps, Validations } from 'aws-cdk-lib';
import { CfnBudget } from 'aws-cdk-lib/aws-budgets';
import { MachineImage } from 'aws-cdk-lib/aws-ec2';
import { WorkstationConfig } from '../config/workstation-config';
import { BackupPolicy } from './constructs/backup-policy';
import { PersistentStorage } from './constructs/persistent-storage';
import { PowerController } from './constructs/power-controller';
import { Workstation } from './constructs/workstation';

export interface WorkstationStackProps extends StackProps {
  config: WorkstationConfig;
  budgetEmail: string;
}

export class WorkstationStack extends Stack {
  private readonly pinnedAvailabilityZone: string;

  constructor(scope: Construct, id: string, props: WorkstationStackProps) {
    super(scope, id, { terminationProtection: true, ...props });
    const { config } = props;
    this.pinnedAvailabilityZone = config.availabilityZone;

    // Pinned in config rather than looked up, so synth needs no account-specific context file.
    const machineImage = MachineImage.genericLinux({ [config.region]: config.amiId });

    const storage = new PersistentStorage(this, 'Storage', { config });
    const workstation = new Workstation(this, 'Workstation', {
      config,
      machineImage,
      dataVolumeId: storage.volume.volumeId,
    });
    storage.attachTo(workstation.instance);
    Validations.of(workstation.instance).acknowledge({
      id: 'CloudFormation-Validate::W9010',
      reason: 'The AMI is pinned in config on purpose: changing it replaces the instance.',
    });
    new BackupPolicy(this, 'Backup', { config });
    const power = new PowerController(this, 'PowerController', { config, instance: workstation.instance });

    new CfnBudget(this, 'Budget', {
      budget: {
        budgetName: 't3-workstation-monthly',
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: { amount: config.budget.monthlyLimitUsd, unit: 'USD' },
      },
      notificationsWithSubscribers: [
        ...config.budget.actualAlertPercents.map((threshold) => ({
          notification: { notificationType: 'ACTUAL', comparisonOperator: 'GREATER_THAN', threshold },
          subscribers: [{ subscriptionType: 'EMAIL', address: props.budgetEmail }],
        })),
        {
          notification: { notificationType: 'FORECASTED', comparisonOperator: 'GREATER_THAN', threshold: 100 },
          subscribers: [{ subscriptionType: 'EMAIL', address: props.budgetEmail }],
        },
      ],
    });

    new CfnOutput(this, 'InstanceId', { value: workstation.instance.instanceId });
    new CfnOutput(this, 'DataVolumeId', { value: storage.volume.volumeId });
    new CfnOutput(this, 'PowerControllerUrl', { value: power.url });
    new CfnOutput(this, 'TokenSecretName', { value: power.tokenSecret.secretName });
  }

  /**
   * The workstation lives in one configured AZ. Overriding this keeps the VPC's AZ check
   * from looking up the account's zones, which would need an account-specific context file.
   */
  get availabilityZones(): string[] {
    return [this.pinnedAvailabilityZone];
  }
}
