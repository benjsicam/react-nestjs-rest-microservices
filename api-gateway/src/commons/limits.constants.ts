/**
 * The limits of the fields a client writes. They are the same in every implementation of this API (see CLAUDE.md),
 * and are checked here, at the edge, before any service is called.
 */
export const LIMITS = {
  /** A user's name, in characters */
  NAME_MAX_LENGTH: 100,
  /** An email, in characters: the longest address SMTP delivers */
  EMAIL_MAX_LENGTH: 254,
  /** A password, in characters */
  PASSWORD_MIN_LENGTH: 8,
  AGE_MAX: 150,
  /** A post's title, in characters */
  TITLE_MAX_LENGTH: 200,
  /** A post's body, in characters */
  BODY_MAX_LENGTH: 20000,
  /** A comment, in characters */
  COMMENT_MAX_LENGTH: 2000,
  /** What to search for, in characters */
  SEARCH_QUERY_MAX_LENGTH: 200
} as const

/** bcrypt reads 72 bytes at most: a longer password is refused, rather than cut short silently. */
export const MAX_PASSWORD_BYTES = 72
