/**
 * Starts tracing. main.ts imports this module before anything else: the instrumentations patch gRPC and pino as
 * they are loaded, so a library loaded before this module ran would go untraced.
 */
import { startTracing } from './tracing'

startTracing()
