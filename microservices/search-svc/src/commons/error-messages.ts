/** The messages of the errors the service answers callers with: the gateway shows the INVALID_ARGUMENT ones to users. */
export const ERROR_MESSAGES = {
  INTERNAL_ERROR: 'Internal error.',
  INVALID_QUERY: 'The query must be 1 to 200 characters.',
  INVALID_TYPE: 'Unknown record type.',
  INVALID_AUTHOR: 'The author must be a user id.',
  INVALID_PAGE_SIZE: 'The page size must be between 1 and 50.',
  INVALID_CURSOR: 'Invalid cursor.',
  INVALID_DATE: 'from and to must be ISO 8601 dates.',
  INVALID_RANGE: 'from must be before to.',
  UNAVAILABLE: 'Search is unavailable.'
} as const
