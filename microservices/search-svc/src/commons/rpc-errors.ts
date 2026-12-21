import { status } from '@grpc/grpc-js'
import { RpcException } from '@nestjs/microservices'

import { ERROR_MESSAGES } from './error-messages'
import { UnavailableError } from '../opensearch/opensearch'

/** The statuses of errors the caller made (rather than the service), which are logged as warnings, without a stack. */
export const CLIENT_ERRORS: ReadonlySet<status> = new Set([status.CANCELLED, status.INVALID_ARGUMENT, status.NOT_FOUND, status.ALREADY_EXISTS, status.PERMISSION_DENIED, status.FAILED_PRECONDITION, status.ABORTED, status.OUT_OF_RANGE, status.UNAUTHENTICATED])

export const invalidArgument = (message: string): RpcException => new RpcException({ code: status.INVALID_ARGUMENT, message })

/** The gRPC status code of an RpcException. */
export const codeOf = (exception: RpcException): status => (exception.getError() as { code: status }).code

/**
 * Turns any error into the RpcException the caller gets: RpcExceptions as they are; an OpenSearch that cannot be
 * reached, is overloaded or has no index yet UNAVAILABLE, a failure to retry; and anything else INTERNAL, with a
 * message that tells nothing of the service's internals (the error itself is logged, see RpcLoggingInterceptor).
 */
export function toRpcError(error: unknown): RpcException {
  if (error instanceof RpcException) return error

  if (error instanceof UnavailableError) return new RpcException({ code: status.UNAVAILABLE, message: ERROR_MESSAGES.UNAVAILABLE })

  return new RpcException({ code: status.INTERNAL, message: ERROR_MESSAGES.INTERNAL_ERROR })
}
