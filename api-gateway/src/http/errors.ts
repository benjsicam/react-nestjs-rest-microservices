import { status } from '@grpc/grpc-js'
import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus } from '@nestjs/common'
import { FastifyReply, FastifyRequest } from 'fastify'
import { PinoLogger } from 'nestjs-pino'
import { Logger } from 'pino'

import { currentRequestId } from '../logging/request-context'
import { recordError } from '../tracing/tracing'

/** The `code` of the errors clients see. */
export const ERROR_CODES = {
  BAD_REQUEST: 'BAD_REQUEST',
  BAD_USER_INPUT: 'BAD_USER_INPUT',
  CONFLICT: 'CONFLICT',
  FORBIDDEN: 'FORBIDDEN',
  INTERNAL_SERVER_ERROR: 'INTERNAL_SERVER_ERROR',
  METHOD_NOT_ALLOWED: 'METHOD_NOT_ALLOWED',
  NOT_FOUND: 'NOT_FOUND',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
  TOO_MANY_REQUESTS: 'TOO_MANY_REQUESTS',
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  UNSUPPORTED_MEDIA_TYPE: 'UNSUPPORTED_MEDIA_TYPE'
} as const

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES]

/** The messages of the errors the gateway itself shows clients. */
export const ERROR_MESSAGES = {
  CSRF: 'Requests that change data must be JSON (content-type: application/json) or carry the X-CSRF-Protection header.',
  EMAIL_TAKEN: 'Email taken',
  INVALID_JSON: (name: string): string => `${name} must be a JSON value.`,
  INVALID_RESET_LINK: 'This password reset link is invalid or has expired.',
  LOGIN_FAILED: 'Unable to login',
  PAGE_SIZE_OUT_OF_RANGE: (max: number): string => `first and last must be between 1 and ${max}.`,
  PAGE_ARGS_MIXED: 'Page forward with first and after, or backward with last and before, not both.',
  PASSWORD_TOO_LONG: 'Password must be at most 72 bytes.',
  PASSWORD_TOO_SHORT: 'Password must be at least 8 characters.',
  POST_NOT_FOUND: 'Post not found.',
  RECORD_NOT_FOUND: 'Record not found.',
  RESET_PASSWORD_FAILED: 'Error resetting password. Kindly check your passwords.',
  SEARCH_UNAVAILABLE: 'Search is unavailable right now. Try again in a moment.',
  TOO_DEEP: (name: string, max: number): string => `${name} must not nest deeper than ${max} levels.`,
  TOO_MANY_ATTEMPTS: 'Too many attempts. Try again later.',
  UNEXPECTED: 'Unexpected error.',
  UPDATE_EMAIL_FAILED: 'Error updating email. Kindly check the email or password provided',
  UPDATE_PASSWORD_FAILED: 'Error updating password. Kindly check your passwords.'
} as const

/** The body of every error response (see ErrorResponse in commons.dto.ts, its OpenAPI schema). */
export interface ErrorBody {
  statusCode: number
  code: string
  message: string | string[]
  requestId?: string
}

/** The HTTP status and code of each error code the gateway answers with. */
const STATUSES: Record<ErrorCode, number> = {
  BAD_REQUEST: HttpStatus.BAD_REQUEST,
  BAD_USER_INPUT: HttpStatus.BAD_REQUEST,
  CONFLICT: HttpStatus.CONFLICT,
  FORBIDDEN: HttpStatus.FORBIDDEN,
  INTERNAL_SERVER_ERROR: HttpStatus.INTERNAL_SERVER_ERROR,
  METHOD_NOT_ALLOWED: HttpStatus.METHOD_NOT_ALLOWED,
  NOT_FOUND: HttpStatus.NOT_FOUND,
  PAYLOAD_TOO_LARGE: HttpStatus.PAYLOAD_TOO_LARGE,
  SERVICE_UNAVAILABLE: HttpStatus.SERVICE_UNAVAILABLE,
  TOO_MANY_REQUESTS: HttpStatus.TOO_MANY_REQUESTS,
  UNAUTHENTICATED: HttpStatus.UNAUTHORIZED,
  UNSUPPORTED_MEDIA_TYPE: HttpStatus.UNSUPPORTED_MEDIA_TYPE
}

/** The code of an HTTP status that the gateway or Nest answers with, for the statuses that have no code of their own. */
const HTTP_CODES: Record<number, ErrorCode> = Object.fromEntries(
  Object.entries(STATUSES)
    .filter(([code]) => code !== ERROR_CODES.BAD_USER_INPUT)
    .map(([code, httpStatus]) => [httpStatus, code as ErrorCode])
)

/**
 * An error the client caused, shown to it as it is: its HTTP status comes from its code, and `headers` are added to
 * the response (Retry-After, for one).
 */
export class ApiError extends HttpException {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly headers: Record<string, string> = {}
  ) {
    super(message, STATUSES[code])
  }
}

/**
 * The gRPC statuses the microservices answer for a client's mistake, with a message meant for the client (in the
 * error's `details`): an invalid where/orderBy or cursor, a record that does not exist, another user's record, a
 * duplicate, a related record that does not exist, a conflicting change.
 */
const GRPC_CODES: Record<number, ErrorCode> = {
  [status.INVALID_ARGUMENT]: ERROR_CODES.BAD_USER_INPUT,
  [status.NOT_FOUND]: ERROR_CODES.NOT_FOUND,
  [status.PERMISSION_DENIED]: ERROR_CODES.FORBIDDEN,
  [status.ALREADY_EXISTS]: ERROR_CODES.CONFLICT,
  [status.FAILED_PRECONDITION]: ERROR_CODES.BAD_USER_INPUT,
  [status.ABORTED]: ERROR_CODES.CONFLICT
}

/** An error caused by what the client sent, shown to it as is. */
export const userInputError = (message: string): ApiError => new ApiError(ERROR_CODES.BAD_USER_INPUT, message)

/** A record that does not exist (or is not the caller's), as the microservices' NOT_FOUND shows it to clients. */
export const notFoundError = (): ApiError => new ApiError(ERROR_CODES.NOT_FOUND, ERROR_MESSAGES.RECORD_NOT_FOUND)

/** Whether an error is a microservice's answer that the record does not exist. */
export const isNotFound = (error: unknown): boolean => (error as { code?: number } | undefined)?.code === status.NOT_FOUND

/**
 * For a call whose record may not exist: turns the microservice's NOT_FOUND into `value`, and lets any other error
 * (the microservice is down, times out, fails) through, to be logged and answered as an unexpected error.
 */
export const ifNotFound =
  <T>(value: T) =>
  (error: unknown): T => {
    if (isNotFound(error)) return value

    throw error
  }

/**
 * For a write that a unique field may refuse (ALREADY_EXISTS, from the database's unique index): turns that refusal into
 * `error`, and lets any other error through. The check before the write answers most requests; this answers the ones
 * that raced it.
 */
export const ifAlreadyExists =
  (replacement: ApiError) =>
  (error: unknown): never => {
    if ((error as { code?: number } | undefined)?.code === status.ALREADY_EXISTS) throw replacement

    throw error
  }

/** The body of an error response, and the headers to add to it. */
export interface ErrorResponseParts {
  body: ErrorBody
  headers: Record<string, string>
}

/** What clients see of an error they caused, or undefined for any other error. */
const clientError = (error: unknown): ErrorResponseParts | undefined => {
  if (error instanceof ApiError) {
    return { body: { statusCode: error.getStatus(), code: error.code, message: error.message }, headers: error.headers }
  }

  if (error instanceof HttpException && error.getStatus() < 500) {
    const response = error.getResponse()
    // ValidationPipe answers a list of messages, one per invalid property
    const message = typeof response === 'object' && response !== null && 'message' in response ? (response.message as string | string[]) : error.message

    return { body: { statusCode: error.getStatus(), code: HTTP_CODES[error.getStatus()] ?? ERROR_CODES.BAD_REQUEST, message }, headers: {} }
  }

  // Fastify's own errors: a body too large, an unsupported content type, a body that is not valid JSON, ...
  const fastify = error as { statusCode?: number; code?: string; message?: string } | undefined

  if (typeof fastify?.code === 'string' && fastify.code.startsWith('FST_') && fastify.statusCode >= 400 && fastify.statusCode < 500) {
    return { body: { statusCode: fastify.statusCode, code: HTTP_CODES[fastify.statusCode] ?? ERROR_CODES.BAD_REQUEST, message: fastify.message }, headers: {} }
  }

  const grpc = error as { code?: number; details?: string } | undefined

  if (typeof grpc?.code === 'number' && GRPC_CODES[grpc.code] && grpc.details) {
    const code = GRPC_CODES[grpc.code]

    return { body: { statusCode: STATUSES[code], code, message: grpc.details }, headers: {} }
  }

  return undefined
}

/**
 * Decides what clients see of an error. Errors the client caused (ApiError, Nest's 4xx such as the guards' 401 and
 * validation errors, Fastify's 4xx, and the client errors of the microservices) are shown as they are. Anything else
 * is replaced with "Unexpected error." and the id of the request, so that internal details (gRPC, database, stack
 * traces) do not reach clients but can be found in the logs: the original error is logged here, with its stack.
 */
export const createErrorResponse =
  (logger: () => Logger | undefined = () => PinoLogger.root) =>
  (error: unknown, path?: string): ErrorResponseParts => {
    const shown = clientError(error)

    if (shown) return shown

    const requestId = currentRequestId()

    logger()?.error({ err: error, path }, 'Request failed')
    recordError(error)

    return {
      body: { statusCode: HttpStatus.INTERNAL_SERVER_ERROR, code: ERROR_CODES.INTERNAL_SERVER_ERROR, message: ERROR_MESSAGES.UNEXPECTED, ...(requestId && { requestId }) },
      headers: {}
    }
  }

export const errorResponse = createErrorResponse()

/** Answers an error with its ErrorResponse, from Nest (ErrorFilter) or from Fastify (see app.setup.ts). */
export const sendError = (reply: FastifyReply, error: unknown, path?: string): FastifyReply => {
  const { body, headers } = errorResponse(error, path)

  return reply.status(body.statusCode).headers(headers).type('application/json; charset=utf-8').send(body)
}

/** Every error thrown while a controller handles a request goes through errorResponse. */
@Catch()
export class ErrorFilter implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp()
    const reply = http.getResponse<FastifyReply>()
    const request = http.getRequest<FastifyRequest>()

    // A stream of events has already sent its headers: there is no response left to answer with
    if (reply.sent || reply.raw.headersSent) return

    sendError(reply, error, request.routeOptions?.url)
  }
}
