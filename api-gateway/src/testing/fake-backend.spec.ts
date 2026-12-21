import { describe, expect, it } from 'vitest'
import { lastValueFrom } from 'rxjs'

import { FakeService } from './fake-backend'

const ids = async (service: FakeService, query: Record<string, unknown>): Promise<string[]> => (await lastValueFrom(service.findMany(query))).edges.map(({ node }: { node: { id: string } }) => node.id)

// The fake stands in for the services in the gateway's end-to-end tests, so that it must order and filter as they do
describe('FakeService', () => {
  const service = new FakeService()

  service.rows.push({ id: 'a', version: 10, title: 'b' }, { id: 'b', version: 9, title: 'a' }, { id: 'c', title: 'c' })

  it('orders numbers by value, and a missing value last', async () => {
    await expect(ids(service, { orderBy: JSON.stringify([{ version: 'asc' }]) })).resolves.toEqual(['b', 'a', 'c'])
    await expect(ids(service, { orderBy: JSON.stringify({ version: 'desc' }) })).resolves.toEqual(['c', 'a', 'b'])
  })

  it('orders text as text', async () => {
    await expect(ids(service, { orderBy: JSON.stringify({ title: 'asc' }) })).resolves.toEqual(['b', 'a', 'c'])
  })

  it('compares numbers by value in a gt filter, and leaves out a missing value', async () => {
    await expect(ids(service, { where: JSON.stringify({ version: { gt: 9 } }) })).resolves.toEqual(['a'])
    await expect(ids(service, { where: JSON.stringify({ id: { gt: 'a' } }) })).resolves.toEqual(['b', 'c'])
  })
})
