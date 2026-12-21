/** The environment variables the service reads through ConfigService. */
export const ENV = {
  NODE_ENV: 'NODE_ENV',
  LOG_LEVEL: 'LOG_LEVEL',
  LOG_FORMAT: 'LOG_FORMAT',
  OPENSEARCH_URL: 'OPENSEARCH_URL',
  OPENSEARCH_USERNAME: 'OPENSEARCH_USERNAME',
  OPENSEARCH_PASSWORD: 'OPENSEARCH_PASSWORD',
  SEARCH_INDEX: 'SEARCH_INDEX',
  SEARCH_POLL_INTERVAL_MS: 'SEARCH_POLL_INTERVAL_MS',
  USERS_SVC_URL: 'USERS_SVC_URL',
  POSTS_SVC_URL: 'POSTS_SVC_URL',
  COMMENTS_SVC_URL: 'COMMENTS_SVC_URL'
} as const

/** The values of NODE_ENV that change how the service behaves. */
export const NODE_ENVS = {
  PRODUCTION: 'production',
  DEVELOPMENT: 'development'
} as const
