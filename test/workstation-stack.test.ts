import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { WorkstationStack, UBUNTU_AMI_PARAMETER } from '../lib/workstation-stack';
import { BACKUP_TAG, HOLD_TAG_KEY, workstationConfig } from '../config/workstation-config';

const ACCOUNT = '123456789012';
const REGION = 'us-east-1';

const TEST_CONTEXT = {
  // Skip esbuild bundling in unit tests; `cdk synth` still bundles.
  'aws:cdk:bundling-stacks': [],
  [`availability-zones:account=${ACCOUNT}:region=${REGION}`]: ['us-east-1a', 'us-east-1b', 'us-east-1c'],
  [`ssm:account=${ACCOUNT}:parameterName=${UBUNTU_AMI_PARAMETER}:region=${REGION}`]: 'ami-0123456789abcdef0',
};

function synth(): Template {
  const app = new App({
    context: TEST_CONTEXT,
  });
  const stack = new WorkstationStack(app, 'TestWorkstation', {
    env: { account: ACCOUNT, region: REGION },
    config: workstationConfig,
    budgetEmail: 'budget@example.com',
  });
  return Template.fromStack(stack);
}

const template = synth();

/** Policy statements attached to the power controller's role. */
function powerControllerStatements(): any[] {
  const policies = template.findResources('AWS::IAM::Policy');
  return Object.entries(policies)
    .filter(([id]) => id.startsWith('PowerController'))
    .flatMap(([, p]: [string, any]) => p.Properties.PolicyDocument.Statement);
}

describe('network isolation', () => {
  test('VPC has one public subnet in the pinned AZ and no NAT gateway', () => {
    template.resourceCountIs('AWS::EC2::NatGateway', 0);
    template.resourceCountIs('AWS::EC2::Subnet', 1);
    template.hasResourceProperties('AWS::EC2::Subnet', {
      AvailabilityZone: 'us-east-1a',
      MapPublicIpOnLaunch: true,
    });
  });

  test('workstation security group has no inbound rules', () => {
    template.resourceCountIs('AWS::EC2::SecurityGroupIngress', 0);
    const groups = template.findResources('AWS::EC2::SecurityGroup');
    for (const group of Object.values(groups) as any[]) {
      expect(group.Properties.SecurityGroupIngress ?? []).toEqual([]);
    }
  });
});

describe('instance', () => {
  test('is a t4g.large with Unlimited credits, termination protection, and a public IP', () => {
    template.hasResourceProperties('AWS::EC2::Instance', {
      InstanceType: 't4g.large',
      AvailabilityZone: 'us-east-1a',
      DisableApiTermination: true,
      CreditSpecification: { CPUCredits: 'unlimited' },
      ImageId: 'ami-0123456789abcdef0',
    });
  });

  test('requires IMDSv2', () => {
    template.hasResourceProperties('AWS::EC2::LaunchTemplate', {
      LaunchTemplateData: { MetadataOptions: { HttpTokens: 'required' } },
    });
  });

  test('has a 30 GB encrypted gp3 root volume', () => {
    template.hasResourceProperties('AWS::EC2::Instance', {
      BlockDeviceMappings: [
        {
          DeviceName: '/dev/sda1',
          Ebs: Match.objectLike({ VolumeSize: 30, VolumeType: 'gp3', Encrypted: true }),
        },
      ],
    });
  });

  test('role allows Session Manager and nothing for EC2 power or tags', () => {
    template.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: Match.objectLike({
        Statement: [Match.objectLike({ Principal: { Service: 'ec2.amazonaws.com' } })],
      }),
      ManagedPolicyArns: Match.arrayWith([
        Match.objectLike({ 'Fn::Join': Match.arrayWith([Match.arrayWith([':iam::aws:policy/AmazonSSMManagedInstanceCore'])]) }),
      ]),
    });
    // Only the power controller may start, stop, or tag the instance.
    const policies = template.findResources('AWS::IAM::Policy');
    for (const [id, policy] of Object.entries(policies) as [string, any][]) {
      if (id.startsWith('PowerController')) continue;
      const actions = JSON.stringify(policy.Properties.PolicyDocument.Statement);
      expect(actions).not.toMatch(/ec2:(Start|Stop)Instances|ec2:CreateTags/);
    }
  });
});

describe('bootstrap', () => {
  function userData(): string {
    const instance = Object.values(template.findResources('AWS::EC2::Instance'))[0] as any;
    return JSON.stringify(instance.Properties.UserData);
  }

  test('user data downloads the scripts asset and runs bootstrap with the data volume ID', () => {
    const ud = userData();
    expect(ud).toContain('aws s3 cp --region us-east-1 s3://');
    expect(ud).toContain('/opt/workstation/bootstrap.sh');
    expect(ud).toMatch(/VOLUME_ID=/);
    expect(ud).toMatch(/"Ref":"StorageDataVolume[A-Z0-9]+"/);
  });

  test('user data logs to a file and stops on the first error', () => {
    const ud = userData();
    expect(ud).toContain('set -euo pipefail');
    expect(ud).toContain('/var/log/workstation-bootstrap.log');
  });

  test('instance role can read the scripts asset', () => {
    const policies = template.findResources('AWS::IAM::Policy');
    const instancePolicy = Object.entries(policies).find(([id]) => id.startsWith('WorkstationInstance'));
    expect(instancePolicy).toBeDefined();
    const statements = JSON.stringify((instancePolicy![1] as any).Properties.PolicyDocument.Statement);
    expect(statements).toContain('s3:GetObject');
    expect(statements).not.toMatch(/s3:PutObject|s3:DeleteObject/);
  });
});

describe('persistent storage', () => {
  test('data volume is 50 GB encrypted gp3, retained, in the instance AZ, and tagged for backup', () => {
    template.hasResource('AWS::EC2::Volume', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: Match.objectLike({
        Size: 50,
        VolumeType: 'gp3',
        Encrypted: true,
        AvailabilityZone: 'us-east-1a',
        Tags: Match.arrayWith([{ Key: BACKUP_TAG.key, Value: BACKUP_TAG.value }]),
      }),
    });
  });

  test('data volume is attached to the instance', () => {
    template.hasResourceProperties('AWS::EC2::VolumeAttachment', {
      Device: '/dev/sdf',
      InstanceId: { Ref: Match.stringLikeRegexp('Instance') },
      VolumeId: { Ref: Match.stringLikeRegexp('DataVolume') },
    });
  });
});

describe('backups', () => {
  test('DLM snapshots the tagged volume daily at 09:30 UTC and keeps 14 days', () => {
    template.hasResourceProperties('AWS::DLM::LifecyclePolicy', {
      State: 'ENABLED',
      PolicyDetails: Match.objectLike({
        ResourceTypes: ['VOLUME'],
        TargetTags: [{ Key: BACKUP_TAG.key, Value: BACKUP_TAG.value }],
        Schedules: [
          Match.objectLike({
            CreateRule: { CronExpression: 'cron(30 9 * * ? *)' },
            RetainRule: { Interval: 14, IntervalUnit: 'DAYS' },
          }),
        ],
      }),
    });
  });
});

describe('power controller', () => {
  test('is an ARM64 Node.js function with 128 MB, 10 s timeout, and reserved concurrency', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Architectures: ['arm64'],
      MemorySize: 128,
      Timeout: 10,
      ReservedConcurrentExecutions: 2,
      Runtime: Match.stringLikeRegexp('^nodejs'),
      Environment: {
        Variables: Match.objectLike({
          INSTANCE_ID: { Ref: Match.stringLikeRegexp('Instance') },
          TOKEN_SECRET_ARN: { Ref: Match.stringLikeRegexp('Token') },
        }),
      },
    });
  });

  test('Function URL uses auth type NONE', () => {
    template.hasResourceProperties('AWS::Lambda::Url', { AuthType: 'NONE' });
  });

  test('public invoke permission only applies through the Function URL', () => {
    const perms = Object.values(template.findResources('AWS::Lambda::Permission')) as any[];
    const publicPerms = perms.filter((p) => p.Properties.Principal === '*');
    expect(publicPerms.length).toBeGreaterThan(0);
    for (const p of publicPerms) {
      const viaUrl =
        p.Properties.Action === 'lambda:InvokeFunctionUrl' ||
        p.Properties.InvokedViaFunctionUrl === true;
      expect(viaUrl).toBe(true);
    }
  });

  test('start and stop are scoped to the workstation instance ARN', () => {
    const statements = powerControllerStatements();
    const power = statements.find((s) => JSON.stringify(s.Action).includes('ec2:StartInstances'));
    expect(power).toBeDefined();
    expect(power.Action).toEqual(['ec2:StartInstances', 'ec2:StopInstances']);
    expect(JSON.stringify(power.Resource)).toContain(':instance/');
    expect(power.Resource).not.toBe('*');
  });

  test('tagging is scoped to the instance and the hold tag key', () => {
    const statements = powerControllerStatements();
    const tags = statements.find((s) => JSON.stringify(s.Action).includes('ec2:CreateTags'));
    expect(tags).toBeDefined();
    expect(tags.Action).toEqual(['ec2:CreateTags', 'ec2:DeleteTags']);
    expect(JSON.stringify(tags.Resource)).toContain(':instance/');
    expect(tags.Condition).toEqual({ 'ForAllValues:StringEquals': { 'aws:TagKeys': [HOLD_TAG_KEY] } });
  });

  test('describe is the only wildcard-resource EC2 action', () => {
    const statements = powerControllerStatements();
    const wildcard = statements.filter((s) => s.Resource === '*');
    expect(wildcard.map((s) => s.Action)).toEqual(['ec2:DescribeInstances']);
  });

  test('can read only its token secret', () => {
    const statements = powerControllerStatements();
    const secret = statements.find((s) => JSON.stringify(s.Action).includes('secretsmanager:GetSecretValue'));
    expect(secret).toBeDefined();
    expect(secret.Resource.Ref).toMatch(/Token/);
  });
});

describe('nightly shutdown', () => {
  test('runs at 02:00 America/Denver and sends a stop action to the controller', () => {
    template.hasResourceProperties('AWS::Scheduler::Schedule', {
      ScheduleExpression: 'cron(0 2 * * ? *)',
      ScheduleExpressionTimezone: 'America/Denver',
      FlexibleTimeWindow: { Mode: 'OFF' },
      Target: Match.objectLike({
        Arn: { 'Fn::GetAtt': [Match.stringLikeRegexp('PowerController'), 'Arn'] },
        Input: JSON.stringify({ action: 'stop' }),
      }),
    });
  });
});

describe('cost guardrails', () => {
  test('monthly budget of $65 emails the configured address', () => {
    template.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: Match.objectLike({
        BudgetLimit: { Amount: 65, Unit: 'USD' },
        TimeUnit: 'MONTHLY',
        BudgetType: 'COST',
      }),
      NotificationsWithSubscribers: Match.arrayWith([
        Match.objectLike({
          Subscribers: [{ SubscriptionType: 'EMAIL', Address: 'budget@example.com' }],
        }),
      ]),
    });
  });
});

describe('stack', () => {
  test('has termination protection on', () => {
    const app = new App({
      context: TEST_CONTEXT,
    });
    const stack = new WorkstationStack(app, 'TP', {
      env: { account: ACCOUNT, region: REGION },
      config: workstationConfig,
      budgetEmail: 'budget@example.com',
    });
    expect(stack.terminationProtection).toBe(true);
  });
});
