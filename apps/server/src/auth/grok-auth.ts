import {
  Clock,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FiberMap,
  Layer,
  Option,
  Redacted,
  Ref,
  Schema,
  Scope,
  Semaphore,
  Stream,
  SubscriptionRef,
} from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';
import type { HttpClientResponse } from 'effect/http';
import { GROK_SUBSCRIPTION_ID } from '@wisp/protocol/providers';
import { errorMessage } from '#/platform/errors';
import { SecretVault } from '#/platform/secret-vault';
import type { SecretVaultError } from '#/platform/secret-vault';
import { GrokAuthError, grokRequestFailed, withGrokDeadline } from './errors.ts';
import type { GrokRequestError } from './errors.ts';

export { GROK_SUBSCRIPTION_ID };

// Public client used by Grok's own browser sign-in. Wisp never sends an API key
// for this session; the server keeps the refresh token in the OS vault.
const ISSUER = 'https://auth.x.ai';
const CLIENT_ID = 'b1a00492-073a-47ea-816f-4c329264a828';
const SCOPES = [
  'openid',
  'profile',
  'email',
  'offline_access',
  'grok-cli:access',
  'api:access',
  'conversations:read',
  'conversations:write',
  'workspaces:read',
  'workspaces:write',
] as const;
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
export const GROK_PROXY_BASE = 'https://cli-chat-proxy.grok.com/v1';
// The proxy answers HTTP 426 when this is missing or older than 1.0.13
// ("Grok CLI version (none) is outdated"). Keep it on a current stable CLI release.
export const GROK_CLIENT_VERSION = '1.0.92';
const ALLOWED_HOSTS = new Set(['accounts.x.ai', 'auth.x.ai']);
const ACCOUNTS_KEY = 'grok:accounts';
const MODELS_TTL = 300_000;
const RENEW_BEFORE = 60_000;
const MAX_PROFILES = 4;

const Token = Schema.RedactedFromValue(Schema.NonEmptyString);

const TokenSet = Schema.Struct({
  accessToken: Token,
  refreshToken: Token,
  expiresAt: Schema.Finite,
  scopes: Schema.Array(Schema.String),
});
type TokenSet = typeof TokenSet.Type;

const Profile = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  email: Schema.optional(Schema.String.check(Schema.isMaxLength(320))),
  name: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
  tokens: Schema.optional(TokenSet),
  frozen: Schema.optional(Schema.Boolean),
});
type Profile = typeof Profile.Type;

const Saved = Schema.Struct({
  activeId: Schema.optional(Schema.String),
  profiles: Schema.Array(Profile).check(Schema.isMaxLength(MAX_PROFILES)),
});
type Saved = typeof Saved.Type;
const SavedJson = Schema.fromJsonString(Saved);

export type GrokAuthStatus =
  | 'signed_out'
  | 'authorizing'
  | 'disconnecting'
  | 'reauth_required'
  | 'plan_permission_required'
  | 'connected';

/** What Wisp shows about the Grok account. It never carries tokens. */
export interface GrokAuthState {
  readonly status: GrokAuthStatus;
  readonly revision: number;
  readonly activeId: string | null;
  readonly account: string | null;
  readonly message: string;
  readonly profiles: {
    readonly id: string;
    readonly label: string;
    readonly connected: boolean;
  }[];
}

interface DeviceCode {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly interval: number;
  readonly expiresIn: number;
}

interface Attempt {
  readonly aborted: Deferred.Deferred<void>;
  readonly fiber: Fiber.Fiber<void, never>;
  readonly userCode: string;
}

interface State {
  readonly saved: Saved;
  readonly revision: number;
  readonly message: string;
  readonly signingOut: boolean;
  readonly attempt: Option.Option<Attempt>;
}

interface IssuedTokens {
  readonly accessToken: Redacted.Redacted<string>;
  readonly refreshToken: Redacted.Redacted<string>;
  readonly expiresAt: number;
  readonly scopes: readonly string[];
  readonly identity: { readonly id: string; readonly email?: string; readonly name?: string };
}

const fail = (message: string) => Effect.fail(new GrokAuthError({ message }));

const granted = (tokens: TokenSet) =>
  tokens.scopes.includes('grok-cli:access') || tokens.scopes.includes('api:access');

const activeProfile = (state: State) =>
  state.saved.profiles.find((profile) => profile.id === state.saved.activeId);

const sameSession = (state: State, id: string, tokens: TokenSet) => {
  const profile = state.saved.profiles.find((entry) => entry.id === id);
  return (
    !!profile?.tokens &&
    !profile.frozen &&
    Redacted.value(profile.tokens.accessToken) === Redacted.value(tokens.accessToken) &&
    Redacted.value(profile.tokens.refreshToken) === Redacted.value(tokens.refreshToken)
  );
};

function view(state: State, now: number): GrokAuthState {
  const profile = activeProfile(state);
  let status: GrokAuthStatus = 'signed_out';
  if (profile?.tokens) {
    status = profile.frozen
      ? 'reauth_required'
      : granted(profile.tokens)
        ? 'connected'
        : 'plan_permission_required';
    if (!Redacted.value(profile.tokens.refreshToken) && profile.tokens.expiresAt <= now) {
      status = 'reauth_required';
    }
  }
  if (Option.isSome(state.attempt)) {
    status = 'authorizing';
  }
  if (state.signingOut) {
    status = 'disconnecting';
  }
  return {
    status,
    revision: state.revision,
    activeId: state.saved.activeId || null,
    account: profile?.email || profile?.name || null,
    message: state.message,
    profiles: state.saved.profiles.map((entry) => ({
      id: entry.id,
      label: entry.email || entry.name || 'Grok account',
      connected: !!entry.tokens && !entry.frozen,
    })),
  };
}

/** Headers the Grok chat proxy expects, including a current CLI client version. */
export function grokProxyHeaders(token: string, model?: string) {
  const headers = {
    authorization: 'Bearer ' + token,
    'x-xai-token-auth': 'xai-grok-cli',
    'x-grok-client-identifier': 'wisp',
    'x-grok-client-version': GROK_CLIENT_VERSION,
    accept: 'application/json',
  };
  if (model) {
    return { ...headers, 'x-grok-model-override': model.toLowerCase() };
  }
  return headers;
}

const asRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown));
const decodeJwtJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

function jwtPayload(token: string) {
  const part = token.split('.')[1];
  if (!part) {
    return {};
  }
  return Option.getOrElse(
    Option.flatMap(decodeJwtJson(Buffer.from(part, 'base64url').toString('utf8')), asRecord),
    () => ({}),
  );
}

const verificationUrl = (value: string) => {
  const url = URL.parse(value);
  if (
    url === null ||
    url.protocol !== 'https:' ||
    !ALLOWED_HOSTS.has(url.hostname) ||
    url.username ||
    url.password ||
    Array.from(value).some((char) => char.charCodeAt(0) < 32)
  ) {
    return fail('Grok returned an unexpected sign-in page.');
  }
  return Effect.succeed(url.toString());
};

const identityOf = (data: { readonly id_token?: unknown; readonly access_token?: unknown }) => {
  const claims = [data.id_token, data.access_token].flatMap((token) =>
    typeof token === 'string' ? [jwtPayload(token)] : [],
  );
  const claim = claims.find((entry) => typeof entry.sub === 'string' && entry.sub) || {};
  const sub = typeof claim.sub === 'string' ? claim.sub : 'grok-account';
  const email = typeof claim.email === 'string' ? claim.email : undefined;
  const name = typeof claim.name === 'string' ? claim.name : undefined;
  const id = /^[A-Za-z0-9_.:@|-]{1,200}$/.test(sub) ? sub : 'grok-account';
  return { id, email: email?.slice(0, 320), name: name?.slice(0, 200) };
};

/**
 * Signs the player in to Grok with the device-code flow, keeps the saved
 * account in the vault and renews its tokens. Requests to the Grok chat proxy
 * go through `authorized`, which adds the active account's token.
 */
export class GrokAuth extends Context.Service<
  GrokAuth,
  {
    readonly state: Effect.Effect<GrokAuthState>;
    readonly changes: Stream.Stream<GrokAuthState>;
    readonly beginSignIn: Effect.Effect<
      { readonly authorizationUrl: string; readonly userCode: string },
      GrokAuthError | GrokRequestError
    >;
    readonly cancel: Effect.Effect<void>;
    readonly accessToken: (
      rejected?: string,
    ) => Effect.Effect<
      Redacted.Redacted<string>,
      GrokAuthError | GrokRequestError | SecretVaultError
    >;
    readonly rejectSession: (rejectedToken: string) => Effect.Effect<void, SecretVaultError>;
    readonly disconnect: Effect.Effect<GrokAuthState, SecretVaultError>;
    readonly models: Effect.Effect<
      readonly { readonly id: string; readonly name: string }[],
      GrokAuthError | GrokRequestError | SecretVaultError
    >;
    readonly authorized: (
      request: HttpClientRequest.HttpClientRequest,
      model?: string,
    ) => Effect.Effect<
      HttpClientResponse.HttpClientResponse,
      GrokAuthError | GrokRequestError | SecretVaultError,
      Scope.Scope
    >;
  }
>()('@wisp/server/auth/GrokAuth') {}

const make = Effect.fnUntraced(function* () {
  const vault = yield* SecretVault;
  const scope = yield* Effect.scope;
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.transformResponse(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' }),
    ),
  );
  const scopedClient = HttpClient.withScope(client);

  const raw = Redacted.value(yield* vault.read(ACCOUNTS_KEY));
  const saved: Saved = raw ? yield* Schema.decodeEffect(SavedJson)(raw) : { profiles: [] };

  const ref = yield* SubscriptionRef.make<State>({
    saved,
    revision: 0,
    message: '',
    signingOut: false,
    attempt: Option.none(),
  });
  const modelsCache = yield* Ref.make(
    Option.none<{
      readonly id: string | undefined;
      readonly models: readonly { readonly id: string; readonly name: string }[];
      readonly at: number;
    }>(),
  );
  const refreshes = yield* FiberMap.make<
    string,
    Redacted.Redacted<string>,
    GrokAuthError | GrokRequestError | SecretVaultError
  >();
  const saves = yield* Semaphore.make(1);

  const read = SubscriptionRef.get(ref);
  const update = (f: (state: State) => State) => SubscriptionRef.update(ref, f);
  const setMessage = (message: string) => update((state) => ({ ...state, message }));

  const state = Effect.gen(function* () {
    return view(yield* read, yield* Clock.currentTimeMillis);
  });

  const persistAccounts = (next: Saved) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const json = yield* Schema.encodeEffect(SavedJson)(next).pipe(Effect.orDie);
        yield* vault.write(ACCOUNTS_KEY, Redacted.make(json));
        yield* update((current) => ({ ...current, saved: next, revision: current.revision + 1 }));
        yield* Ref.set(modelsCache, Option.none());
      }),
    );

  const exclusive = <A, E, R>(effect: Effect.Effect<A, E, R>) => saves.withPermit(effect);

  const oauthHeaders = {
    accept: 'application/json',
    'x-grok-client-surface': 'ui',
    'x-grok-client-identifier': 'wisp',
  };

  const postForm = (url: string, parameters: Record<string, string>) =>
    client
      .execute(
        HttpClientRequest.post(url).pipe(
          HttpClientRequest.setHeaders(oauthHeaders),
          HttpClientRequest.bodyUrlParams(parameters),
        ),
      )
      .pipe(Effect.mapError(grokRequestFailed), withGrokDeadline('15 seconds'));

  const requestDeviceCode = Effect.gen(function* () {
    const response = yield* postForm(ISSUER + '/oauth2/device/code', {
      client_id: CLIENT_ID,
      scope: SCOPES.join(' '),
      referrer: 'wisp',
    });
    if (response.status < 200 || response.status >= 300) {
      return yield* fail('Cannot reach Grok sign-in. Check your connection and retry.');
    }
    const data = Option.getOrUndefined(
      asRecord(yield* response.json.pipe(Effect.mapError(grokRequestFailed))),
    );
    const userCode = data?.user_code;
    const deviceCode = data?.device_code;
    const verification = data?.verification_uri_complete || data?.verification_uri;
    if (
      typeof userCode !== 'string' ||
      !/^[A-Za-z0-9-]{4,32}$/.test(userCode) ||
      typeof deviceCode !== 'string' ||
      !deviceCode ||
      deviceCode.length > 4096 ||
      typeof verification !== 'string'
    ) {
      return yield* fail('Grok returned an unexpected sign-in response.');
    }
    const interval = typeof data?.interval === 'number' && data.interval > 0 ? data.interval : 5;
    const expiresIn =
      typeof data?.expires_in === 'number' && data.expires_in > 0 ? data.expires_in : 600;
    return {
      deviceCode,
      userCode,
      verificationUri: yield* verificationUrl(verification),
      interval: Math.min(Math.max(interval, 1), 60),
      expiresIn,
    } satisfies DeviceCode;
  });

  const tokensFrom = Effect.fnUntraced(function* (
    data: {
      readonly access_token?: unknown;
      readonly refresh_token?: unknown;
      readonly expires_in?: unknown;
      readonly scope?: unknown;
      readonly id_token?: unknown;
    },
    previous?: TokenSet,
  ) {
    if (typeof data.access_token !== 'string' || !data.access_token) {
      return yield* fail('Grok returned an invalid token response.');
    }
    const expiresIn =
      typeof data.expires_in === 'number' && Number.isFinite(data.expires_in) && data.expires_in > 0
        ? data.expires_in
        : 3600;
    const refreshToken =
      typeof data.refresh_token === 'string' && data.refresh_token
        ? data.refresh_token
        : previous
          ? Redacted.value(previous.refreshToken)
          : undefined;
    if (!refreshToken) {
      return yield* fail('Grok did not return a refresh token. Sign in again.');
    }
    const scopes =
      typeof data.scope === 'string'
        ? data.scope.split(/\s+/).filter(Boolean)
        : previous?.scopes || [...SCOPES];
    return {
      accessToken: Redacted.make(data.access_token),
      refreshToken: Redacted.make(refreshToken),
      expiresAt: (yield* Clock.currentTimeMillis) + expiresIn * 1000,
      scopes,
      identity: identityOf(data),
    } satisfies IssuedTokens;
  });

  const poll = Effect.fnUntraced(function* (device: DeviceCode, aborted: Deferred.Deferred<void>) {
    let interval = device.interval;
    const deadline = (yield* Clock.currentTimeMillis) + Math.max(device.expiresIn, 60) * 1000;
    while (!(yield* Deferred.isDone(aborted))) {
      yield* Deferred.await(aborted).pipe(
        Effect.timeoutOrElse({
          duration: interval * 1000,
          orElse: () => Effect.void,
        }),
      );
      if (yield* Deferred.isDone(aborted)) {
        return yield* fail('Sign-in cancelled.');
      }
      if ((yield* Clock.currentTimeMillis) > deadline) {
        return yield* fail('Sign-in timed out. Please try again.');
      }
      const response = yield* postForm(ISSUER + '/oauth2/token', {
        grant_type: DEVICE_GRANT,
        device_code: device.deviceCode,
        client_id: CLIENT_ID,
      });
      const data =
        Option.getOrUndefined(
          asRecord(yield* response.json.pipe(Effect.orElseSucceed(() => null))),
        ) ?? {};
      if (response.status >= 200 && response.status < 300) {
        return yield* tokensFrom(data);
      }
      const code = typeof data.error === 'string' ? data.error : '';
      if (code === 'authorization_pending') {
        continue;
      }
      if (code === 'slow_down') {
        interval = Math.min(interval + 5, 60);
        continue;
      }
      if (code === 'access_denied') {
        return yield* fail('Grok sign-in was declined. You can try again.');
      }
      if (code === 'expired_token') {
        return yield* fail('Sign-in timed out. Please try again.');
      }
      return yield* fail('Grok could not complete authentication. Please try again.');
    }
    return yield* fail('Sign-in cancelled.');
  });

  const store = (tokens: IssuedTokens, aborted: Deferred.Deferred<void>) =>
    exclusive(
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (yield* Deferred.isDone(aborted)) {
            return yield* fail('Sign-in cancelled.');
          }
          const previous = (yield* read).saved;
          const profile: Profile = {
            id: tokens.identity.id,
            email: tokens.identity.email,
            name: tokens.identity.name,
            tokens: {
              accessToken: tokens.accessToken,
              refreshToken: tokens.refreshToken,
              expiresAt: tokens.expiresAt,
              scopes: [...tokens.scopes],
            },
            frozen: false,
          };
          yield* persistAccounts({ activeId: profile.id, profiles: [profile] });
          if (yield* Deferred.isDone(aborted)) {
            yield* persistAccounts(previous);
            return yield* fail('Sign-in cancelled.');
          }
        }),
      ),
    );

  const finish = (
    device: DeviceCode,
    aborted: Deferred.Deferred<void>,
    published: Deferred.Deferred<void>,
  ) =>
    Effect.gen(function* () {
      yield* Deferred.await(published);
      const tokens = yield* poll(device, aborted);
      if (yield* Deferred.isDone(aborted)) {
        return;
      }
      yield* store(tokens, aborted);
      yield* setMessage('');
    }).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          if (yield* Deferred.isDone(aborted)) {
            return;
          }
          yield* setMessage(
            error instanceof GrokAuthError
              ? error.message
              : 'Sign-in could not be completed. Return to Wisp and try again.',
          );
        }),
      ),
      Effect.ensuring(
        Effect.gen(function* () {
          const current = yield* read;
          if (Option.isSome(current.attempt) && current.attempt.value.aborted === aborted) {
            yield* update((state) => ({
              ...state,
              attempt: Option.none(),
              revision: state.revision + 1,
            }));
          }
        }),
      ),
    );

  const stopAttempt = (cancelled: boolean) =>
    Effect.gen(function* () {
      const attempt = yield* SubscriptionRef.modify(
        ref,
        (current): [Option.Option<Attempt>, State] => [
          current.attempt,
          { ...current, attempt: Option.none() },
        ],
      );
      if (Option.isNone(attempt)) {
        return;
      }
      yield* Deferred.succeed(attempt.value.aborted, undefined);
      yield* Fiber.interrupt(attempt.value.fiber);
      yield* Fiber.await(attempt.value.fiber);
      yield* update((current) => ({
        ...current,
        message: cancelled ? 'Sign-in cancelled.' : current.message,
        revision: current.revision + 1,
      }));
    }).pipe(Effect.uninterruptible);

  const beginSignIn = Effect.gen(function* () {
    if ((yield* read).signingOut) {
      return yield* fail('Wait for disconnection to finish.');
    }
    yield* stopAttempt(false);
    const device = yield* requestDeviceCode;
    const aborted = yield* Deferred.make<void>();
    const published = yield* Deferred.make<void>();
    const fiber = yield* finish(device, aborted, published).pipe(Effect.forkIn(scope));
    yield* update((current) => ({
      ...current,
      attempt: Option.some({ aborted, fiber, userCode: device.userCode }),
      message: 'Confirm this code in your browser: ' + device.userCode,
      revision: current.revision + 1,
    }));
    yield* Deferred.succeed(published, undefined);
    return { authorizationUrl: device.verificationUri, userCode: device.userCode };
  }).pipe(Effect.withSpan('GrokAuth.beginSignIn'));

  const cancel = stopAttempt(true).pipe(Effect.withSpan('GrokAuth.cancel'));

  type RefreshError = GrokAuthError | GrokRequestError | SecretVaultError;

  const freezeFailedRefresh = (
    error: RefreshError,
    superseded: boolean,
    profile: Profile,
    tokens: TokenSet,
  ) =>
    Effect.gen(function* () {
      if (superseded) {
        return yield* error;
      }
      const frozen = yield* exclusive(
        Effect.gen(function* () {
          const current = yield* read;
          if (!sameSession(current, profile.id, tokens)) {
            return false;
          }
          const next: Saved = {
            ...current.saved,
            profiles: current.saved.profiles.map((entry) =>
              entry.id === profile.id ? { ...entry, frozen: true } : entry,
            ),
          };
          yield* persistAccounts(next);
          yield* setMessage(
            'Grok needs a new sign-in. The previous refresh token will not be retried.',
          );
          return true;
        }),
      );
      if (!frozen) {
        return yield* fail('The Grok session changed. Retry.');
      }
      return yield* error instanceof GrokAuthError
        ? error
        : fail('Grok needs a new sign-in. The previous refresh token will not be retried.');
    });

  const refresh = Effect.fnUntraced(function* (profile: Profile, tokens: TokenSet) {
    let superseded = false;
    return yield* Effect.gen(function* () {
      const response = yield* postForm(ISSUER + '/oauth2/token', {
        grant_type: 'refresh_token',
        refresh_token: Redacted.value(tokens.refreshToken),
        client_id: CLIENT_ID,
      });
      if (response.status < 200 || response.status >= 300) {
        return yield* fail('The Grok session needs a new sign-in.');
      }
      const renewed = yield* tokensFrom(
        Option.getOrUndefined(
          asRecord(yield* response.json.pipe(Effect.mapError(grokRequestFailed))),
        ) ?? {},
        tokens,
      );
      const stored = yield* exclusive(
        Effect.gen(function* () {
          const current = yield* read;
          if (!sameSession(current, profile.id, tokens)) {
            return false;
          }
          const next: Saved = {
            ...current.saved,
            profiles: current.saved.profiles.map((entry) =>
              entry.id === profile.id
                ? {
                    ...entry,
                    tokens: {
                      accessToken: renewed.accessToken,
                      refreshToken: renewed.refreshToken,
                      expiresAt: renewed.expiresAt,
                      scopes: [...renewed.scopes],
                    },
                    frozen: false,
                  }
                : entry,
            ),
          };
          yield* persistAccounts(next);
          return true;
        }),
      );
      if (!stored) {
        superseded = true;
        return yield* fail('The Grok session changed. Retry.');
      }
      return renewed.accessToken;
    }).pipe(
      Effect.catch((error: RefreshError) =>
        freezeFailedRefresh(error, superseded, profile, tokens),
      ),
    );
  });

  const token = Effect.fnUntraced(function* (rejected: Option.Option<string>) {
    const current = yield* read;
    if (current.signingOut) {
      return yield* fail('Wisp is disconnecting.');
    }
    const profile = activeProfile(current);
    if (!profile?.tokens || profile.frozen) {
      return yield* fail('Sign in with Grok in Wisp desktop.');
    }
    if (!granted(profile.tokens)) {
      return yield* fail('This Grok account did not grant Wisp access. Sign in again.');
    }
    const tokens = profile.tokens;
    const wasRejected =
      Option.isSome(rejected) && rejected.value === Redacted.value(tokens.accessToken);
    if (!wasRejected && tokens.expiresAt - (yield* Clock.currentTimeMillis) > RENEW_BEFORE) {
      return tokens.accessToken;
    }
    const inFlight = yield* FiberMap.get(refreshes, profile.id);
    const renewal = Option.isSome(inFlight)
      ? inFlight.value
      : yield* FiberMap.run(refreshes, profile.id, refresh(profile, tokens));
    return yield* Fiber.join(renewal);
  });

  const accessToken = (rejected?: string) =>
    token(rejected === undefined ? Option.none() : Option.some(rejected)).pipe(
      Effect.withSpan('GrokAuth.accessToken'),
    );

  const rejectSession = (rejectedToken: string) =>
    exclusive(
      Effect.gen(function* () {
        const current = yield* read;
        const profile = activeProfile(current);
        if (
          !profile?.tokens ||
          profile.frozen ||
          Redacted.value(profile.tokens.accessToken) !== rejectedToken
        ) {
          return;
        }
        const next: Saved = {
          ...current.saved,
          profiles: current.saved.profiles.map((entry) =>
            entry.id === profile.id ? { ...entry, frozen: true } : entry,
          ),
        };
        yield* persistAccounts(next);
        yield* setMessage('Grok rejected this session. Please sign in again.');
      }),
    ).pipe(Effect.withSpan('GrokAuth.rejectSession'));

  const disconnect = Effect.gen(function* () {
    yield* stopAttempt(false);
    yield* update((current) => ({ ...current, signingOut: true }));
    yield* Effect.gen(function* () {
      const profile = activeProfile(yield* read);
      if (profile === undefined) {
        yield* setMessage('Wisp disconnected. Your other apps stay signed in.');
        return;
      }
      const renewal = yield* FiberMap.get(refreshes, profile.id);
      if (Option.isSome(renewal)) {
        yield* Fiber.await(renewal.value);
      }
      const live = (yield* read).saved.profiles.find((entry) => entry.id === profile.id) || profile;
      const refreshToken = live.tokens?.refreshToken;
      let confirmed = true;
      if (refreshToken) {
        confirmed = yield* postForm(ISSUER + '/oauth2/revoke', {
          token: Redacted.value(refreshToken),
          token_type_hint: 'refresh_token',
          client_id: CLIENT_ID,
        }).pipe(
          Effect.map((response) => response.status >= 200 && response.status < 300),
          Effect.catch((error) =>
            Effect.logWarning('Token revocation could not be confirmed').pipe(
              Effect.annotateLogs({ event: 'grok.revoke_failed', error: errorMessage(error) }),
              Effect.as(false),
            ),
          ),
        );
      }
      yield* exclusive(
        Effect.gen(function* () {
          const current = yield* read;
          const cleared = current.saved.profiles.find((entry) => entry.id === profile.id);
          if (!cleared?.tokens) {
            return;
          }
          yield* persistAccounts({
            ...current.saved,
            profiles: current.saved.profiles.map((entry) =>
              entry.id === profile.id ? { ...entry, tokens: undefined, frozen: false } : entry,
            ),
          });
        }),
      );
      yield* setMessage(
        confirmed
          ? 'Wisp disconnected. Your other apps stay signed in.'
          : 'Disconnected locally. Remote revocation could not be confirmed; review Wisp in your xAI account.',
      );
    }).pipe(
      Effect.ensuring(
        update((current) => ({
          ...current,
          signingOut: false,
          revision: current.revision + 1,
        })),
      ),
    );
    return yield* state;
  }).pipe(Effect.withSpan('GrokAuth.disconnect'));

  const sendProxy = Effect.fnUntraced(function* (
    request: HttpClientRequest.HttpClientRequest,
    accessToken: Redacted.Redacted<string>,
    model: string | undefined,
    requestScope: Scope.Scope,
  ) {
    const attemptScope = yield* Scope.fork(requestScope);
    const headers = grokProxyHeaders(Redacted.value(accessToken), model);
    const response = yield* scopedClient
      .execute(HttpClientRequest.setHeaders(request, headers))
      .pipe(Effect.mapError(grokRequestFailed), Scope.provide(attemptScope));
    return { response, attemptScope };
  });

  const authorized = Effect.fn('GrokAuth.authorized')(function* (
    request: HttpClientRequest.HttpClientRequest,
    model?: string,
  ) {
    const requestScope = yield* Effect.scope;
    const firstToken = yield* token(Option.none());
    const first = yield* sendProxy(request, firstToken, model, requestScope);
    if (first.response.status !== 401) {
      return first.response;
    }
    yield* Scope.close(first.attemptScope, Exit.void);
    const renewed = yield* token(Option.some(Redacted.value(firstToken)));
    const second = yield* sendProxy(request, renewed, model, requestScope);
    if (second.response.status === 401) {
      yield* rejectSession(Redacted.value(renewed));
    }
    return second.response;
  });

  const models = Effect.gen(function* () {
    const id = activeProfile(yield* read)?.id;
    const cache = yield* Ref.get(modelsCache);
    if (
      Option.isSome(cache) &&
      cache.value.id === id &&
      (yield* Clock.currentTimeMillis) - cache.value.at < MODELS_TTL
    ) {
      return cache.value.models;
    }
    const data = yield* Effect.gen(function* () {
      const response = yield* authorized(HttpClientRequest.get(GROK_PROXY_BASE + '/models-v2'));
      if (response.status < 200 || response.status >= 300) {
        return yield* fail('Could not load models for this Grok account.');
      }
      return yield* response.json.pipe(Effect.mapError(grokRequestFailed));
    }).pipe(Effect.scoped, withGrokDeadline('15 seconds'));
    const catalog = Option.getOrUndefined(asRecord(data));
    const rows = Array.isArray(data)
      ? data
      : catalog && Array.isArray(catalog.models)
        ? catalog.models
        : catalog && Array.isArray(catalog.data)
          ? catalog.data
          : null;
    if (!Array.isArray(rows)) {
      return yield* fail('Grok returned an unexpected model catalog.');
    }
    const listed: { id: string; name: string }[] = [];
    for (const row of rows) {
      const entry = Option.getOrUndefined(asRecord(row));
      const modelId =
        typeof row === 'string'
          ? row
          : entry
            ? ['id', 'model', 'name']
                .map((key) => entry[key])
                .find((value): value is string => typeof value === 'string' && value.length > 0)
            : undefined;
      if (!modelId || listed.some((model) => model.id === modelId)) {
        continue;
      }
      const name = entry
        ? ['display_name', 'displayName', 'name']
            .map((key) => entry[key])
            .find(
              (value): value is string =>
                typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 200,
            )
        : undefined;
      listed.push({ id: modelId, name: name?.trim() || modelId });
    }
    yield* Ref.set(
      modelsCache,
      Option.some({ id, models: listed, at: yield* Clock.currentTimeMillis }),
    );
    return listed;
  }).pipe(Effect.withSpan('GrokAuth.models'));

  yield* Effect.addFinalizer(() => stopAttempt(true));

  return GrokAuth.of({
    state,
    changes: SubscriptionRef.changes(ref).pipe(
      Stream.drop(1),
      Stream.mapEffect(() => state),
    ),
    beginSignIn,
    cancel,
    accessToken,
    rejectSession,
    disconnect,
    models,
    authorized,
  });
});

/** GrokAuth for the running server. */
export const layer = Layer.effect(GrokAuth, make());
