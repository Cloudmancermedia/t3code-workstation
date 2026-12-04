import { Construct } from 'constructs';
import { CfnOutput, Stack, StackProps } from 'aws-cdk-lib';
import { CfnBudget } from 'aws-cdk-lib/aws-budgets';
import { MachineImage } from 'aws-cdk-lib/aws-ec2';
import { WorkstationConfig } from '../config/workstation-config';
import { BackupPolicy } from './constructs/backup-policy';
import { PersistentStorage } from './constructs/persistent-storage';
import { PowerController } from './constructs/power-controller';
import { Workstation } from './constructs/workstation';

export const UBUNTU_AMI_PARAMETER =
  '/aws/service/canonical/ubuntu/server/24.04/stable/current/arm64/hvm/ebs-gp3/ami-id';

export interface WorkstationStackProps extends StackProps {
  config: WorkstationConfig;
  budgetEmail: string;
}

export class WorkstationStack extends Stack {
  constructor(scope: Construct, id: string, props: WorkstationStackProps) {
    super(scope, id, { terminationProtection: true, ...props });
    const { config } = props;

    // Resolved once and cached in cdk.context.json, so AMI updates are deliberate.
    const machineImage = MachineImage.fromSsmParameter(UBUNTU_AMI_PARAMETER, { cachedInContext: true });

    const storage = new PersistentStorage(this, 'Storage', { config });
    const workstation = new Workstation(this, 'Workstation', {
      config,
      machineImage,
      dataVolumeId: storage.volume.volumeId,
    });
    storage.attachTo(workstation.instance);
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
}
