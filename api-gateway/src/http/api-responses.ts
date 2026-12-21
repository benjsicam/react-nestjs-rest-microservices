import { applyDecorators, Type } from '@nestjs/common'
import { ApiCookieAuth, ApiSecurity, ApiExtraModels, ApiOkResponse, ApiResponse } from '@nestjs/swagger'

import { ErrorResponse } from '../commons/commons.dto'
import { ACCESS_TOKEN_COOKIE, REFRESH_TOKEN_COOKIE } from '../auth/auth.constants'

const DESCRIPTIONS: Record<number, string> = {
  400: 'Invalid input (BAD_USER_INPUT, BAD_REQUEST)',
  401: 'Not signed in, or the session has ended (UNAUTHENTICATED)',
  403: "Another user's record, or a request that failed CSRF prevention (FORBIDDEN)",
  404: 'The record does not exist, or is not yours (NOT_FOUND)',
  409: 'A conflicting change (CONFLICT)',
  429: 'Too many attempts: retry after the Retry-After header (TOO_MANY_REQUESTS)',
  503: 'A service the endpoint needs is down for a moment: retry later (SERVICE_UNAVAILABLE)'
}

/** Documents the error responses of an endpoint, besides 500 (see the document's defaults in openapi.ts). */
export const ApiErrors = (...statuses: (keyof typeof DESCRIPTIONS)[]): MethodDecorator =>
  applyDecorators(...statuses.map((status) => ApiResponse({ status, description: DESCRIPTIONS[status], type: ErrorResponse })))

/** An endpoint for signed-in users: it needs the access token cookie, and answers 401 without it. */
export const ApiSignedIn = (): MethodDecorator & ClassDecorator => applyDecorators(ApiCookieAuth(ACCESS_TOKEN_COOKIE))

/**
 * An endpoint open to anyone, which shows the signed-in user more: the access token cookie is optional. A request
 * without it is a visitor's; one whose access token is invalid or has expired is answered 401 (see
 * OptionalJwtAuthGuard), so that the client refreshes its session rather than seeing less than it should.
 */
export const ApiOptionallySignedIn = (): MethodDecorator =>
  applyDecorators(
    ApiSecurity({}),
    ApiCookieAuth(ACCESS_TOKEN_COOKIE),
    ApiResponse({ status: 401, description: 'An access token cookie that is invalid or has expired: refresh the session, or send none to read as a visitor (UNAUTHENTICATED)', type: ErrorResponse })
  )

/** An endpoint that needs the refresh token cookie. */
export const ApiRefreshToken = (): MethodDecorator => applyDecorators(ApiCookieAuth(REFRESH_TOKEN_COOKIE))

/**
 * Documents a stream of Server-Sent Events (text/event-stream): each event is named `event` and carries a `type` as
 * JSON in its data.
 */
export const ApiEventStream = (event: string, type: Type<unknown>): MethodDecorator =>
  applyDecorators(
    ApiExtraModels(type),
    ApiOkResponse({
      description: `A stream of \`${event}\` events, whose data is a ${type.name} as JSON`,
      content: { 'text/event-stream': { schema: { type: 'string', description: `event: ${event}\ndata: <${type.name} as JSON>` } } }
    })
  )
