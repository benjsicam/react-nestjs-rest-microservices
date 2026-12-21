import { describe, expect, it } from 'vitest'

import { status } from '@grpc/grpc-js'
import { RpcException } from '@nestjs/microservices'

import { codeOf, invalidArgument, toRpcError } from './rpc-errors'
import { StatusError, UnavailableError } from '../opensearch/opensearch'

describe('rpc-errors', () => {
  it('builds an INVALID_ARGUMENT exception', () => {
    expect(invalidArgument('Invalid cursor.').getError()).toEqual({ code: status.INVALID_ARGUMENT, message: 'Invalid cursor.' })
    expect(codeOf(invalidArgument('bad'))).toBe(status.INVALID_ARGUMENT)
  })

  it('leaves RpcExceptions as they are', () => {
    const exception = invalidArgument('bad')

    expect(toRpcError(exception)).toBe(exception)
  })

  it('maps an OpenSearch that cannot answer to UNAVAILABLE, without its details', () => {
    expect(toRpcError(new UnavailableError(new Error('connect ECONNREFUSED 10.0.0.1:9200'))).getError()).toEqual({ code: status.UNAVAILABLE, message: 'Search is unavailable.' })
  })

  it.each([new StatusError(400, 'parsing_exception'), 'text', undefined])('maps %p to INTERNAL, without its details', (error) => {
    const mapped = toRpcError(error)

    expect(mapped).toBeInstanceOf(RpcException)
    expect(mapped.getError()).toEqual({ code: status.INTERNAL, message: 'Internal error.' })
  })
})
