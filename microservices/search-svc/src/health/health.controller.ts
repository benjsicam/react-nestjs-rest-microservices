import { Controller, Inject } from '@nestjs/common'
import { GrpcMethod } from '@nestjs/microservices'
import { from, Observable } from 'rxjs'

import { SEARCH_INDEX, SEARCH_PACKAGE, SEARCH_SERVICE } from '../search/search.constants'
import { SearchIndex } from '../search/search-index'

/** The proto package of the standard gRPC health service, the service, and its methods. */
export const HEALTH_PACKAGE = 'grpc.health.v1'
export const HEALTH_SERVICE = 'Health'
export const HEALTH_METHODS = {
  CHECK: 'Check',
  WATCH: 'Watch'
} as const

/** The service name that probes ask for to check that the process is up. */
export const LIVENESS = 'liveness'

export type ServingStatus = 'UNKNOWN' | 'SERVING' | 'NOT_SERVING' | 'SERVICE_UNKNOWN'

export interface IHealthCheckRequest {
  service?: string
}

export interface IHealthCheckResponse {
  status: ServingStatus
}

/**
 * Implements grpc.health.v1.Health so grpc_health_probe and Kubernetes gRPC probes can check the service.
 *
 * - '' (the whole server) and the SearchService report readiness: SERVING only when OpenSearch answers, since searches
 *   fail without it.
 * - 'liveness' reports that the process is up, without asking OpenSearch, so an OpenSearch outage takes pods out of
 *   rotation instead of restarting them. The gateway's readiness leaves search-svc out: only search needs it.
 */
@Controller()
export class HealthController {
  static readonly SERVICES = ['', `${SEARCH_PACKAGE}.${SEARCH_SERVICE}`]

  constructor(@Inject(SEARCH_INDEX) private readonly index: SearchIndex) {}

  @GrpcMethod(HEALTH_SERVICE, HEALTH_METHODS.CHECK)
  async check({ service = '' }: IHealthCheckRequest = {}): Promise<IHealthCheckResponse> {
    if (service === LIVENESS) return { status: 'SERVING' }

    if (!HealthController.SERVICES.includes(service)) return { status: 'SERVICE_UNKNOWN' }

    try {
      await this.index.openSearch.ping()

      return { status: 'SERVING' }
    } catch {
      return { status: 'NOT_SERVING' }
    }
  }

  @GrpcMethod(HEALTH_SERVICE, HEALTH_METHODS.WATCH)
  watch(request: IHealthCheckRequest): Observable<IHealthCheckResponse> {
    return from(this.check(request))
  }
}
