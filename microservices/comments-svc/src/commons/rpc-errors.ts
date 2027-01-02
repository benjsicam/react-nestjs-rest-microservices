import { status } from '@grpc/grpc-js'
import { RpcException } from '@nestjs/microservices'

import { InvalidQueryError } from './query-args'
import { InvalidCursorError } from './cursor-pagination'
import { CacheUnavailableError } from '../cache/entity-cache'
import { ERROR_MESSAGES } from './error-messages'

const rpcException = (code: status, message: string): RpcException => new RpcException({ code, message })

export const notFound = (): RpcException => rpcException(status.NOT_FOUND, ERROR_MESSAGES.RECORD_NOT_FOUND)

const UNAVAILABLE: [status, string] = [status.UNAVAILABLE, ERROR_MESSAGES.SERVICE_UNAVAILABLE]
const INVALID_DATA: [status, string] = [status.INVALID_ARGUMENT, ERROR_MESSAGES.INVALID_DATA]

const INVALID_QUERY: [status, string] = [status.INVALID_ARGUMENT, ERROR_MESSAGES.INVALID_QUERY]

/**
 * The PostgreSQL errors (https://www.postgresql.org/docs/current/errcodes-appendix.html) that have a gRPC status of
 * their own, by SQLSTATE, or by its first two characters, its class. The messages are the services' own, since
 * PostgreSQL's name tables, columns and values.
 */
const SQL_ERRORS: Record<string, [status, string]> = {
  '23505': [status.ALREADY_EXISTS, ERROR_MESSAGES.RECORD_EXISTS],
  '23503': [status.FAILED_PRECONDITION, ERROR_MESSAGES.RELATED_RECORD_MISSING],
  // A missing value, a value a check refuses, and values that do not fit their column
  '23502': INVALID_DATA,
  '23514': INVALID_DATA,
  '22': INVALID_DATA,
  // A serialization failure, and a deadlock
  '40': [status.ABORTED, ERROR_MESSAGES.CONFLICTING_CHANGE],
  // The database cannot be reached, is out of connections (or other resources), or is shutting down
  '08': UNAVAILABLE,
  '53': UNAVAILABLE,
  '57P': UNAVAILABLE
}

/** The errors of Prisma's that have a gRPC status of their own, by their code: queries of fields a model does not have. */
const ORM_ERRORS: Record<string, [status, string]> = {
  'ORM.FIELD_UNKNOWN': INVALID_QUERY,
  'ORM.ARGUMENT_INVALID': INVALID_QUERY
}

const sqlError = (state: string): [status, string] | undefined => SQL_ERRORS[state] ?? SQL_ERRORS[state.slice(0, 3)] ?? SQL_ERRORS[state.slice(0, 2)]

/** The statuses of errors the caller made (rather than the service), which are logged as warnings, without a stack. */
export const CLIENT_ERRORS: ReadonlySet<status> = new Set([status.CANCELLED, status.INVALID_ARGUMENT, status.NOT_FOUND, status.ALREADY_EXISTS, status.PERMISSION_DENIED, status.FAILED_PRECONDITION, status.ABORTED, status.OUT_OF_RANGE, status.UNAUTHENTICATED])

/** The gRPC status code of an RpcException. */
export const codeOf = (exception: RpcException): status => (exception.getError() as { code: status }).code

/**
 * Turns any error into the RpcException the caller gets: query errors are
 * INVALID_ARGUMENT, known database errors get their own status, a write the cache held back is UNAVAILABLE, and anything else is INTERNAL, with a message that
 * tells nothing of the service's internals (the error itself is logged, see RpcLoggingInterceptor).
 */
export function toRpcError(error: unknown): RpcException {
  if (error instanceof RpcException) return error

  if (error instanceof InvalidQueryError || error instanceof InvalidCursorError) {
    return rpcException(status.INVALID_ARGUMENT, error.message)
  }

  // A write that could not uncache what it changes did not happen, and can be retried
  if (error instanceof CacheUnavailableError) return rpcException(...UNAVAILABLE)

  const { name, code, sqlState } = (error ?? {}) as { name?: string; code?: string; sqlState?: string }

  if (name === 'SqlConnectionError') return rpcException(...UNAVAILABLE)

  const known = name === 'SqlQueryError' ? sqlError(sqlState ?? '') : ORM_ERRORS[code]

  if (known) return rpcException(...known)

  return rpcException(status.INTERNAL, ERROR_MESSAGES.INTERNAL_ERROR)
}
