# Run Odin-BugReporter on Azure

Use one Ubuntu VM, a static public IP, and a dedicated Azure managed data disk. Apache handles HTTPS and forwards requests to Node on `127.0.0.1:4320`. Odin continues to provide identity, project access, and mail. This guide moves BugReporter only.

**Why one VM?** The [store](../backend/src/store.js) uses SQLite in [write-ahead logging mode](https://sqlite.org/wal.html). The database, screenshots, and attachments must stay together on a filesystem local to the writer. Use an attached block disk. Azure Files, Blob Storage, and multiple app replicas would require a different storage design. A VM outage interrupts reporting until you recover the service.

## 1. Plan the installation

You need an Azure subscription, permission to create compute, network, disk, and backup resources, an SSH public key, control of a DNS name, and a compatible [Odin application](../integrations/odin/README.md#application-registration).

- **New installation.** Pick a dedicated hostname, such as `reports.example.com`. Use your own domain everywhere in the instructions.
- **Migration.** Keep the current hostname if possible. Record its DNS records, lower the TTL ahead of time, and wait out the previous TTL. Measure the whole data directory on the source and budget a maintenance window for copying and verification. Keep the old host available for rollback.

For a modest installation, start with [Standard_D2s_v5](https://learn.microsoft.com/en-us/azure/virtual-machines/sizes/general-purpose/dsv5-series) (2 vCPUs, 8 GiB RAM), a 32 GiB or larger OS disk, and a 128 GiB data disk. Adjust for existing data, attachment growth, and space for restores. Check regional availability and budget for the VM, both disks, public IP, backups, monitoring, and outbound traffic.

## 2. Create the VM and network

In the [Azure portal](https://portal.azure.com), create a resource group and choose **Virtual machines → Create → Azure virtual machine**. Use the [Linux VM wizard](https://learn.microsoft.com/en-us/azure/virtual-machines/linux/quick-create-portal) with these settings.

1. Choose a region close to your users and Odin. Select Ubuntu Server 24.04 LTS, x64, and an appropriate VM size. Use SSH public key authentication with the user `azureuser`.
2. Select a virtual network and subnet with a route to the internet. Assign a [Standard static public IPv4 address](https://learn.microsoft.com/en-us/azure/virtual-network/ip-services/public-ip-addresses) to the network interface. Keep it as a separate resource when replacing the VM.
3. Start with **Public inbound ports → None**. Associate a dedicated [network security group](https://learn.microsoft.com/en-us/azure/virtual-network/network-security-groups-overview) with the VM's network interface. Add these inbound TCP rules. A subnet NSG, if present, must also permit the intended traffic.

| Priority | Source | Destination port | Action |
| --- | --- | --- | --- |
| 100 | Your administrator's public IP with `/32` | 22 | Allow SSH |
| 110 | Internet | 80 | Allow certificate validation and HTTPS redirects |
| 120 | Administrator `/32` during setup, then Internet for public use | 443 | Allow HTTPS |
| 130 | Any | 22, 4320 | Deny other SSH and direct Node access, including from the virtual network |

Check **Effective security rules** for broader rules with higher priority. Allow outbound DNS and access to Ubuntu packages, Node.js, GitHub, npm, certificate services, Odin, and any configured integrations. If Odin is private, verify its private DNS and routing from the subnet.

## 3. Attach the data disk

Under **VM → Disks**, create and attach a new managed SSD in the VM's region and zone. Choose Standard SSD LRS or Premium SSD LRS, **LUN 0** if free, host caching **None**, and leave [Delete with VM](https://learn.microsoft.com/en-us/azure/virtual-machines/delete) off for this disk. Record the disk resource ID, size, and LUN. Confirm the encryption settings meet your requirements. A temporary resource disk is unsuitable for this data.

On your workstation, replace the sample address with the VM's public IP. Use the SSH key for this VM and verify the host key before accepting it.

```bash
export TARGET=azureuser@192.0.2.10
ssh "$TARGET"
```

On the VM, identify the disk using the [Azure Linux disk instructions](https://learn.microsoft.com/en-us/azure/virtual-machines/linux/attach-disk-portal).

```bash
lsblk -o NAME,PATH,HCTL,SIZE,TYPE,FSTYPE,MOUNTPOINTS
ls -l /dev/disk/azure/data/by-lun/
```

For the SCSI VM above, match the last HCTL field to the portal LUN and cross-check the capacity. Where [Azure VM utilities](https://learn.microsoft.com/en-us/azure/virtual-machines/linux/azure-virtual-machine-utilities) are installed, the second command lists symlinks by LUN. For NVMe, use `sudo azure-nvme-id` from those utilities to map the LUN. Stop if the identity is uncertain.

## 4. Install or migrate and switch traffic

Follow the [Ubuntu installation and migration steps](ubuntu.md) through verification. Use the disk identified above and the `azureuser` SSH target. Those steps cover the release, systemd, optional data transfer, TLS, and rollback.

At the DNS step, point the hostname's A record at the static IP in **VM → Overview**. In [Azure DNS](https://learn.microsoft.com/en-us/azure/dns/dns-operations-recordsets-portal), edit the record set in the existing public DNS zone. If DNS lives elsewhere, change it there. Resolve stale AAAA records before certificate validation. After the private checks pass, update priority 120 to allow the intended audience. Keep the old service stopped. For a failed move, follow the [rollback decision](ubuntu.md#rollback) before reverting DNS.

## 5. Protect and recover the installation

- In **VM → Backup**, select a [Recovery Services vault and policy](https://learn.microsoft.com/en-us/azure/backup/backup-azure-arm-vms-prepare). Include the OS and data disks, run **Back up now**, and verify a recovery point. Restrict restore access. The OS disk contains service credentials. Keep any separately managed storage key recoverable.
- For an application-consistent checkpoint, stop `bugreporter`, run `sync`, and unmount the data disk from outside its mount path. Create a [snapshot of the data disk](https://learn.microsoft.com/en-us/azure/virtual-machines/snapshot-copy-managed-disk). Once it succeeds, remount by UUID, verify the mount, and restart the service on the active host. [Scheduled backup consistency](https://learn.microsoft.com/en-us/azure/backup/backup-azure-vms-introduction) can differ from this stopped-service checkpoint.
- Rehearse recovery by [creating a new disk from the snapshot](https://learn.microsoft.com/en-us/azure/virtual-machines/scripts/create-managed-disk-from-snapshot) in the recovery VM's region and zone. Follow the [restore drill](ubuntu.md#restore-drill). A disk retained on VM deletion can still be deleted with its resource group. Keep backups outside that failure boundary.
- Enable [Azure Monitor guest metrics](https://learn.microsoft.com/en-us/azure/azure-monitor/vm/tutorial-enable-monitoring) for free disk space and memory. Alert on low capacity, failed backups, VM availability, and failures of the public `/api/health` endpoint.
