import { z } from 'zod';

const accessKeyId = z.string().min(16).max(128);
const secretAccessKey = z.string().min(16).max(128);

export const awsAccountIdSchema = z
  .string()
  .regex(/^\d{12}$/, 'AWS account ID must be 12 digits');

export const awsProvisionSchema = z.object({
  accessKeyId,
  secretAccessKey,
  accountId: awsAccountIdSchema,
  region: z.string().min(2).max(32).optional().default('us-east-1'),
  roleName: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9+=,.@_-]+$/)
    .default('terraplan-runner'),
  stateBucket: z
    .string()
    .min(3)
    .max(63)
    .regex(/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/),
  lockTable: z
    .string()
    .min(3)
    .max(255)
    .regex(/^[A-Za-z0-9_.-]+$/),
  externalId: z.string().min(8).max(128),
});

export type AwsProvisionInput = z.infer<typeof awsProvisionSchema>;

/** Resource names and keys come from the stored account record. */
export const awsDestroySchema = z.object({
  /** Must repeat the account ID being deleted, as a typed confirmation. */
  confirmAccountId: awsAccountIdSchema,
  deleteStateFiles: z.boolean().optional().default(false),
});

export type AwsDestroyInput = z.infer<typeof awsDestroySchema>;

/** A connected cloud account as shown to admins. The secret key is never returned. */
export interface CloudAccountDto {
  id: string;
  provider: string;
  accountId: string;
  region: string;
  accessKeyId: string;
  /** Whether encrypted keys are on file for the runner to assume the role. */
  hasStoredKeys: boolean;
  principalArn: string | null;
  roleName: string;
  roleArn: string;
  stateBucket: string;
  lockTable: string;
  externalId: string;
  connectedByEmail: string | null;
  /** Environments whose runner role is this account's role. */
  environments: string[];
  createdAt: string;
  updatedAt: string;
}
