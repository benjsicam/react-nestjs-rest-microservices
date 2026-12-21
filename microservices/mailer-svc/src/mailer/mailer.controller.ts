import { Controller } from '@nestjs/common'
import { GrpcMethod } from '@nestjs/microservices'
import { MailerService } from '@nestjs-modules/mailer'
import { SpanKind } from '@opentelemetry/api'

import { invalidArgument } from '../commons/rpc-errors'
import { ISendMailInput, ISendMailPayload } from './mailer.interface'
import { TEMPLATES, isSingleAddress, templateContext } from './templates'
import { MAILER_SERVICE, SEND_METHOD } from './mailer.constants'
import { ERROR_MESSAGES } from '../commons/error-messages'
import { withSpan } from '../tracing/tracing'
import { addressRedactedError } from './redact'

/** The span of sending a mail over SMTP, and its attribute naming the template (never the address or the data). */
export const SEND_MAIL_SPAN = 'smtp send'
export const ATTR_MAIL_TEMPLATE = 'app.mail.template'

@Controller()
export class MailerController {
  constructor(private readonly service: MailerService) {}

  /**
   * Renders a template with its data (JSON) and sends it to one address. Neither the address nor the data is logged:
   * they are personal, and the data can hold a password reset link.
   */
  @GrpcMethod(MAILER_SERVICE, SEND_METHOD)
  async send({ template, to, data }: ISendMailInput): Promise<ISendMailPayload> {
    if (!Object.hasOwn(TEMPLATES, template)) throw invalidArgument(ERROR_MESSAGES.UNKNOWN_TEMPLATE)

    if (!isSingleAddress(to)) throw invalidArgument(ERROR_MESSAGES.INVALID_RECIPIENT)

    let parsed: unknown

    try {
      parsed = JSON.parse(Buffer.from(data ?? []).toString())
    } catch {
      throw invalidArgument(ERROR_MESSAGES.DATA_NOT_JSON)
    }

    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalidArgument(ERROR_MESSAGES.DATA_NOT_OBJECT)

    const { subject } = TEMPLATES[template]
    const result = templateContext(TEMPLATES[template], parsed as Record<string, unknown>)

    if ('invalid' in result) throw invalidArgument(ERROR_MESSAGES.INVALID_FIELD(result.invalid))

    // A failure is recorded on the span, and logged, without the addresses the mail server quoted
    await withSpan(
      SEND_MAIL_SPAN,
      { [ATTR_MAIL_TEMPLATE]: template },
      () =>
        this.service.sendMail({ to, subject, template, text: TEMPLATES[template].text(result.context), context: { ...result.context, subject } }).catch((error: unknown) => {
          throw addressRedactedError(error, to)
        }),
      SpanKind.CLIENT
    )

    return { isSent: true }
  }
}
