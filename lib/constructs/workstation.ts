import * as path from 'node:path';
import { Construct } from 'constructs';
import { Stack } from 'aws-cdk-lib';
import {
  BlockDeviceVolume,
  CpuCredits,
  EbsDeviceVolumeType,
  HttpTokens,
  IMachineImage,
  InstanceInitiatedShutdownBehavior,
  Instance,
  InstanceType,
  IpAddresses,
  SecurityGroup,
  SubnetType,
  UserData,
  Vpc,
} from 'aws-cdk-lib/aws-ec2';
import { ManagedPolicy, PolicyStatement } from 'aws-cdk-lib/aws-iam';
import { Asset } from 'aws-cdk-lib/aws-s3-assets';
import { HOLD_TAG_KEY, WorkstationConfig } from '../../config/workstation-config';

export interface WorkstationProps {
  config: WorkstationConfig;
  machineImage: IMachineImage;
  /** Passed to bootstrap so it mounts the right volume. */
  dataVolumeId: string;
}

/** Dedicated VPC, outbound-only security group, and the EC2 instance. */
export class Workstation extends Construct {
  readonly instance: Instance;

  constructor(scope: Construct, id: string, props: WorkstationProps) {
    super(scope, id);
    const { config } = props;

    const vpc = new Vpc(this, 'Vpc', {
      ipAddresses: IpAddresses.cidr(config.vpcCidr),
      availabilityZones: [config.availabilityZone],
      natGateways: 0,
      subnetConfiguration: [{ name: 'public', subnetType: SubnetType.PUBLIC, cidrMask: 24 }],
    });

    // No ingress rules: Tailscale and T3 Connect connect outbound, Session Manager is the fallback.
    const securityGroup = new SecurityGroup(this, 'SecurityGroup', {
      vpc,
      description: 'T3 Code workstation: outbound only',
      allowAllOutbound: true,
    });

    // scripts/ is zipped into an asset; user data downloads and runs it on first boot.
    // Changing a script changes the user data, and CloudFormation then restarts (not replaces)
    // the instance. Re-run bootstrap afterwards with `sudo workstation-bootstrap`.
    const scripts = new Asset(this, 'Scripts', { path: path.join(__dirname, '../../scripts') });
    const region = Stack.of(this).region;
    const userData = UserData.forLinux({ shebang: '#!/bin/bash' });
    userData.addCommands(
      'set -euo pipefail',
      'exec > >(tee -a /var/log/workstation-bootstrap.log) 2>&1',
      'export DEBIAN_FRONTEND=noninteractive',
      // Install AWS CLI v2 if the AMI lacks it; it fetches the asset.
      'if ! command -v aws >/dev/null; then',
      // cloud-init's own apt runs can hold the dpkg lock at first boot; wait rather than fail.
      '  apt-get -o DPkg::Lock::Timeout=600 update -q',
      '  apt-get -o DPkg::Lock::Timeout=600 install -y -q unzip curl',
      '  curl -fsSL https://awscli.amazonaws.com/awscli-exe-linux-aarch64.zip -o /tmp/awscliv2.zip',
      '  rm -rf /tmp/aws && unzip -q /tmp/awscliv2.zip -d /tmp && /tmp/aws/install --update',
      'fi',
      `aws s3 cp --region ${region} s3://${scripts.s3BucketName}/${scripts.s3ObjectKey} /tmp/workstation-scripts.zip`,
      'rm -rf /opt/workstation && mkdir -p /opt/workstation',
      'unzip -q /tmp/workstation-scripts.zip -d /opt/workstation',
      `VOLUME_ID=${props.dataVolumeId} IDLE_MINUTES=${config.idleMinutes} HOLD_TAG_KEY=${HOLD_TAG_KEY} bash /opt/workstation/bootstrap.sh`,
    );

    this.instance = new Instance(this, 'Instance', {
      vpc,
      vpcSubnets: { subnetType: SubnetType.PUBLIC },
      availabilityZone: config.availabilityZone,
      securityGroup,
      instanceType: new InstanceType(config.instanceType),
      machineImage: props.machineImage,
      userData,
      creditSpecification: CpuCredits.UNLIMITED,
      httpTokens: HttpTokens.REQUIRED,
      // One hop: processes on the host reach metadata, Docker bridge containers don't.
      httpPutResponseHopLimit: 1,
      // The idle shutdown reads the hold tag from metadata instead of calling the EC2 API.
      instanceMetadataTags: true,
      // An OS shutdown (the idle shutdown, or `sudo poweroff`) stops the instance and keeps it.
      instanceInitiatedShutdownBehavior: InstanceInitiatedShutdownBehavior.STOP,
      disableApiTermination: true,
      ssmSessionPermissions: true,
      blockDevices: [
        {
          // Canonical's Ubuntu AMIs use /dev/sda1 as the root device.
          deviceName: '/dev/sda1',
          volume: BlockDeviceVolume.ebs(config.rootVolumeGb, {
            volumeType: EbsDeviceVolumeType.GP3,
            encrypted: true,
            deleteOnTermination: true,
          }),
        },
      ],
    });
    // Read the one scripts object, not the whole CDK assets bucket.
    this.instance.addToRolePolicy(
      new PolicyStatement({ actions: ['s3:GetObject'], resources: [scripts.bucket.arnForObjects(scripts.s3ObjectKey)] }),
    );
    for (const name of config.instanceManagedPolicies) {
      this.instance.role.addManagedPolicy(ManagedPolicy.fromAwsManagedPolicyName(name));
    }
  }
}
