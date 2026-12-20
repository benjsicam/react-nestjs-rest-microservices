import { Interceptor, InterceptingCall } from '@grpc/grpc-js'

/** Gives each call a deadline, so that a service that hangs fails the call, which is tried again, instead of holding the feed. */
export const deadlineInterceptor =
  (timeoutMs: number): Interceptor =>
  (options, nextCall) =>
    new InterceptingCall(nextCall({ ...options, deadline: options.deadline ?? Date.now() + timeoutMs }))
