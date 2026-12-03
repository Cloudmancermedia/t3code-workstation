import * as path from 'node:path';
import { Construct } from 'constructs';
import { Duration, Stack, TimeZone } from 'aws-cdk-lib';
import { Instance } from 'aws-cdk-lib/aws-ec2';
import { PolicyStatement } from 'aws-cdk-lib/aws-iam';
import { Architecture, FunctionUrlAuthType, Runtime } from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import { Schedule, ScheduleExpression, ScheduleTargetInput } from 'aws-cdk-lib/aws-scheduler';
import { LambdaInvoke } from 'aws-cdk-lib/aws-scheduler-targets';
import { Secret } from 'aws-cdk-lib/aws-secretsmanager';
import { HOLD_TAG_KEY, WorkstationConfig } from '../../config/workstation-config';

export interface PowerControllerProps {
  config: WorkstationConfig;
  instance: Instance;
}

/** Start/stop/status/hold over a Function URL, plus the nightly scheduled stop. */
export class PowerController extends Construct {
  readonly function: NodejsFunction;
  readonly url: string;
  readonly tokenSecret: Secret;

  constructor(scope: Construct, id: string, props: PowerControllerProps) {
    super(scope, id);
    const { config, instance } = props;

    // 64 alphanumeric characters is about 381 bits, above the spec's 256-bit floor.
    this.tokenSecret = new Secret(this, 'Token', {
      description: 'Bearer token for the T3 workstation power controller',
      generateSecretString: { passwordLength: 64, excludePunctuation: true, includeSpace: false },
    });

    this.function = new NodejsFunction(this, 'Function', {
      entry: path.join(__dirname, '../../lambda/power-controller/handler.ts'),
      runtime: Runtime.NODEJS_24_X,
      architecture: Architecture.ARM_64,
      memorySize: 128,
      timeout: Duration.seconds(10),
      reservedConcurrentExecutions: 2,
      environment: {
        INSTANCE_ID: instance.instanceId,
        TOKEN_SECRET_ARN: this.tokenSecret.secretArn,
        HOLD_TAG_KEY,
        MAX_HOLD_HOURS: String(config.maxHoldHours),
      },
    });
    this.tokenSecret.grantRead(this.function);

    const instanceArn = Stack.of(this).formatArn({
      service: 'ec2',
      resource: 'instance',
      resourceName: instance.instanceId,
    });
    this.function.addToRolePolicy(
      new PolicyStatement({ actions: ['ec2:StartInstances', 'ec2:StopInstances'], resources: [instanceArn] }),
    );
    this.function.addToRolePolicy(
      new PolicyStatement({
        actions: ['ec2:CreateTags', 'ec2:DeleteTags'],
        resources: [instanceArn],
        conditions: { 'ForAllValues:StringEquals': { 'aws:TagKeys': [HOLD_TAG_KEY] } },
      }),
    );
    // DescribeInstances does not support resource-level permissions.
    this.function.addToRolePolicy(new PolicyStatement({ actions: ['ec2:DescribeInstances'], resources: ['*'] }));

    this.url = this.function.addFunctionUrl({ authType: FunctionUrlAuthType.NONE }).url;

    new Schedule(this, 'NightlyShutdown', {
      description: 'Stop the T3 workstation nightly unless a hold is active',
      schedule: ScheduleExpression.cron({
        hour: String(config.shutdown.hour),
        minute: String(config.shutdown.minute),
        timeZone: TimeZone.of(config.shutdown.timezone),
      }),
      target: new LambdaInvoke(this.function, {
        input: ScheduleTargetInput.fromObject({ action: 'stop' }),
        retryAttempts: 2,
      }),
    });
  }
}
