import { Cause, Duration, Effect, Schema } from 'effect';
import type { HttpClientError } from 'effect/http';

/** A ChatGPT account operation failed; `message` is shown to the player as is. */
export class ChatGPTAuthError extends Schema.TaggedError<ChatGPTAuthError>()('ChatGPTAuthError', {
  message: Schema.String,
}) {}

/** A Grok account operation failed; `message` is shown to the player as is. */
export class GrokAuthError extends Schema.TaggedError<GrokAuthError>()('GrokAuthError', {
  message: Schema.String,
}) {}

/**
 * A request to ChatGPT failed before Wisp could read its answer: it did not
 * reach ChatGPT, timed out, or its body was unreadable. `cause` is what the
 * request failed with, as `fetch` reported it, or the deadline's `TimeoutError`.
 */
export class ChatGPTRequestError extends Schema.TaggedError<ChatGPTRequestError>()(
  'ChatGPTRequestError',
  { cause: Schema.Defect() },
) {}

/**
 * A request to Grok failed before Wisp could read its answer: it did not
 * reach Grok, timed out, or its body was unreadable.
 */
export class GrokRequestError extends Schema.TaggedError<GrokRequestError>()('GrokRequestError', {
  cause: Schema.Defect(),
}) {}

/** Keeps what the transport failed with, so the player sees the same message as before. */
export const requestFailed = (error: HttpClientError.HttpClientError) =>
  new ChatGPTRequestError({ cause: error.cause ?? error });

/** Keeps what the transport failed with, so the player sees the same message as before. */
export const grokRequestFailed = (error: HttpClientError.HttpClientError) =>
  new GrokRequestError({ cause: error.cause ?? error });

/**
 * Fails with a `ChatGPTRequestError` when `effect` takes longer than
 * `duration`; its `TimeoutError` says how long ChatGPT had to answer.
 */
export const withDeadline =
  (duration: Duration.Input) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.timeoutOrElse(effect, {
      duration,
      orElse: () =>
        Effect.fail(
          new ChatGPTRequestError({
            cause: new Cause.TimeoutError(
              `ChatGPT did not answer within ${Duration.toSeconds(duration)} seconds.`,
            ),
          }),
        ),
    });

/** Fails with a `GrokRequestError` when `effect` takes longer than `duration`. */
export const withGrokDeadline =
  (duration: Duration.Input) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.timeoutOrElse(effect, {
      duration,
      orElse: () =>
        Effect.fail(
          new GrokRequestError({
            cause: new Cause.TimeoutError(
              `Grok did not answer within ${Duration.toSeconds(duration)} seconds.`,
            ),
          }),
        ),
    });
