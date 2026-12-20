import { afterEach, describe, expect, it } from 'vitest'

import { Test } from '@nestjs/testing'

import { AppModule } from './app.module'
import { HealthController } from './health/health.controller'
import { SearchController } from './search/search.controller'
import { INDEXER } from './search/search.constants'
import { Indexer } from './search/indexer'

describe('AppModule', () => {
  afterEach(() => {
    for (const name of ['USERS_SVC_URL', 'POSTS_SVC_URL', 'COMMENTS_SVC_URL']) delete process.env[name]
  })

  it.each(['production', 'development'])('wires the application together (%s)', async (env) => {
    process.env.NODE_ENV = env
    for (const name of ['USERS_SVC_URL', 'POSTS_SVC_URL', 'COMMENTS_SVC_URL']) process.env[name] = 'localhost:50051'

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile()

    expect(moduleRef.get(HealthController)).toBeInstanceOf(HealthController)
    expect(moduleRef.get(SearchController)).toBeInstanceOf(SearchController)
    expect(moduleRef.get(INDEXER)).toBeInstanceOf(Indexer)
  })

  it('refuses to start without the address of a service it indexes', async () => {
    await expect(Test.createTestingModule({ imports: [AppModule] }).compile()).rejects.toThrow('USERS_SVC_URL is not set')
  })
})
