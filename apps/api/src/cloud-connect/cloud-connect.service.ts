import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { SessionUser } from '@terraplan/shared';
import type { AwsStaticKeys } from '@terraplan/shared';
import {
  destroyAwsCloudConnect,
  openAwsKeys,
  provisionAwsCloudConnect,
  sealAwsKeys,
} from '@terraplan/shared';
import type { CloudAccount } from '@terraplan/shared/db';
import { AuditService } from '../audit/audit.service';
import { credentialsKey } from '../bitbucket/credentials';
import { PrismaService } from '../infra/prisma.service';
import type { AwsDestroyInput, AwsProvisionInput, CloudAccountDto } from './cloud-connect.dto';

const AWS = 'aws';

@Injectable()
export class CloudConnectService {
  private readonly log = new Logger(CloudConnectService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async listAws(): Promise<CloudAccountDto[]> {
    const rows = await this.prisma.cloudAccount.findMany({
      where: { provider: AWS },
      orderBy: { createdAt: 'desc' },
    });
    if (!rows.length) return [];
    const envs = await this.prisma.environmentConfig.findMany({
      where: { roleArn: { in: rows.map((r) => r.roleArn) } },
      select: { name: true, roleArn: true },
      orderBy: { name: 'asc' },
    });
    return rows.map((row) =>
      toDto(
        row,
        envs.filter((e) => e.roleArn === row.roleArn).map((e) => e.name),
      ),
    );
  }

  /** Create (or find) the AWS resources, then record the account so every admin sees it. */
  async provisionAws(actor: SessionUser, input: AwsProvisionInput, ip?: string | null) {
    let result: Awaited<ReturnType<typeof provisionAwsCloudConnect>>;
    try {
      result = await provisionAwsCloudConnect({
        accessKeyId: input.accessKeyId,
        secretAccessKey: input.secretAccessKey,
        accountId: input.accountId,
        region: input.region,
        roleName: input.roleName,
        stateBucket: input.stateBucket,
        lockTable: input.lockTable,
        externalId: input.externalId,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'AWS provision failed';
      this.log.warn(`AWS provision failed for ${input.accountId}: ${message}`);
      await this.audit.write({
        actorId: actor.id,
        actorEmail: actor.email,
        action: 'cloud_account.connect',
        targetType: 'cloud_account',
        targetId: input.accountId,
        metadata: { provider: AWS, error: message },
        result: 'failure',
        ip,
      });
      throw new BadRequestException(message);
    }

    const data = {
      region: result.region,
      accessKeyId: input.accessKeyId,
      // Kept encrypted so the runner can assume the role for each run.
      credentialsCiphertext: sealAwsKeys(
        { accessKeyId: input.accessKeyId, secretAccessKey: input.secretAccessKey },
        credentialsKey(),
      ),
      principalArn: result.principalArn,
      roleName: result.roleName,
      roleArn: result.roleArn,
      stateBucket: result.stateBucket,
      lockTable: result.lockTable,
      externalId: result.externalId,
      connectedById: actor.id,
      connectedByEmail: actor.email,
    };
    const row = await this.prisma.cloudAccount.upsert({
      where: { provider_accountId: { provider: AWS, accountId: result.accountId } },
      create: { provider: AWS, accountId: result.accountId, ...data },
      update: data,
    });
    await this.audit.write({
      actorId: actor.id,
      actorEmail: actor.email,
      action: 'cloud_account.connect',
      targetType: 'cloud_account',
      targetId: result.accountId,
      metadata: {
        provider: AWS,
        roleArn: result.roleArn,
        stateBucket: result.stateBucket,
        lockTable: result.lockTable,
        alreadyProvisioned: result.alreadyProvisioned,
        created: result.created,
      },
      ip,
    });
    this.log.log(
      `${result.alreadyProvisioned ? 'Already provisioned, no changes for' : 'Provisioned'} AWS account ${result.accountId}: role=${result.roleArn} bucket=${result.stateBucket} lock=${result.lockTable}`,
    );
    return { ...result, account: toDto(row, []) };
  }

  /** Forget the account in Terraplan. Nothing is changed in AWS. */
  async disconnectAws(actor: SessionUser, accountId: string, ip?: string | null) {
    const row = await this.findAws(accountId);
    await this.prisma.cloudAccount.delete({ where: { id: row.id } });
    await this.audit.write({
      actorId: actor.id,
      actorEmail: actor.email,
      action: 'cloud_account.disconnect',
      targetType: 'cloud_account',
      targetId: accountId,
      metadata: { provider: AWS, roleArn: row.roleArn, resourcesDeleted: false },
      ip,
    });
    return { ok: true };
  }

  /** Delete the role, lock table and state bucket in AWS, then forget the account. */
  async destroyAws(
    actor: SessionUser,
    accountId: string,
    input: AwsDestroyInput,
    ip?: string | null,
  ) {
    if (input.confirmAccountId !== accountId) {
      throw new BadRequestException('Typed account ID does not match the account being deleted');
    }
    const row = await this.findAws(accountId);
    const audit = (extra: Record<string, unknown>, result: 'success' | 'failure') =>
      this.audit.write({
        actorId: actor.id,
        actorEmail: actor.email,
        action: 'cloud_account.destroy',
        targetType: 'cloud_account',
        targetId: accountId,
        metadata: {
          provider: AWS,
          roleArn: row.roleArn,
          stateBucket: row.stateBucket,
          lockTable: row.lockTable,
          deleteStateFiles: input.deleteStateFiles,
          ...extra,
        },
        result,
        ip,
      });

    try {
      const keys = this.storedKeys(row);
      const result = await destroyAwsCloudConnect({
        accessKeyId: keys.accessKeyId,
        secretAccessKey: keys.secretAccessKey,
        accountId,
        region: row.region,
        roleName: row.roleName,
        stateBucket: row.stateBucket,
        lockTable: row.lockTable,
        deleteStateFiles: input.deleteStateFiles,
      });
      await this.prisma.cloudAccount.delete({ where: { id: row.id } });
      await audit({ outcome: result }, 'success');
      this.log.log(
        `Deleted AWS resources for ${accountId}: role=${result.role} lock=${result.lockTable} bucket=${result.stateBucket}`,
      );
      return { ...result, roleArn: row.roleArn, stateBucketName: row.stateBucket, lockTableName: row.lockTable };
    } catch (err) {
      // The account stays listed so the delete can be retried.
      let message = err instanceof Error ? err.message : 'Deleting AWS resources failed';
      // Accounts connected with the older, create-only policy lack the delete permissions.
      if (/AccessDenied|not authorized|UnauthorizedOperation/i.test(message)) {
        message += ` The IAM user for this account is missing delete permissions. Under Admin → Cloud Integration enter account ID ${accountId}, copy the IAM user policy, replace the user's policy in AWS with it, then try again.`;
      }
      this.log.warn(`Deleting AWS resources failed for ${accountId}: ${message}`);
      await audit({ error: message }, 'failure');
      throw new BadRequestException(message);
    }
  }

  /** The account's stored keys; the IAM user policy from Cloud Integration already allows the deletes. */
  private storedKeys(row: CloudAccount): AwsStaticKeys {
    if (!row.credentialsCiphertext) {
      throw new Error(
        'No keys are stored for this account. Connect it again under Admin → Cloud Integration, then delete.',
      );
    }
    try {
      return openAwsKeys(row.credentialsCiphertext, credentialsKey());
    } catch {
      throw new Error(
        'The stored keys could not be decrypted. Connect the account again under Admin → Cloud Integration, then delete.',
      );
    }
  }

  private async findAws(accountId: string): Promise<CloudAccount> {
    const row = await this.prisma.cloudAccount.findUnique({
      where: { provider_accountId: { provider: AWS, accountId } },
    });
    if (!row) throw new NotFoundException(`AWS account ${accountId} is not connected`);
    return row;
  }
}

function toDto(row: CloudAccount, environments: string[]): CloudAccountDto {
  return {
    id: row.id,
    provider: row.provider,
    accountId: row.accountId,
    region: row.region,
    accessKeyId: row.accessKeyId,
    hasStoredKeys: !!row.credentialsCiphertext,
    principalArn: row.principalArn,
    roleName: row.roleName,
    roleArn: row.roleArn,
    stateBucket: row.stateBucket,
    lockTable: row.lockTable,
    externalId: row.externalId,
    connectedByEmail: row.connectedByEmail,
    environments,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
