import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Inject, OnModuleInit, Patch, Put, Res, UseGuards } from '@nestjs/common'
import { ClientGrpcProxy } from '@nestjs/microservices'
import { ApiNoContentResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger'
import { FastifyReply } from 'fastify'
import { PinoLogger } from 'nestjs-pino'
import { lastValueFrom } from 'rxjs'

import { IUsersService } from './users.interface'
import { toUser, User } from './user.model'
import { UpdateProfileInput, UpdateEmailInput, UpdatePasswordInput } from './user.inputs'

import { ApiErrors, ApiSignedIn } from '../http/api-responses'
import { ifAlreadyExists, userInputError, ERROR_MESSAGES } from '../http/errors'
import { PasswordUtils } from '../utils/password.utils'
import { AuthCookies } from '../auth/auth-cookies'
import { AuthService } from '../auth/auth.service'
import { PasswordResets } from '../auth/password-resets'
import { JwtAuthGuard } from '../auth/jwt-auth.guard'
import { RateLimiter } from '../auth/rate-limiter'
import { CurrentUser } from '../auth/user.decorator'
import { Mailer } from '../mailer/mailer'
import { USERS_SERVICE_CLIENT, USERS_SERVICE } from './users.constants'
import { ICommentsService } from '../comments/comments.interface'
import { COMMENTS_SERVICE, COMMENTS_SERVICE_CLIENT } from '../comments/comments.constants'
import { IPostsService } from '../posts/posts.interface'
import { POSTS_SERVICE, POSTS_SERVICE_CLIENT } from '../posts/posts.constants'

/** The signed-in user's account. */
@ApiTags('me')
@ApiSignedIn()
@Controller('me')
@UseGuards(JwtAuthGuard)
export class MeController implements OnModuleInit {
  constructor(
    @Inject(USERS_SERVICE_CLIENT)
    private readonly usersServiceClient: ClientGrpcProxy,

    @Inject(POSTS_SERVICE_CLIENT)
    private readonly postsServiceClient: ClientGrpcProxy,

    @Inject(COMMENTS_SERVICE_CLIENT)
    private readonly commentsServiceClient: ClientGrpcProxy,

    private readonly passwordUtils: PasswordUtils,

    private readonly authService: AuthService,

    private readonly authCookies: AuthCookies,

    private readonly rateLimiter: RateLimiter,

    private readonly passwordResets: PasswordResets,

    private readonly mailer: Mailer,

    private readonly logger: PinoLogger
  ) {
    logger.setContext(MeController.name)
  }

  private usersService: IUsersService

  private postsService: IPostsService

  private commentsService: ICommentsService

  onModuleInit(): void {
    this.usersService = this.usersServiceClient.getService<IUsersService>(USERS_SERVICE)
    this.postsService = this.postsServiceClient.getService<IPostsService>(POSTS_SERVICE)
    this.commentsService = this.commentsServiceClient.getService<ICommentsService>(COMMENTS_SERVICE)
  }

  @Get()
  @ApiOperation({ summary: 'Get the signed-in user' })
  @ApiOkResponse({ type: User })
  @ApiErrors(401)
  async getProfile(@CurrentUser() user: User): Promise<User> {
    return toUser(await lastValueFrom(this.usersService.findUnique({ id: user.id })))
  }

  @Patch()
  @ApiOperation({ summary: 'Update the profile', description: 'Changes the name or age, and mails the account the fields that changed.' })
  @ApiOkResponse({ type: User })
  @ApiErrors(400, 401)
  async updateProfile(@CurrentUser() user: User, @Body() data: UpdateProfileInput): Promise<User> {
    // The fields whose value differs from the account's, before the update (an unset age is null or undefined alike)
    const changes = Object.entries(data)
      .filter(([field, value]) => value !== undefined && (value ?? null) !== (user[field as keyof User] ?? null))
      .map(([field]) => field)

    const updatedUser: User = await lastValueFrom(
      this.usersService.update({
        id: user.id,
        data: {
          ...data
        }
      })
    )

    if (changes.length > 0) void this.mailer.send('profile-updated', updatedUser.email, { name: updatedUser.name, changes })

    return toUser(updatedUser)
  }

  @Put('email')
  @ApiOperation({
    summary: 'Change the email',
    description: 'Checks the current password, then ends every session and access token of the account on every device, and gives this one new cookies. Mails the new address and the previous one.'
  })
  @ApiOkResponse({ type: User })
  @ApiErrors(400, 401, 429)
  async updateEmail(@Res({ passthrough: true }) res: FastifyReply, @CurrentUser() user: User, @Body() data: UpdateEmailInput): Promise<User> {
    await this.rateLimiter.consume(['passwordCheckPerAccount', user.id])

    // The password first, so that only the account's owner learns whether an email is taken
    const isSame: boolean = await this.isCurrentPassword(user, data.currentPassword)

    if (!isSame) throw userInputError(ERROR_MESSAGES.UPDATE_EMAIL_FAILED)

    const { count } = await lastValueFrom(
      this.usersService.count({
        where: JSON.stringify({ email: data.email })
      })
    )

    if (count >= 1) throw userInputError(ERROR_MESSAGES.EMAIL_TAKEN)

    const previousEmail = user.email
    const updatedUser: User = await lastValueFrom(
      this.usersService.update({
        id: user.id,
        data: {
          email: data.email
        }
      })
    ).catch(ifAlreadyExists(userInputError(ERROR_MESSAGES.EMAIL_TAKEN)))

    await this.rateLimiter.reset('passwordCheckPerAccount', user.id)

    await this.revokeOtherSessions(res, updatedUser)

    // Both addresses: the previous one so that its owner learns of a change they did not make
    void this.mailer.send('email-changed', updatedUser.email, { name: updatedUser.name })
    void this.mailer.send('email-changed-previous', previousEmail, { name: updatedUser.name })

    return toUser(updatedUser)
  }

  @Put('password')
  @ApiOperation({
    summary: 'Change the password',
    description: 'Checks the current password, then ends every session and access token of the account on every device, and gives this one new cookies.'
  })
  @ApiOkResponse({ type: User })
  @ApiErrors(400, 401, 429)
  async updatePassword(@Res({ passthrough: true }) res: FastifyReply, @CurrentUser() user: User, @Body() data: UpdatePasswordInput): Promise<User> {
    await this.rateLimiter.consume(['passwordCheckPerAccount', user.id])

    const isSame: boolean = await this.isCurrentPassword(user, data.currentPassword)
    const isConfirmed: boolean = data.newPassword === data.confirmPassword

    if (!isSame || !isConfirmed) {
      throw userInputError(ERROR_MESSAGES.UPDATE_PASSWORD_FAILED)
    }

    const password: string = await this.passwordUtils.hash(data.newPassword)

    const updatedUser: User = await lastValueFrom(
      this.usersService.update({
        id: user.id,
        data: {
          password
        }
      })
    )

    await this.rateLimiter.reset('passwordCheckPerAccount', user.id)

    await this.revokeOtherSessions(res, updatedUser)

    void this.mailer.send('password-changed', updatedUser.email, { name: updatedUser.name })

    return toUser(updatedUser)
  }

  @Delete()
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete the account', description: 'With everything it wrote: its posts, the comments on them and its comments. Every session ends, on every device.' })
  @ApiNoContentResponse()
  @ApiErrors(401)
  async deleteAccount(@CurrentUser() user: User, @Res({ passthrough: true }) res: FastifyReply): Promise<void> {
    // Each step can run again, and the account goes last, so that a failure part way leaves it in place for a retry
    for (const where of [{ postAuthor: user.id }, { author: user.id }]) {
      await lastValueFrom(this.commentsService.deleteMany({ where: JSON.stringify(where) }))
    }

    await lastValueFrom(this.postsService.deleteMany({ where: JSON.stringify({ author: user.id }) }))
    await lastValueFrom(this.usersService.deleteMany({ where: JSON.stringify({ id: user.id }) }))

    // The account is gone by then: the cookies are cleared, and its sessions revoked, whatever happens
    this.authCookies.clear(res)

    await this.authService.revokeSessions(user.id).catch((error: unknown) => this.logger.error({ err: error }, 'Failed to revoke the sessions of a deleted account'))
  }

  /**
   * Whether this is the account's password. The signed-in user comes from the users service's cache, which never holds
   * the password hash: it is read from the database, only here.
   */
  private async isCurrentPassword(user: User, password: string): Promise<boolean> {
    const { password: hash } = await lastValueFrom(
      this.usersService.findFirst({
        where: JSON.stringify({ id: user.id }),
        select: ['password']
      })
    )

    return this.passwordUtils.compare(password, hash)
  }

  /**
   * After a change of credentials (email or password): every session, on every device, every access token and any
   * password reset link, ends; the one that made the change continues with new tokens.
   */
  private async revokeOtherSessions(res: FastifyReply, user: User): Promise<void> {
    const { accessToken, refreshToken } = await this.authService.revokeAllSessions(user)

    // A reset link mailed before (possibly to the previous address) no longer works either
    await this.passwordResets.revoke(user.id)

    this.authCookies.set(res, accessToken, refreshToken)
  }
}
