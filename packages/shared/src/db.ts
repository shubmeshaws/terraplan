import { PrismaClient } from '@prisma/client';
import type { AuditLog, EnvironmentLock, Role, RoleAssignment, Run, User } from '@prisma/client';
import { openAwsKeys, type AwsStaticKeys } from './aws-sts';
import { encryptionKeyFromSecret } from './crypto';
import type { EnvironmentLockDto, RunDto, WaitingRunDto } from './domain';
import type { AuditLogDto, RoleAssignmentDto, RoleName, SessionUser, UserDto } from './rbac';
import { highestRole, permissionMap } from './rbac';

export { Prisma, PrismaClient } from '@prisma/client';
export type {
  AuditLog,
  CloudAccount,
  EnvironmentConfig,
  EnvironmentLock,
  Role,
  RoleAssignment,
  Run,
  User,
} from '@prisma/client';

export interface AwsAccountKeys {
  keys: AwsStaticKeys;
  /** External ID the account's provisioned role trusts. */
  externalId: string;
  /** The role Terraplan provisioned in that account. */
  roleArn: string;
}

/**
 * Stored IAM user keys for an AWS account connected under Admin → Cloud Integration,
 * used to sign AssumeRole calls. Returns null when the account is not connected
 * or was connected before keys were stored, so callers fall back to the host's
 * own credentials.
 */
export async function loadAwsAccountKeys(
  prisma: PrismaClient,
  awsAccountId: string,
  keyMaterial: string,
): Promise<AwsAccountKeys | null> {
  const row = await prisma.cloudAccount.findUnique({
    where: { provider_accountId: { provider: 'aws', accountId: awsAccountId } },
  });
  if (!row?.credentialsCiphertext) return null;
  try {
    return {
      keys: openAwsKeys(row.credentialsCiphertext, encryptionKeyFromSecret(keyMaterial)),
      externalId: row.externalId,
      roleArn: row.roleArn,
    };
  } catch {
    throw new Error(
      `Stored keys for AWS account ${awsAccountId} could not be decrypted. If CREDENTIALS_ENCRYPTION_KEY or SESSION_SECRET changed, reconnect the account under Admin → Cloud Integration.`,
    );
  }
}

export function createPrismaClient() {
  return new PrismaClient({
    log: process.env.LOG_LEVEL === 'debug' ? ['query', 'warn', 'error'] : ['warn', 'error'],
  });
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export function toRunDto(run: Run): RunDto {
  return {
    id: run.id,
    repository: run.repository,
    branch: run.branch,
    environment: run.environment,
    action: run.action,
    status: run.status,
    triggeredBy: run.triggeredBy,
    commitSha: run.commitSha,
    approvedBy: run.approvedBy,
    planSummary: run.planSummary,
    output: run.output,
    error: run.error,
    planFileKey: run.planFileKey,
    planJsonKey: run.planJsonKey,
    logFileKey: run.logFileKey,
    terraformVersion: run.terraformVersion,
    sourcePlanRunId: run.sourcePlanRunId,
    pullRequestId: run.pullRequestId,
    pullRequestUrl: run.pullRequestUrl,
    prCommentId: run.prCommentId,
    createdAt: run.createdAt.toISOString(),
    startedAt: iso(run.startedAt),
    finishedAt: iso(run.finishedAt),
  };
}

/** Returns one entry per environment, free or held, in display order. */
export function toLockDtos(
  locks: (EnvironmentLock & { run: Run | null })[],
  waitingByEnv: Partial<Record<string, WaitingRunDto[]>> = {},
): EnvironmentLockDto[] {
  const names = [
    ...new Set([
      ...locks.map((l) => l.environment),
      ...Object.keys(waitingByEnv),
    ]),
  ].sort();
  return names.map((environment) => {
    const lock = locks.find((l) => l.environment === environment);
    return {
      environment,
      held: !!lock,
      runId: lock?.runId ?? null,
      action: lock?.run?.action ?? null,
      branch: lock?.run?.branch ?? null,
      repository: lock?.run?.repository ?? null,
      status: lock?.run?.status ?? null,
      holder: lock?.run?.triggeredBy ?? null,
      acquiredAt: iso(lock?.acquiredAt ?? null),
      startedAt: iso(lock?.run?.startedAt ?? null),
      waiting: waitingByEnv[environment] ?? [],
    };
  });
}

type UserWithAssignments = User & {
  roleAssignments: (RoleAssignment & { role: Role })[];
};

export function toUserDto(user: UserWithAssignments): UserDto {
  const assignments = user.roleAssignments.map((a) => ({
    environment: (a.environment || '*') as RoleAssignmentDto['environment'],
    role: a.role.name as RoleName,
  }));
  const roles = [...new Set(assignments.map((a) => a.role))];
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    avatarUrl: user.avatarUrl,
    provider: user.provider,
    status: user.status,
    assignments,
    roles,
    highestRole: highestRole(roles),
    invitedById: user.invitedById,
    lastActiveAt: iso(user.lastActiveAt),
    createdAt: user.createdAt.toISOString(),
  };
}

export function toSessionUser(user: UserWithAssignments): SessionUser {
  const dto = toUserDto(user);
  return {
    id: dto.id,
    email: dto.email,
    name: dto.name,
    avatarUrl: dto.avatarUrl,
    provider: dto.provider,
    status: dto.status,
    assignments: dto.assignments,
    roles: dto.roles,
    highestRole: dto.highestRole,
    permissions: permissionMap(dto.assignments),
  };
}

export function toAuditLogDto(row: AuditLog): AuditLogDto {
  return {
    id: row.id,
    actorId: row.actorId,
    actorEmail: row.actorEmail,
    action: row.action,
    targetType: row.targetType,
    targetId: row.targetId,
    environment: row.environment,
    metadata: (row.metadata as Record<string, unknown> | null) ?? null,
    ip: row.ip,
    result: row.result,
    createdAt: row.createdAt.toISOString(),
  };
}
