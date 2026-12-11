import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { WorkstationStack } from '../lib/workstation-stack';
import { BACKUP_TAG, HOLD_TAG_KEY, workstationConfig } from '../config/workstation-config';

const ACCOUNT = '123456789012';
const REGION = 'us-east-1';

// No lookup context: the stack must synth without account lookups, so no
// account-specific cdk.context.json is needed in this public repo.
const TEST_CONTEXT = {
  // Skip esbuild bundling in unit tests; `cdk synth` still bundles.
  'aws:cdk:bundling-stacks': [],
};

const app = new App({ context: TEST_CONTEXT });
const stack = new WorkstationStack(app, 'TestWorkstation', {
  env: { account: ACCOUNT, region: REGION },
  config: workstationConfig,
  budgetEmail: 'budget@example.com',
});
const template = Template.fromStack(stack);

describe('synthesis', () => {
  test('needs no context lookups', () => {
    expect(app.synth().manifest.missing ?? []).toEqual([]);
  });
});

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
      ImageId: workstationConfig.amiId,
    });
  });

  test('requires IMDSv2, keeps metadata off container networks, and exposes tags', () => {
    template.hasResourceProperties('AWS::EC2::Instance', {
      MetadataOptions: {
        HttpTokens: 'required',
        // Hop limit 1: Docker containers on bridge networks can't reach the instance role.
        HttpPutResponseHopLimit: 1,
        // The idle shutdown reads the hold tag from metadata, so the role needs no EC2 read access.
        InstanceMetadataTags: 'enabled',
      },
    });
  });

  test('stops, not terminates, when the OS shuts down', () => {
    template.hasResourceProperties('AWS::EC2::Instance', { InstanceInitiatedShutdownBehavior: 'stop' });
  });

  test('has a 20 GB encrypted gp3 root volume', () => {
    template.hasResourceProperties('AWS::EC2::Instance', {
      BlockDeviceMappings: [
        {
          DeviceName: '/dev/sda1',
          Ebs: Match.objectLike({ VolumeSize: 20, VolumeType: 'gp3', Encrypted: true }),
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

describe('AWS access for agents', () => {
  const managedPolicyNames = (t: Template) =>
    JSON.stringify(Object.values(t.findResources('AWS::IAM::Role')).map((r: any) => r.Properties.ManagedPolicyArns));

  test('by default the instance role gets no AWS managed policy beyond Session Manager', () => {
    expect(workstationConfig.instanceManagedPolicies).toEqual([]);
    expect(managedPolicyNames(template)).not.toMatch(/ReadOnlyAccess/);
  });

  test('attaches each policy in instanceManagedPolicies to the instance role', () => {
    const app2 = new App({ context: TEST_CONTEXT });
    const stack2 = new WorkstationStack(app2, 'TestWorkstationWithAccess', {
      env: { account: ACCOUNT, region: REGION },
      config: { ...workstationConfig, instanceManagedPolicies: ['ReadOnlyAccess', 'job-function/ViewOnlyAccess'] },
      budgetEmail: 'budget@example.com',
    });
    const t2 = Template.fromStack(stack2);
    t2.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: Match.objectLike({
        Statement: [Match.objectLike({ Principal: { Service: 'ec2.amazonaws.com' } })],
      }),
      ManagedPolicyArns: Match.arrayWith([
        Match.objectLike({ 'Fn::Join': Match.arrayWith([Match.arrayWith([':iam::aws:policy/AmazonSSMManagedInstanceCore'])]) }),
        Match.objectLike({ 'Fn::Join': Match.arrayWith([Match.arrayWith([':iam::aws:policy/ReadOnlyAccess'])]) }),
        Match.objectLike({ 'Fn::Join': Match.arrayWith([Match.arrayWith([':iam::aws:policy/job-function/ViewOnlyAccess'])]) }),
      ]),
    });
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

  test('user data passes the idle shutdown settings to bootstrap', () => {
    const ud = userData();
    expect(ud).toContain(`IDLE_MINUTES=${workstationConfig.idleMinutes}`);
    expect(ud).toContain(`HOLD_TAG_KEY=${HOLD_TAG_KEY}`);
  });

  test('user data logs to a file and stops on the first error', () => {
    const ud = userData();
    expect(ud).toContain('set -euo pipefail');
    expect(ud).toContain('/var/log/workstation-bootstrap.log');
  });

  test('instance role can read the scripts object and nothing else in the assets bucket', () => {
    const policies = template.findResources('AWS::IAM::Policy');
    const instancePolicy = Object.entries(policies).find(([id]) => id.startsWith('WorkstationInstance'));
    expect(instancePolicy).toBeDefined();
    const statements = (instancePolicy![1] as any).Properties.PolicyDocument.Statement as any[];
    expect(statements).toHaveLength(1);
    expect(statements[0].Action).toBe('s3:GetObject');
    // One object key (a content hash + .zip), not the bucket or a wildcard.
    const resource = JSON.stringify(statements[0].Resource);
    expect(resource).toMatch(/\/[0-9a-f]{64}\.zip/);
    expect(resource).not.toContain('*');
  });
});

describe('persistent storage', () => {
  test('data volume is 40 GB encrypted gp3, retained, in the instance AZ, and tagged for backup', () => {
    template.hasResource('AWS::EC2::Volume', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: Match.objectLike({
        Size: 40,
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
  test('DLM snapshots the tagged volume daily at 09:30 UTC and keeps 7 days', () => {
    template.hasResourceProperties('AWS::DLM::LifecyclePolicy', {
      State: 'ENABLED',
      PolicyDetails: Match.objectLike({
        ResourceTypes: ['VOLUME'],
        TargetTags: [{ Key: BACKUP_TAG.key, Value: BACKUP_TAG.value }],
        Schedules: [
          Match.objectLike({
            CreateRule: { CronExpression: 'cron(30 9 * * ? *)' },
            RetainRule: { Interval: 7, IntervalUnit: 'DAYS' },
          }),
        ],
      }),
    });
  });
});

describe('power controller', () => {
  test('is an ARM64 Node.js function with 128 MB and a 10 s timeout', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Architectures: ['arm64'],
      MemorySize: 128,
      Timeout: 10,
      Runtime: Match.stringLikeRegexp('^nodejs'),
      Environment: {
        Variables: Match.objectLike({
          INSTANCE_ID: { Ref: Match.stringLikeRegexp('Instance') },
          TOKEN_SECRET_ARN: { Ref: Match.stringLikeRegexp('Token') },
        }),
      },
    });
  });

  test('reserves no concurrency, which new accounts with a low limit would reject', () => {
    const fns = Object.values(template.findResources('AWS::Lambda::Function')) as any[];
    for (const fn of fns) expect(fn.Properties.ReservedConcurrentExecutions).toBeUndefined();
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
  // 01:30 exists every day; 02:00 is skipped on the spring-forward night.
  test('runs at 01:30 America/Denver and sends a stop action to the controller', () => {
    template.hasResourceProperties('AWS::Scheduler::Schedule', {
      ScheduleExpression: 'cron(30 1 * * ? *)',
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
  test('monthly budget of $40 emails the configured address', () => {
    template.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: Match.objectLike({
        BudgetLimit: { Amount: 40, Unit: 'USD' },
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

  test('alerts on actual spend at 50, 80, and 100 percent, and on a forecast over 100', () => {
    const budget = Object.values(template.findResources('AWS::Budgets::Budget'))[0] as any;
    const alerts = budget.Properties.NotificationsWithSubscribers.map(
      (n: any) => `${n.Notification.NotificationType}:${n.Notification.Threshold}`,
    );
    expect(alerts.sort()).toEqual(['ACTUAL:100', 'ACTUAL:50', 'ACTUAL:80', 'FORECASTED:100']);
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
