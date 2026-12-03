import { Construct } from 'constructs';
import { RemovalPolicy, Size, Tags } from 'aws-cdk-lib';
import { CfnVolumeAttachment, EbsDeviceVolumeType, Instance, Volume } from 'aws-cdk-lib/aws-ec2';
import { BACKUP_TAG, WorkstationConfig } from '../../config/workstation-config';

export interface PersistentStorageProps {
  config: WorkstationConfig;
}

/**
 * The retained development volume, mounted at /home/ubuntu by scripts/mount-storage.sh.
 * It outlives the instance; replacing the instance is a manual procedure (spec 3.1).
 */
export class PersistentStorage extends Construct {
  readonly volume: Volume;
  /** Device name requested at attach time. On Nitro instances it appears as an NVMe device. */
  static readonly DEVICE = '/dev/sdf';

  constructor(scope: Construct, id: string, props: PersistentStorageProps) {
    super(scope, id);

    this.volume = new Volume(this, 'DataVolume', {
      availabilityZone: props.config.availabilityZone,
      size: Size.gibibytes(props.config.dataVolumeGb),
      volumeType: EbsDeviceVolumeType.GP3,
      encrypted: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    Tags.of(this.volume).add(BACKUP_TAG.key, BACKUP_TAG.value);
  }

  attachTo(instance: Instance): void {
    new CfnVolumeAttachment(this, 'Attachment', {
      instanceId: instance.instanceId,
      volumeId: this.volume.volumeId,
      device: PersistentStorage.DEVICE,
    });
  }
}
