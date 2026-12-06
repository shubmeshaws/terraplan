import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { SessionUser } from '@terraplan/shared';
import type { Request } from 'express';
import { AuthGuard } from '../auth/auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import { RbacGuard, RequireAdmin } from '../auth/rbac.guard';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import {
  awsAccountIdSchema,
  awsDestroySchema,
  awsProvisionSchema,
  type AwsDestroyInput,
  type AwsProvisionInput,
} from './cloud-connect.dto';
import { CloudConnectService } from './cloud-connect.service';

@Controller('cloud-connect')
@UseGuards(AuthGuard, RbacGuard)
export class CloudConnectController {
  constructor(private readonly cloudConnect: CloudConnectService) {}

  @Get('aws/accounts')
  @RequireAdmin()
  listAws() {
    return this.cloudConnect.listAws();
  }

  @Post('aws/provision')
  @RequireAdmin()
  provisionAws(
    @CurrentUser() actor: SessionUser,
    @Body(new ZodValidationPipe(awsProvisionSchema)) body: AwsProvisionInput,
    @Req() req: Request,
  ) {
    return this.cloudConnect.provisionAws(actor, body, clientIp(req));
  }

  /** Remove the account from Terraplan only. AWS resources are left in place. */
  @Delete('aws/accounts/:accountId')
  @RequireAdmin()
  disconnectAws(
    @Param('accountId') accountId: string,
    @CurrentUser() actor: SessionUser,
    @Req() req: Request,
  ) {
    return this.cloudConnect.disconnectAws(actor, parseAccountId(accountId), clientIp(req));
  }

  /** Delete the provisioned AWS resources, then remove the account. */
  @Post('aws/accounts/:accountId/destroy')
  @RequireAdmin()
  destroyAws(
    @Param('accountId') accountId: string,
    @CurrentUser() actor: SessionUser,
    @Body(new ZodValidationPipe(awsDestroySchema)) body: AwsDestroyInput,
    @Req() req: Request,
  ) {
    return this.cloudConnect.destroyAws(actor, parseAccountId(accountId), body, clientIp(req));
  }
}

function parseAccountId(value: string): string {
  const parsed = awsAccountIdSchema.safeParse(value);
  if (!parsed.success) throw new BadRequestException(`Invalid AWS account ID: ${value}`);
  return parsed.data;
}

function clientIp(req: Request): string | null {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length) return fwd.split(',')[0]!.trim();
  return req.socket.remoteAddress ?? null;
}
