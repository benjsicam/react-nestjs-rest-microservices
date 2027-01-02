import { contract } from './client'

/** The type of a field, which tells the filters it takes. */
export type FieldType = 'string' | 'uuid' | 'int' | 'boolean' | 'dateTime'

export interface IField {
  type: FieldType
  nullable: boolean
}

/** The fields of a model that queries may read, filter and sort on, by name. */
export type ModelFields = ReadonlyMap<string, IField>

/** The names of the contract's models. */
export type ModelName = keyof (typeof contract)['domain']['namespaces']['public']['models'] & string

/** The types of the contract's codecs, which read and write the values of a column. */
const CODEC_TYPES: Record<string, FieldType> = {
  'pg/text@1': 'string',
  'pg/uuid@1': 'uuid',
  'pg/int4@1': 'int',
  'pg/bool@1': 'boolean',
  'pg/timestamptz-date@1': 'dateTime'
}

/** The fields of a model, from the contract. A Map, so that a query cannot name what every object inherits. */
export function modelFields(model: ModelName): ModelFields {
  const fields = contract.domain.namespaces.public.models[model].fields as Record<string, { nullable: boolean; type: { codecId?: string } }>

  return new Map(
    Object.entries(fields)
      .filter(([, { type }]) => type.codecId in CODEC_TYPES)
      .map(([name, { nullable, type }]) => [name, { nullable, type: CODEC_TYPES[type.codecId] }])
  )
}
