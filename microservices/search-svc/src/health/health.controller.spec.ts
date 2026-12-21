import { describe, expect, it, vi } from 'vitest'

import { lastValueFrom } from 'rxjs'

import { HealthController } from './health.controller'
import { SearchIndex } from '../search/search-index'

describe('HealthController', () => {
  const setup = (ping = vi.fn().mockResolvedValue(undefined)) => ({ ping, controller: new HealthController({ openSearch: { ping } } as unknown as SearchIndex) })

  it.each([undefined, {}, { service: '' }, { service: 'search.SearchService' }])('reports SERVING for %p while OpenSearch answers', async (request) => {
    await expect(setup().controller.check(request)).resolves.toEqual({ status: 'SERVING' })
  })

  it('reports NOT_SERVING while OpenSearch does not answer, since searches would fail', async () => {
    await expect(setup(vi.fn().mockRejectedValue(new Error('down'))).controller.check({})).resolves.toEqual({ status: 'NOT_SERVING' })
  })

  it('reports liveness without asking OpenSearch, so that an outage does not restart the pods', async () => {
    const { ping, controller } = setup(vi.fn().mockRejectedValue(new Error('down')))

    await expect(controller.check({ service: 'liveness' })).resolves.toEqual({ status: 'SERVING' })
    expect(ping).not.toHaveBeenCalled()
  })

  it('reports SERVICE_UNKNOWN for other services', async () => {
    await expect(setup().controller.check({ service: 'other.Service' })).resolves.toEqual({ status: 'SERVICE_UNKNOWN' })
  })

  it('streams the current status on Watch', async () => {
    await expect(lastValueFrom(setup().controller.watch({}))).resolves.toEqual({ status: 'SERVING' })
  })
})
