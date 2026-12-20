// Runs the *.int-spec.ts suites against a real OpenSearch: TEST_OPENSEARCH_URL, such as http://localhost:9200.
// Each suite uses indices of its own, which it deletes when it ends.
import { defineConfig } from 'vitest/config'

import unit from './vitest.config.mts'

export default defineConfig({
  ...unit,
  test: {
    ...unit.test,
    include: ['src/**/*.int-spec.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000
  }
})
