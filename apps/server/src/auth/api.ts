import { Effect } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';
import { DesktopApi } from '@wisp/protocol/desktop-api';
import { refused } from '#/platform/errors';
import { AccountOperations } from './accounts.ts';
import { ChatGPTAuth } from './chatgpt.ts';
import { GrokAuth } from './grok-auth.ts';

/** The Desktop API's account routes: the ChatGPT sign-in and its profiles. */
export const authHandlers = HttpApiBuilder.group(
  DesktopApi,
  'auth',
  Effect.fnUntraced(function* (handlers) {
    const auth = yield* ChatGPTAuth;
    const accounts = yield* AccountOperations;
    return handlers.handleAll({
      start: ({ payload }) =>
        accounts
          .run(auth.beginSignIn({ profileId: payload.profileId, newAccount: payload.newAccount }))
          .pipe(Effect.mapError(refused)),
      cancel: () => auth.cancel.pipe(Effect.andThen(auth.state)),
      disconnect: () => accounts.run(auth.disconnect).pipe(Effect.mapError(refused)),
      select: ({ payload }) =>
        accounts.run(auth.select(payload.profileId)).pipe(Effect.mapError(refused)),
    });
  }),
);

/** The Desktop API's Grok account routes: device-code sign-in, cancel and disconnect. */
export const grokHandlers = HttpApiBuilder.group(
  DesktopApi,
  'grok',
  Effect.fnUntraced(function* (handlers) {
    const grok = yield* GrokAuth;
    const accounts = yield* AccountOperations;
    return handlers.handleAll({
      start: () => accounts.run(grok.beginSignIn).pipe(Effect.mapError(refused)),
      cancel: () => grok.cancel.pipe(Effect.andThen(grok.state)),
      disconnect: () => accounts.run(grok.disconnect).pipe(Effect.mapError(refused)),
    });
  }),
);
