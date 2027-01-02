export interface Iid {
  id: string
}

/**
 * The `commons.Query` message: query arguments as they travel over gRPC.
 * `where` and `orderBy` are JSON (see prisma/conditions.ts), for example
 * `{"name":{"contains":"jane","mode":"insensitive"}}` and `[{"createdAt":"desc"}]`.
 */
export interface IQuery {
  select?: string[]
  where?: string
  orderBy?: string
  take?: number
  before?: string
  after?: string
}

export interface ICount {
  count: number
}
