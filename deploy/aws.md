# Run Odin-BugReporter on AWS

Use a single EC2 instance with an Elastic IP and an encrypted EBS data volume. Apache accepts HTTPS and forwards requests to Node on `127.0.0.1:4320`. This guide moves BugReporter. It assumes you already have an [Odin server](../integrations/odin/README.md#application-registration) for authentication, project permissions, and mail.

**Why EC2 and EBS?** The [store](../backend/src/store.js) uses [SQLite WAL](https://sqlite.org/wal.html) alongside screenshots and attachments. EBS gives one host a local filesystem. Keep one writer. EFS cannot provide the required WAL semantics, and S3 or RDS would require application changes. This is a single-instance service. Recovery from instance failure takes time.

## 1. Plan the installation

You need access to the AWS account and Region, permission to manage EC2, networking, EBS, and backups, a key pair, and control of the reporting hostname.

- **New installation.** Choose a dedicated DNS name. Replace `reports.example.com` in the installation steps with that name.
- **Migration.** Prefer the existing hostname. Record its DNS records, reduce the TTL, and wait out the previous TTL before the move. Check the size of the entire source data directory. Schedule a maintenance window for the copy and tests. Retain the original server for rollback.

For a modest installation, start with a [t3.large](https://aws.amazon.com/ec2/instance-types/t3/) (2 vCPUs, 8 GiB RAM), a 32 GiB root volume, and a 128 GiB gp3 data volume. Allow room for existing data, uploads, and restores. Monitor CPU credits if document conversion is sustained. Budget for compute, public IPv4, EBS, backups, monitoring, and outbound traffic.

## 2. Launch the instance

1. Select a VPC and a [public subnet](https://docs.aws.amazon.com/vpc/latest/userguide/VPC_Internet_Gateway.html) with a `0.0.0.0/0` route to an internet gateway attached to that VPC. Note the Availability Zone.
2. In **EC2 → Instances → Launch instances**, select a [Canonical Ubuntu Server 24.04 LTS AMI](https://ubuntu.com/aws/docs/aws-how-to/instances/find-ubuntu-images/) for x86-64, the instance type, and an SSH key pair you control. Select the subnet above, encrypt the root volume, and require [IMDSv2](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/configuring-instance-metadata-options.html). You can disable automatic public IP assignment because you will associate an Elastic IP.
3. Attach a dedicated [security group](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/security-group-rules-reference.html) with the inbound TCP rules below. Check all groups attached to the interface, since their grants combine.

| Port | Source | Purpose |
| --- | --- | --- |
| 22 | Administrator's public IP with `/32` | SSH |
| 80 | `0.0.0.0/0` | Certificate validation and HTTPS redirects |
| 443 | Administrator `/32` first, then `0.0.0.0/0` for public use | HTTPS |

Leave port 4320 closed. The instance needs outbound DNS and access to Ubuntu packages, Node.js, GitHub, npm, certificate services, Odin, and any enabled integrations. For private Odin endpoints, verify the VPC's DNS and routes. The app itself needs no AWS access keys. Use an instance role for any monitoring agent.

Launch the instance. Under **EC2 → Elastic IPs**, [allocate a public IPv4 address](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/elastic-ip-addresses-eip.html) and associate it with the instance's primary network interface. Record the address and allocation ID. Keep the allocation if you replace the instance.

## 3. Attach the data volume

In **EC2 → Volumes**, create an [encrypted](https://docs.aws.amazon.com/ebs/latest/userguide/ebs-encryption.html) gp3 volume in the **same Availability Zone** as the instance. Tag it with its purpose and attach it. Under the instance's **Storage** tab, verify [Delete on termination](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/preserving-volumes-on-termination.html) is **No** for the data volume. Record its volume ID and KMS key. Keep the key available to the recovery account or role.

On your workstation, replace the sample address with the Elastic IP and use the key pair selected at launch. Verify the SSH host key before accepting it.

```bash
export TARGET=ubuntu@192.0.2.20
ssh "$TARGET"
```

On the instance, inspect the disks.

```bash
lsblk -o NAME,PATH,SERIAL,SIZE,TYPE,FSTYPE,MOUNTPOINTS
```

On Nitro, match the [NVMe serial number](https://docs.aws.amazon.com/ebs/latest/userguide/identify-nvme-ebs-device.html) to the EBS volume ID, ignoring the hyphen in `vol-…`. The console attachment name, such as `/dev/sdf`, can differ from the Linux device path. Never guess the path from disk order. Stop if the identity is uncertain.

## 4. Install or migrate and switch traffic

Follow the [Ubuntu installation and migration steps](ubuntu.md) through verification. Use the identified data volume and the `ubuntu` SSH target. The steps cover the release, systemd, optional data copy, TLS, and rollback.

At the DNS step, set the hostname's A record to the Elastic IP. If you use [Route 53](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/resource-record-sets-creating.html), edit the record in the existing public hosted zone. Otherwise use your current DNS provider. Resolve stale AAAA records before certificate validation. After the private checks pass, expand the security group's HTTPS rule to the intended audience. Keep the old service stopped. Follow the [rollback decision](ubuntu.md#rollback) before changing DNS back.

## 5. Protect and recover the installation

- Create an [AWS Backup plan](https://docs.aws.amazon.com/aws-backup/latest/devguide/creating-a-backup-plan.html) with a schedule and retention policy. Assign the volume explicitly or by tag, and verify the first recovery point. Protect the service environment and any externally supplied storage key separately from the data volume.
- For an application-consistent checkpoint, stop `bugreporter` and run `sync`. In **EC2 → Volumes**, select the data volume and [create a snapshot](https://docs.aws.amazon.com/ebs/latest/userguide/ebs-creating-snapshot.html). Once its status is `pending` the active service can resume. Verify `completed` before relying on it.
- Rehearse recovery by [creating a new volume from the snapshot](https://docs.aws.amazon.com/ebs/latest/userguide/ebs-restoring-volume.html) in the recovery instance's Availability Zone. Check the restored volume's ID, encryption, and retention settings. Follow the [restore drill](ubuntu.md#restore-drill).
- Alert on EC2 status checks, CPU credit balance, failed backup jobs, and public `/api/health` failures. Use the [CloudWatch agent](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/metrics-collected-by-CloudWatch-agent.html) to collect memory usage and `disk_used_percent` for `/var/lib/bugreporter`.
