import { describe, expect, it, vi } from 'vitest'

import { InterceptorOptions } from '@grpc/grpc-js'

import { deadlineInterceptor } from './deadline'

describe('deadlineInterceptor', () => {
  it('gives a call a deadline, unless it has one', () => {
    const nextCall = vi.fn((options: InterceptorOptions) => options as never)

    deadlineInterceptor(1_000)({ method_definition: {} } as never, nextCall)
    deadlineInterceptor(1_000)({ method_definition: {}, deadline: 42 } as never, nextCall)

    expect(nextCall.mock.calls[0][0]).toMatchObject({ deadline: expect.any(Number) })
    expect(nextCall.mock.calls[0][0].deadline).toBeGreaterThan(Date.now())
    expect(nextCall.mock.calls[1][0]).toMatchObject({ deadline: 42 })
  })
})
