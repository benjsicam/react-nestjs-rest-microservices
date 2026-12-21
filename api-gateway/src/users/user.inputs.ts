import { ApiProperty, ApiPropertyOptional, ApiSchema } from '@nestjs/swagger'
import { IsEmail, IsInt, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator'

import { LIMITS } from '../commons/limits.constants'
import { DateTimeFilter, IntFilter, PageQuery, SearchQuery, SortOrder, StringFilter, UuidFilter } from '../commons/commons.dto'
import { JsonQueryParam, OptionalEnum, OptionalNested } from '../commons/decorators'

@ApiSchema({ name: 'SignupInput' })
export class SignupUserInput {
  @ApiProperty({ maxLength: LIMITS.NAME_MAX_LENGTH })
  @IsString()
  @IsNotEmpty()
  @MaxLength(LIMITS.NAME_MAX_LENGTH)
  name: string

  @ApiProperty({ format: 'email', maxLength: LIMITS.EMAIL_MAX_LENGTH })
  @IsEmail()
  @MaxLength(LIMITS.EMAIL_MAX_LENGTH)
  email: string

  @ApiProperty({ minLength: 8, maxLength: 72, description: '8 characters to 72 bytes' })
  @IsString()
  @MaxLength(72)
  password: string

  @ApiPropertyOptional({ type: 'integer', minimum: 0, maximum: LIMITS.AGE_MAX, nullable: true, description: 'null for none' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(LIMITS.AGE_MAX)
  age?: number
}

@ApiSchema({ name: 'LoginInput' })
export class LoginUserInput {
  @ApiProperty({ format: 'email' })
  @IsEmail()
  email: string

  @ApiProperty()
  @IsString()
  password: string
}

@ApiSchema({ name: 'UpdateProfileInput' })
export class UpdateProfileInput {
  @ApiPropertyOptional({ maxLength: LIMITS.NAME_MAX_LENGTH })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(LIMITS.NAME_MAX_LENGTH)
  name?: string

  @ApiPropertyOptional({ type: 'integer', minimum: 0, maximum: LIMITS.AGE_MAX, nullable: true, description: 'null for none' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(LIMITS.AGE_MAX)
  age?: number
}

@ApiSchema({ name: 'UpdateEmailInput' })
export class UpdateEmailInput {
  @ApiProperty({ format: 'email', maxLength: LIMITS.EMAIL_MAX_LENGTH })
  @IsEmail()
  @MaxLength(LIMITS.EMAIL_MAX_LENGTH)
  email: string

  @ApiProperty()
  @IsString()
  currentPassword: string
}

@ApiSchema({ name: 'UpdatePasswordInput' })
export class UpdatePasswordInput {
  @ApiProperty()
  @IsString()
  currentPassword: string

  @ApiProperty({ minLength: 8, maxLength: 72, description: '8 characters to 72 bytes' })
  @IsString()
  @MaxLength(72)
  newPassword: string

  @ApiProperty()
  @IsString()
  confirmPassword: string
}

@ApiSchema({ name: 'ForgotPasswordInput' })
export class ForgotPasswordInput {
  @ApiProperty({ format: 'email' })
  @IsEmail()
  email: string
}

@ApiSchema({ name: 'ResetPasswordInput' })
export class ResetPasswordInput {
  @ApiProperty({ description: 'The token of the password reset link' })
  @IsString()
  token: string

  @ApiProperty({ minLength: 8, maxLength: 72, description: '8 characters to 72 bytes' })
  @IsString()
  @MaxLength(72)
  newPassword: string

  @ApiProperty()
  @IsString()
  confirmPassword: string
}

@ApiSchema({ name: 'UserWhereInput' })
export class UserWhereInput {
  @OptionalNested(() => UserWhereInput, {}, true)
  AND?: UserWhereInput[]

  @OptionalNested(() => UserWhereInput, {}, true)
  OR?: UserWhereInput[]

  @OptionalNested(() => UserWhereInput, {}, true)
  NOT?: UserWhereInput[]

  @OptionalNested(() => UuidFilter)
  id?: UuidFilter

  @OptionalNested(() => StringFilter)
  name?: StringFilter

  @OptionalNested(() => IntFilter)
  age?: IntFilter

  @OptionalNested(() => DateTimeFilter)
  createdAt?: DateTimeFilter

  @OptionalNested(() => DateTimeFilter)
  updatedAt?: DateTimeFilter

  @OptionalNested(() => IntFilter)
  version?: IntFilter
}

@ApiSchema({ name: 'UserOrderByInput' })
export class UserOrderByInput {
  @OptionalEnum(SortOrder, 'SortOrder')
  id?: SortOrder

  @OptionalEnum(SortOrder, 'SortOrder')
  name?: SortOrder

  @OptionalEnum(SortOrder, 'SortOrder')
  age?: SortOrder

  @OptionalEnum(SortOrder, 'SortOrder')
  createdAt?: SortOrder

  @OptionalEnum(SortOrder, 'SortOrder')
  updatedAt?: SortOrder

  @OptionalEnum(SortOrder, 'SortOrder')
  version?: SortOrder
}

/** The parameters of GET /users: where and orderBy are JSON (see ApiUsersQuery for their OpenAPI description). */
export class UsersQuery extends PageQuery {
  @JsonQueryParam('where', () => UserWhereInput)
  where?: UserWhereInput

  @JsonQueryParam('orderBy', () => UserOrderByInput, true)
  orderBy?: UserOrderByInput[]
}

export class UserCountQuery extends SearchQuery {
  @JsonQueryParam('where', () => UserWhereInput)
  where?: UserWhereInput
}
