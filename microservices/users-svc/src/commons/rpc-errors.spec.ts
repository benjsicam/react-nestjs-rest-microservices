import { describe, expect, it } from 'vitest'

import { status } from '@grpc/grpc-js'
import { RpcException } from '@nestjs/microservices'

import { CacheUnavailableError } from '../cache/entity-cache'
import { InvalidCursorError } from './cursor-pagination'
import { InvalidQueryError } from './query-args'
import { codeOf, notFound, toRpcError } from './rpc-errors'

/** An error of Prisma's, whose message and cause tell of the query. */
const sqlError = (sqlState?: string): Error => Object.assign(new Error('duplicate key value violates unique constraint: secret details'), { name: 'SqlQueryError', sqlState })
const ormError = (code: string): Error => Object.assign(new Error('Unknown field: secret details'), { code })

describe('rpc-errors', () => {
  it('builds a NOT_FOUND exception', () => {
    expect(notFound().getError()).toEqual({ code: status.NOT_FOUND, message: 'Record not found.' })
    expect(codeOf(notFound())).toBe(status.NOT_FOUND)
  })

  it('leaves RpcExceptions as they are', () => {
    const exception = notFound()

    expect(toRpcError(exception)).toBe(exception)
  })

  it.each([new InvalidQueryError('bad'), new InvalidCursorError()])('maps %p to INVALID_ARGUMENT', (error) => {
    expect(toRpcError(error).getError()).toEqual({ code: status.INVALID_ARGUMENT, message: error.message })
  })

  it.each(['ORM.FIELD_UNKNOWN', 'ORM.ARGUMENT_INVALID'])('maps Prisma error %s to INVALID_ARGUMENT', (code) => {
    expect(toRpcError(ormError(code)).getError()).toEqual({ code: status.INVALID_ARGUMENT, message: 'Invalid query.' })
  })

  it.each([
    ['23505', 'ALREADY_EXISTS', 'Record already exists.'],
    ['23503', 'FAILED_PRECONDITION', 'A related record does not exist.'],
    ['23502', 'INVALID_ARGUMENT', 'Invalid data.'],
    ['22P02', 'INVALID_ARGUMENT', 'Invalid data.'],
    ['22003', 'INVALID_ARGUMENT', 'Invalid data.'],
    ['40001', 'ABORTED', 'Conflicting change. Try again.'],
    ['40P01', 'ABORTED', 'Conflicting change. Try again.'],
    ['08006', 'UNAVAILABLE', 'Service unavailable.'],
    ['53300', 'UNAVAILABLE', 'Service unavailable.'],
    ['57P01', 'UNAVAILABLE', 'Service unavailable.'],
    ['42P01', 'INTERNAL', 'Internal error.']
  ] as const)('maps SQL error %s to %s', (sqlState, code, message) => {
    expect(toRpcError(sqlError(sqlState)).getError()).toEqual({ code: status[code], message })
  })

  it('maps connection failures to UNAVAILABLE', () => {
    const error = Object.assign(new Error('connect ECONNREFUSED'), { name: 'SqlConnectionError' })

    expect(toRpcError(error).getError()).toEqual({ code: status.UNAVAILABLE, message: 'Service unavailable.' })
  })

  it('maps a write the cache held back to UNAVAILABLE', () => {
    expect(toRpcError(new CacheUnavailableError()).getError()).toEqual({ code: status.UNAVAILABLE, message: 'Service unavailable.' })
  })

  it.each([new Error('boom'), sqlError(), ormError('ORM.RELATION_UNKNOWN'), 'text', null, undefined])('maps %p to INTERNAL, without its details', (error) => {
    const mapped = toRpcError(error)

    expect(mapped).toBeInstanceOf(RpcException)
    expect(mapped.getError()).toEqual({ code: status.INTERNAL, message: 'Internal error.' })
  })
})
