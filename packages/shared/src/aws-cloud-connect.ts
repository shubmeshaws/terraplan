/**
 * Provision Terraplan AWS backend resources (runner role, state bucket, lock table)
 * using short-lived caller credentials supplied by the admin (IAM user keys).
 */
export interface CloudConnectAwsProvisionInput {
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
  accountId: string;
  roleName: string;
  stateBucket: string;
  lockTable: string;
  externalId: string;
}

export interface CloudConnectAwsProvisionResult {
  accountId: string;
  region: string;
  roleArn: string;
  roleName: string;
  stateBucket: string;
  lockTable: string;
  externalId: string;
  principalArn: string;
  /** True when role, state bucket and lock table all existed already and nothing was changed. */
  alreadyProvisioned: boolean;
  created: {
    role: boolean;
    bucket: boolean;
    lockTable: boolean;
  };
}

type AwsCreds = {
  accessKeyId: string;
  secretAccessKey: string;
};

function isAlreadyExists(err: unknown): boolean {
  const e = err as { name?: string; Code?: string; message?: string };
  const code = e?.name || e?.Code || '';
  return (
    code === 'EntityAlreadyExists' ||
    code === 'EntityAlreadyExistsException' ||
    code === 'BucketAlreadyOwnedByYou' ||
    code === 'BucketAlreadyExists' ||
    code === 'ResourceInUseException'
  );
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

export async function provisionAwsCloudConnect(
  input: CloudConnectAwsProvisionInput,
): Promise<CloudConnectAwsProvisionResult> {
  const region =
    input.region || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1';
  const accountId = String(input.accountId || '').replace(/\D/g, '').slice(0, 12);
  if (accountId.length !== 12) throw new Error('AWS account ID must be 12 digits');
  if (!input.accessKeyId?.trim()) throw new Error('AWS access key ID is required');
  if (!input.secretAccessKey?.trim()) throw new Error('AWS secret access key is required');
  if (!input.externalId?.trim()) throw new Error('External ID is required');
  if (!input.roleName?.trim()) throw new Error('Role name is required');
  if (!input.stateBucket?.trim()) throw new Error('State bucket name is required');
  if (!input.lockTable?.trim()) throw new Error('Lock table name is required');

  const creds: AwsCreds = {
    accessKeyId: input.accessKeyId.trim(),
    secretAccessKey: input.secretAccessKey.trim(),
  };

  const { STSClient, GetCallerIdentityCommand } = await import('@aws-sdk/client-sts');
  const sts = new STSClient({ region, credentials: creds });
  const identity = await sts.send(new GetCallerIdentityCommand({}));
  if (!identity.Account || identity.Account !== accountId) {
    throw new Error(
      `Access keys belong to account ${identity.Account || 'unknown'}, not ${accountId}`,
    );
  }
  const principalArn = identity.Arn || `arn:aws:iam::${accountId}:root`;

  const created = { role: false, bucket: false, lockTable: false };
  const roleArn = `arn:aws:iam::${accountId}:role/${input.roleName}`;

  // Read-only check first: if everything is already in place, change nothing and say so.
  const existing = await inspectExisting({
    creds,
    region,
    roleName: input.roleName,
    stateBucket: input.stateBucket.trim(),
    lockTable: input.lockTable.trim(),
  });
  if (existing.role && existing.bucket && existing.lockTable) {
    return {
      accountId,
      region,
      roleArn,
      roleName: input.roleName,
      stateBucket: input.stateBucket.trim(),
      lockTable: input.lockTable.trim(),
      // Report the External ID the role actually trusts, not the one sent with this request.
      externalId: existing.externalId || input.externalId.trim(),
      principalArn,
      alreadyProvisioned: true,
      created,
    };
  }

  await ensureRole({
    creds,
    region,
    roleName: input.roleName,
    roleArn,
    principalArn,
    externalId: input.externalId.trim(),
    stateBucket: input.stateBucket.trim(),
    lockTable: input.lockTable.trim(),
    accountId,
    created,
  });

  await ensureStateBucket({
    creds,
    region,
    bucket: input.stateBucket.trim(),
    created,
  });

  await ensureLockTable({
    creds,
    region,
    tableName: input.lockTable.trim(),
    created,
  });

  return {
    accountId,
    region,
    roleArn,
    roleName: input.roleName,
    stateBucket: input.stateBucket.trim(),
    lockTable: input.lockTable.trim(),
    externalId: input.externalId.trim(),
    principalArn,
    alreadyProvisioned: false,
    created,
  };
}

const RUNNER_POLICY_NAME = 'terraplan-runner';

/** Pull the sts:ExternalId condition out of a role trust policy (IAM returns it URL-encoded). */
function externalIdFromTrustPolicy(doc: string | undefined): string {
  if (!doc) return '';
  try {
    const policy = JSON.parse(decodeURIComponent(doc)) as { Statement?: unknown };
    const statements = Array.isArray(policy.Statement) ? policy.Statement : [policy.Statement];
    for (const st of statements) {
      const cond = (st as { Condition?: { StringEquals?: Record<string, unknown> } })?.Condition;
      const value = cond?.StringEquals?.['sts:ExternalId'];
      const id = Array.isArray(value) ? value[0] : value;
      if (typeof id === 'string' && id) return id;
    }
  } catch {
    /* unreadable trust policy: fall through */
  }
  return '';
}

/** Read-only look at what already exists. The role counts only if its runner policy is attached. */
async function inspectExisting(opts: {
  creds: AwsCreds;
  region: string;
  roleName: string;
  stateBucket: string;
  lockTable: string;
}): Promise<{ role: boolean; bucket: boolean; lockTable: boolean; externalId: string }> {
  const out = { role: false, bucket: false, lockTable: false, externalId: '' };

  const { IAMClient, GetRoleCommand, GetRolePolicyCommand } = await import('@aws-sdk/client-iam');
  const iam = new IAMClient({ region: opts.region, credentials: opts.creds });
  try {
    const role = await iam.send(new GetRoleCommand({ RoleName: opts.roleName }));
    await iam.send(
      new GetRolePolicyCommand({ RoleName: opts.roleName, PolicyName: RUNNER_POLICY_NAME }),
    );
    out.role = true;
    out.externalId = externalIdFromTrustPolicy(role.Role?.AssumeRolePolicyDocument);
  } catch (err) {
    const e = err as { name?: string };
    if (e?.name !== 'NoSuchEntity' && e?.name !== 'NoSuchEntityException') throw err;
  }

  const { S3Client, HeadBucketCommand } = await import('@aws-sdk/client-s3');
  const s3 = new S3Client({ region: opts.region, credentials: opts.creds });
  try {
    await s3.send(new HeadBucketCommand({ Bucket: opts.stateBucket }));
    out.bucket = true;
  } catch {
    out.bucket = false;
  }

  const { DynamoDBClient, DescribeTableCommand } = await import('@aws-sdk/client-dynamodb');
  const ddb = new DynamoDBClient({ region: opts.region, credentials: opts.creds });
  try {
    const desc = await ddb.send(new DescribeTableCommand({ TableName: opts.lockTable }));
    out.lockTable = !!desc.Table;
  } catch (err) {
    const e = err as { name?: string };
    if (e?.name !== 'ResourceNotFoundException') throw err;
  }

  return out;
}

async function ensureRole(opts: {
  creds: AwsCreds;
  region: string;
  roleName: string;
  roleArn: string;
  principalArn: string;
  externalId: string;
  stateBucket: string;
  lockTable: string;
  accountId: string;
  created: { role: boolean; bucket: boolean; lockTable: boolean };
}) {
  const {
    IAMClient,
    CreateRoleCommand,
    GetRoleCommand,
    UpdateAssumeRolePolicyCommand,
    PutRolePolicyCommand,
  } = await import('@aws-sdk/client-iam');
  const iam = new IAMClient({ region: opts.region, credentials: opts.creds });

  const trust = JSON.stringify({
    Version: '2012-10-17',
    Statement: [
      {
        Effect: 'Allow',
        Principal: { AWS: opts.principalArn },
        Action: 'sts:AssumeRole',
        Condition: { StringEquals: { 'sts:ExternalId': opts.externalId } },
      },
    ],
  });

  let exists = false;
  try {
    await iam.send(new GetRoleCommand({ RoleName: opts.roleName }));
    exists = true;
  } catch (err) {
    const e = err as { name?: string };
    if (e?.name !== 'NoSuchEntity' && e?.name !== 'NoSuchEntityException') throw err;
  }

  if (!exists) {
    try {
      await iam.send(
        new CreateRoleCommand({
          RoleName: opts.roleName,
          AssumeRolePolicyDocument: trust,
          Description: 'Terraplan runner role for Terraform plan/apply',
          Tags: [
            { Key: 'ManagedBy', Value: 'terraplan' },
            { Key: 'Purpose', Value: 'cloud-connect' },
          ],
        }),
      );
      opts.created.role = true;
      await sleep(1500);
    } catch (err) {
      if (!isAlreadyExists(err)) throw err;
    }
  } else {
    await iam.send(
      new UpdateAssumeRolePolicyCommand({
        RoleName: opts.roleName,
        PolicyDocument: trust,
      }),
    );
  }

  const permissions = JSON.stringify({
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'StateBucket',
        Effect: 'Allow',
        Action: [
          's3:ListBucket',
          's3:GetBucketVersioning',
          's3:GetBucketLocation',
          's3:GetObject',
          's3:PutObject',
          's3:DeleteObject',
        ],
        Resource: [
          `arn:aws:s3:::${opts.stateBucket}`,
          `arn:aws:s3:::${opts.stateBucket}/*`,
        ],
      },
      {
        Sid: 'StateLock',
        Effect: 'Allow',
        Action: [
          'dynamodb:DescribeTable',
          'dynamodb:GetItem',
          'dynamodb:PutItem',
          'dynamodb:DeleteItem',
        ],
        Resource: `arn:aws:dynamodb:*:${opts.accountId}:table/${opts.lockTable}`,
      },
    ],
  });

  await iam.send(
    new PutRolePolicyCommand({
      RoleName: opts.roleName,
      PolicyName: RUNNER_POLICY_NAME,
      PolicyDocument: permissions,
    }),
  );
}

async function ensureStateBucket(opts: {
  creds: AwsCreds;
  region: string;
  bucket: string;
  created: { role: boolean; bucket: boolean; lockTable: boolean };
}) {
  const {
    S3Client,
    CreateBucketCommand,
    HeadBucketCommand,
    PutBucketVersioningCommand,
    PutBucketEncryptionCommand,
    PutPublicAccessBlockCommand,
    PutBucketTaggingCommand,
  } = await import('@aws-sdk/client-s3');
  const s3 = new S3Client({ region: opts.region, credentials: opts.creds });

  let exists = false;
  try {
    await s3.send(new HeadBucketCommand({ Bucket: opts.bucket }));
    exists = true;
  } catch {
    exists = false;
  }

  if (!exists) {
    try {
      const params: Record<string, unknown> = { Bucket: opts.bucket };
      if (opts.region !== 'us-east-1') {
        params.CreateBucketConfiguration = { LocationConstraint: opts.region };
      }
      await s3.send(new CreateBucketCommand(params as never));
      opts.created.bucket = true;
    } catch (err) {
      if (!isAlreadyExists(err)) throw err;
    }
  }

  await s3.send(
    new PutBucketVersioningCommand({
      Bucket: opts.bucket,
      VersioningConfiguration: { Status: 'Enabled' },
    }),
  );
  await s3.send(
    new PutBucketEncryptionCommand({
      Bucket: opts.bucket,
      ServerSideEncryptionConfiguration: {
        Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }],
      },
    }),
  );
  await s3.send(
    new PutPublicAccessBlockCommand({
      Bucket: opts.bucket,
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        IgnorePublicAcls: true,
        BlockPublicPolicy: true,
        RestrictPublicBuckets: true,
      },
    }),
  );
  try {
    await s3.send(
      new PutBucketTaggingCommand({
        Bucket: opts.bucket,
        Tagging: {
          TagSet: [
            { Key: 'ManagedBy', Value: 'terraplan' },
            { Key: 'Purpose', Value: 'tfstate' },
          ],
        },
      }),
    );
  } catch {
    /* tagging is best-effort */
  }
}

async function ensureLockTable(opts: {
  creds: AwsCreds;
  region: string;
  tableName: string;
  created: { role: boolean; bucket: boolean; lockTable: boolean };
}) {
  const {
    DynamoDBClient,
    CreateTableCommand,
    DescribeTableCommand,
    waitUntilTableExists,
  } = await import('@aws-sdk/client-dynamodb');
  const ddb = new DynamoDBClient({ region: opts.region, credentials: opts.creds });

  let exists = false;
  try {
    const desc = await ddb.send(new DescribeTableCommand({ TableName: opts.tableName }));
    exists = !!desc.Table;
  } catch (err) {
    const e = err as { name?: string };
    if (e?.name !== 'ResourceNotFoundException') throw err;
  }

  if (!exists) {
    try {
      await ddb.send(
        new CreateTableCommand({
          TableName: opts.tableName,
          AttributeDefinitions: [{ AttributeName: 'LockID', AttributeType: 'S' }],
          KeySchema: [{ AttributeName: 'LockID', KeyType: 'HASH' }],
          BillingMode: 'PAY_PER_REQUEST',
          Tags: [
            { Key: 'ManagedBy', Value: 'terraplan' },
            { Key: 'Purpose', Value: 'tflock' },
          ],
        }),
      );
      opts.created.lockTable = true;
      await waitUntilTableExists(
        { client: ddb, maxWaitTime: 60 },
        { TableName: opts.tableName },
      );
    } catch (err) {
      if (!isAlreadyExists(err)) throw err;
    }
  }
}

/* ── Delete provisioned resources ─────────────────────────────────── */

export interface CloudConnectAwsDestroyInput {
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  accountId: string;
  roleName: string;
  stateBucket: string;
  lockTable: string;
  /**
   * When false (default) a state bucket that still holds objects is left alone.
   * When true every object version is deleted first, which destroys Terraform state.
   */
  deleteStateFiles?: boolean;
}

export type CloudConnectDestroyOutcome = 'deleted' | 'not_found' | 'kept_not_empty';

export interface CloudConnectAwsDestroyResult {
  accountId: string;
  role: CloudConnectDestroyOutcome;
  lockTable: CloudConnectDestroyOutcome;
  stateBucket: CloudConnectDestroyOutcome;
  /** Object versions and delete markers removed from the state bucket. */
  stateObjectsDeleted: number;
}

function awsErrName(err: unknown): string {
  const e = err as { name?: string; Code?: string };
  return e?.name || e?.Code || '';
}

function awsErrMessage(err: unknown): string {
  const name = awsErrName(err);
  const message = err instanceof Error ? err.message : String(err);
  return name && !message.includes(name) ? `${name}: ${message}` : message;
}

/**
 * Delete the runner role, lock table and state bucket Terraplan created.
 * Each step treats "already gone" as success, so a failed run can be retried.
 * If a step fails the error says which resources were already deleted.
 */
export async function destroyAwsCloudConnect(
  input: CloudConnectAwsDestroyInput,
): Promise<CloudConnectAwsDestroyResult> {
  const accountId = String(input.accountId || '').replace(/\D/g, '').slice(0, 12);
  if (accountId.length !== 12) throw new Error('AWS account ID must be 12 digits');
  if (!input.accessKeyId?.trim()) throw new Error('AWS access key ID is required');
  if (!input.secretAccessKey?.trim()) throw new Error('AWS secret access key is required');

  const region = input.region || 'us-east-1';
  const creds: AwsCreds = {
    accessKeyId: input.accessKeyId.trim(),
    secretAccessKey: input.secretAccessKey.trim(),
  };

  const { STSClient, GetCallerIdentityCommand } = await import('@aws-sdk/client-sts');
  const sts = new STSClient({ region, credentials: creds });
  const identity = await sts.send(new GetCallerIdentityCommand({}));
  if (!identity.Account || identity.Account !== accountId) {
    throw new Error(
      `Access keys belong to account ${identity.Account || 'unknown'}, not ${accountId}`,
    );
  }

  const s3mod = await import('@aws-sdk/client-s3');
  const s3 = new s3mod.S3Client({ region, credentials: creds });

  // Read-only look at the bucket before anything is deleted, so a missing
  // permission or a non-empty bucket is known up front.
  let bucketExists = true;
  let bucketEmpty = true;
  try {
    const page = await s3.send(
      new s3mod.ListObjectVersionsCommand({ Bucket: input.stateBucket, MaxKeys: 1 }),
    );
    bucketEmpty = !(page.Versions?.length || page.DeleteMarkers?.length);
  } catch (err) {
    if (awsErrName(err) === 'NoSuchBucket') bucketExists = false;
    else throw new Error(`State bucket: ${awsErrMessage(err)}. Nothing was deleted.`);
  }
  const keepBucket = bucketExists && !bucketEmpty && !input.deleteStateFiles;

  const result: CloudConnectAwsDestroyResult = {
    accountId,
    role: 'not_found',
    lockTable: 'not_found',
    stateBucket: !bucketExists ? 'not_found' : keepBucket ? 'kept_not_empty' : 'deleted',
    stateObjectsDeleted: 0,
  };
  const done: string[] = [];
  const fail = (what: string, err: unknown): never => {
    const already = done.length ? ` Already deleted: ${done.join(', ')}.` : ' Nothing was deleted.';
    throw new Error(`${what}: ${awsErrMessage(err)}.${already}`);
  };

  // 1. Runner role (inline policies must go first).
  const iamMod = await import('@aws-sdk/client-iam');
  const iam = new iamMod.IAMClient({ region, credentials: creds });
  try {
    const inline = await iam.send(
      new iamMod.ListRolePoliciesCommand({ RoleName: input.roleName }),
    );
    for (const policyName of inline.PolicyNames ?? []) {
      await iam.send(
        new iamMod.DeleteRolePolicyCommand({ RoleName: input.roleName, PolicyName: policyName }),
      );
    }
    await iam.send(new iamMod.DeleteRoleCommand({ RoleName: input.roleName }));
    result.role = 'deleted';
    done.push('runner role');
  } catch (err) {
    const name = awsErrName(err);
    if (name !== 'NoSuchEntity' && name !== 'NoSuchEntityException') fail('Runner role', err);
  }

  // 2. Lock table.
  const ddbMod = await import('@aws-sdk/client-dynamodb');
  const ddb = new ddbMod.DynamoDBClient({ region, credentials: creds });
  try {
    await ddb.send(new ddbMod.DeleteTableCommand({ TableName: input.lockTable }));
    result.lockTable = 'deleted';
    done.push('lock table');
  } catch (err) {
    if (awsErrName(err) !== 'ResourceNotFoundException') fail('Lock table', err);
  }

  // 3. State bucket, last: it is the only part that can hold irreplaceable data.
  if (bucketExists && !keepBucket) {
    try {
      // Deleted versions drop out of the listing, so keep reading the first page until it is empty.
      for (;;) {
        const page = await s3.send(
          new s3mod.ListObjectVersionsCommand({ Bucket: input.stateBucket, MaxKeys: 1000 }),
        );
        const objects = [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])]
          .filter((o): o is typeof o & { Key: string } => typeof o.Key === 'string')
          .map((o) => ({ Key: o.Key, VersionId: o.VersionId }));
        if (!objects.length) break;
        const res = await s3.send(
          new s3mod.DeleteObjectsCommand({
            Bucket: input.stateBucket,
            Delete: { Objects: objects, Quiet: true },
          }),
        );
        if (res.Errors?.length) {
          const first = res.Errors[0]!;
          throw new Error(`could not delete ${first.Key}: ${first.Code} ${first.Message ?? ''}`.trim());
        }
        result.stateObjectsDeleted += objects.length;
      }
      await s3.send(new s3mod.DeleteBucketCommand({ Bucket: input.stateBucket }));
      done.push('state bucket');
    } catch (err) {
      if (awsErrName(err) === 'NoSuchBucket') result.stateBucket = 'not_found';
      else fail('State bucket', err);
    }
  }

  return result;
}
