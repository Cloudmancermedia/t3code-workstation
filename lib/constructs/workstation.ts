import { Construct } from 'constructs';
import {
  BlockDeviceVolume,
  CpuCredits,
  EbsDeviceVolumeType,
  IMachineImage,
  Instance,
  InstanceType,
  IpAddresses,
  SecurityGroup,
  SubnetType,
  Vpc,
} from 'aws-cdk-lib/aws-ec2';
import { WorkstationConfig } from '../../config/workstation-config';

export interface WorkstationProps {
  config: WorkstationConfig;
  machineImage: IMachineImage;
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

    this.instance = new Instance(this, 'Instance', {
      vpc,
      vpcSubnets: { subnetType: SubnetType.PUBLIC },
      availabilityZone: config.availabilityZone,
      securityGroup,
      instanceType: new InstanceType(config.instanceType),
      machineImage: props.machineImage,
      creditSpecification: CpuCredits.UNLIMITED,
      requireImdsv2: true,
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
  }
}
