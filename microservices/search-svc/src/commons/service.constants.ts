/**
 * The name of the service: in every log line, and the service.name of its traces. Kept apart from the modules that
 * load pino, because tracing reads it before pino may be loaded (see tracing/instrument.ts).
 */
export const SERVICE_NAME = 'search-svc'
