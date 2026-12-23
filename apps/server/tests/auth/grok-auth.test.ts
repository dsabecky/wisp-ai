import { assert, layer } from '@effect/vitest';
import * as NodeServices from '@effect/platform-node/NodeServices';
import { Context, Deferred, Effect, Fiber, Layer, Redacted, Schedule } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientResponse } from 'effect/http';
import { TestClock } from 'effect/testing';
import * as GrokAuth from '../../src/auth/grok-auth.ts';
import { SecretVault, SecretVaultError } from '../../src/platform/secret-vault.ts';

const jwt = (payload: {
  readonly sub: string;
  readonly email?: string;
  readonly name?: string;
  readonly n?: number;
}) => 'e30.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.sig';

interface Issuer {
  userCode: string;
  verification: string;
  tokenError: string | undefined;
  pending: number;
  accessToken: string;
  refreshToken: string;
  scopes: string;
  catalog: unknown;
  rejected: number;
  catalogStatus: number;
  refreshError: boolean;
  revocation: 'confirmed' | 'unavailable';
  readonly calls: { readonly url: string; readonly body: string }[];
}

interface Vault {
  readonly values: Map<string, string>;
  hold?: {
    readonly text: string;
    readonly entered: Deferred.Deferred<void>;
    readonly release: Deferred.Deferred<void>;
  };
  failing?: boolean;
}

const vaultLayer = (vault: Vault) =>
  Layer.succeed(
    SecretVault,
    SecretVault.of({
      read: (key) => Effect.sync(() => Redacted.make(vault.values.get(key) ?? '')),
      write: (key, value) =>
        Effect.gen(function* () {
          if (vault.failing) {
            return yield* new SecretVaultError({ message: 'Credential storage is unavailable' });
          }
          const text = Redacted.value(value);
          const hold = vault.hold;
          if (hold && text.includes(hold.text)) {
            vault.hold = undefined;
            yield* Deferred.succeed(hold.entered, undefined);
            yield* Deferred.await(hold.release);
          }
          vault.values.set(key, text);
        }),
    }),
  );

const fakeGrok = Effect.sync(() => {
  const issuer: Issuer = {
    userCode: 'ABCD-EFGH',
    verification: 'https://accounts.x.ai/device?user_code=ABCD-EFGH',
    tokenError: undefined,
    pending: 0,
    accessToken: jwt({ sub: 'grok-user', email: 'player@x.ai', name: 'Player' }),
    refreshToken: 'refresh-private',
    scopes: 'openid grok-cli:access api:access',
    catalog: { models: [{ id: 'grok-4.5', display_name: 'Grok 4.5' }] },
    rejected: 0,
    catalogStatus: 200,
    refreshError: false,
    revocation: 'confirmed',
    calls: [],
  };
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const url = new URL(request.url);
      const body =
        request.body._tag === 'Uint8Array' ? new TextDecoder().decode(request.body.body) : '';
      issuer.calls.push({ url: url.href, body });
      if (url.pathname === '/oauth2/device/code') {
        return HttpClientResponse.fromWeb(
          request,
          Response.json({
            device_code: 'device-private',
            user_code: issuer.userCode,
            verification_uri_complete: issuer.verification,
            interval: 1,
            expires_in: 600,
          }),
        );
      }
      if (url.pathname === '/oauth2/token') {
        const params = new URLSearchParams(body);
        if (params.get('grant_type') === 'refresh_token') {
          if (issuer.refreshError) {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({ error: 'invalid_grant' }, { status: 400 }),
            );
          }
          issuer.accessToken = jwt({
            sub: 'grok-user',
            email: 'player@x.ai',
            name: 'Player',
            n: issuer.calls.length,
          });
          return HttpClientResponse.fromWeb(
            request,
            Response.json({
              access_token: issuer.accessToken,
              refresh_token: issuer.refreshToken,
              expires_in: 3600,
              scope: issuer.scopes,
            }),
          );
        }
        if (issuer.pending > 0) {
          issuer.pending--;
          return HttpClientResponse.fromWeb(
            request,
            Response.json({ error: 'authorization_pending' }, { status: 400 }),
          );
        }
        if (issuer.tokenError) {
          return HttpClientResponse.fromWeb(
            request,
            Response.json({ error: issuer.tokenError }, { status: 400 }),
          );
        }
        return HttpClientResponse.fromWeb(
          request,
          Response.json({
            access_token: issuer.accessToken,
            refresh_token: issuer.refreshToken,
            expires_in: 3600,
            scope: issuer.scopes,
            id_token: issuer.accessToken,
          }),
        );
      }
      if (url.pathname === '/oauth2/revoke') {
        return HttpClientResponse.fromWeb(
          request,
          new Response(null, { status: issuer.revocation === 'confirmed' ? 200 : 500 }),
        );
      }
      if (url.pathname === '/v1/models-v2') {
        if (issuer.rejected > 0) {
          issuer.rejected--;
          return HttpClientResponse.fromWeb(request, new Response('denied', { status: 401 }));
        }
        return HttpClientResponse.fromWeb(
          request,
          Response.json(issuer.catalog, { status: issuer.catalogStatus }),
        );
      }
      return HttpClientResponse.fromWeb(request, new Response('missing', { status: 404 }));
    }),
  );
  return { issuer, client };
});

const buildAuth = (vault: Vault, client: HttpClient.HttpClient) =>
  Layer.build(
    GrokAuth.layer.pipe(
      Layer.provide([vaultLayer(vault), Layer.succeed(HttpClient.HttpClient, client)]),
    ),
  ).pipe(Effect.map(Context.get(GrokAuth.GrokAuth)));

const fixture = Effect.gen(function* () {
  const vault: Vault = { values: new Map() };
  const { issuer, client } = yield* fakeGrok;
  const auth = yield* buildAuth(vault, client);
  return { vault, issuer, auth };
});

const signedIn = Effect.gen(function* () {
  const f = yield* fixture;
  const started = yield* f.auth.beginSignIn;
  yield* TestClock.adjust('1 second');
  yield* f.auth.state.pipe(
    Effect.repeat({
      until: (state) => state.status !== 'authorizing',
      schedule: Schedule.spaced('10 millis'),
    }),
  );
  return { ...f, started };
});

const eventually = <E, R>(check: Effect.Effect<boolean, E, R>) =>
  TestClock.withLive(
    check.pipe(Effect.repeat({ until: (done) => done, schedule: Schedule.spaced('10 millis') })),
  );

layer(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer))('GrokAuth', (it) => {
  it.effect('device sign-in stores only the refreshable session', () =>
    Effect.gen(function* () {
      const f = yield* signedIn;
      assert.strictEqual(f.started.userCode, 'ABCD-EFGH');
      assert.strictEqual(f.started.authorizationUrl, f.issuer.verification);
      const state = yield* f.auth.state;
      assert.strictEqual(state.status, 'connected');
      assert.strictEqual(state.account, 'player@x.ai');
      const saved = f.vault.values.get('grok:accounts') ?? '';
      assert.ok(saved.includes('refresh-private'));
      assert.ok(!JSON.stringify(state).includes('refresh-private'));
    }),
  );

  it.effect('a hostile verification page is rejected before polling', () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      f.issuer.verification = 'https://evil.example/device';
      const error = yield* Effect.flip(f.auth.beginSignIn);
      assert.strictEqual(error._tag, 'GrokAuthError');
      assert.strictEqual((yield* f.auth.state).status, 'signed_out');
    }),
  );

  it.effect('cancel during the credential write restores the previous account', () =>
    Effect.gen(function* () {
      const f = yield* signedIn;
      const previous = f.vault.values.get('grok:accounts');
      f.issuer.accessToken = jwt({ sub: 'other', email: 'other@x.ai' });
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      f.vault.hold = { text: 'other@x.ai', entered, release };
      yield* f.auth.beginSignIn;
      yield* TestClock.adjust('1 second');
      yield* Deferred.await(entered);
      const cancelling = yield* Effect.forkChild(f.auth.cancel);
      yield* eventually(f.auth.state.pipe(Effect.map((state) => state.status !== 'authorizing')));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(cancelling);
      assert.strictEqual(f.vault.values.get('grok:accounts'), previous);
      assert.strictEqual((yield* f.auth.state).account, 'player@x.ai');
    }),
  );

  it.effect('a failed credential write keeps the previous account', () =>
    Effect.gen(function* () {
      const f = yield* signedIn;
      const previous = f.vault.values.get('grok:accounts');
      f.vault.failing = true;
      f.issuer.accessToken = jwt({ sub: 'other', email: 'other@x.ai' });
      yield* f.auth.beginSignIn;
      yield* TestClock.adjust('1 second');
      yield* eventually(f.auth.state.pipe(Effect.map((state) => state.status !== 'authorizing')));
      f.vault.failing = false;
      assert.strictEqual(f.vault.values.get('grok:accounts'), previous);
      assert.strictEqual((yield* f.auth.state).account, 'player@x.ai');
    }),
  );

  it.effect('a failed disconnect write keeps the saved session', () =>
    Effect.gen(function* () {
      const f = yield* signedIn;
      f.vault.failing = true;
      const error = yield* Effect.flip(f.auth.disconnect);
      assert.strictEqual(error._tag, 'SecretVaultError');
      f.vault.failing = false;
      assert.ok((f.vault.values.get('grok:accounts') ?? '').includes('refresh-private'));
      assert.strictEqual((yield* f.auth.state).status, 'connected');
    }),
  );

  it.effect('cancel stops the poll', () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      f.issuer.pending = 10;
      yield* f.auth.beginSignIn;
      yield* f.auth.cancel;
      assert.strictEqual((yield* f.auth.state).status, 'signed_out');
      assert.strictEqual((yield* f.auth.state).message, 'Sign-in cancelled.');
    }),
  );

  it.effect('an expired access token is refreshed once', () =>
    Effect.gen(function* () {
      const f = yield* signedIn;
      yield* TestClock.adjust('3600 seconds');
      const token = yield* f.auth.accessToken();
      assert.ok(Redacted.value(token).length > 0);
      assert.ok(f.issuer.calls.some((call) => call.body.includes('refresh_token')));
    }),
  );

  it.effect('a second model-catalog 401 requires a new sign-in', () =>
    Effect.gen(function* () {
      const f = yield* signedIn;
      f.issuer.rejected = 2;
      const error = yield* Effect.flip(f.auth.models);
      assert.strictEqual(error._tag, 'GrokAuthError');
      assert.strictEqual((yield* f.auth.state).status, 'reauth_required');
    }),
  );

  it.effect('a stale catalog 401 does not freeze the session stored by reconnect', () =>
    Effect.gen(function* () {
      const f = yield* signedIn;
      const stale = Redacted.value(yield* f.auth.accessToken());
      f.issuer.accessToken = jwt({ sub: 'grok-user', email: 'player@x.ai', n: 2 });
      yield* f.auth.beginSignIn;
      yield* TestClock.adjust('1 second');
      yield* eventually(f.auth.state.pipe(Effect.map((state) => state.status === 'connected')));
      yield* f.auth.rejectSession(stale);
      assert.strictEqual((yield* f.auth.state).status, 'connected');
    }),
  );

  it.effect('a model-catalog outage leaves the Grok session connected', () =>
    Effect.gen(function* () {
      const f = yield* signedIn;
      f.issuer.catalogStatus = 503;
      const error = yield* Effect.flip(f.auth.models);
      assert.strictEqual(error._tag, 'GrokAuthError');
      assert.strictEqual((yield* f.auth.state).status, 'connected');
    }),
  );

  it.effect('disconnect clears the saved tokens', () =>
    Effect.gen(function* () {
      const f = yield* signedIn;
      yield* f.auth.disconnect;
      assert.strictEqual((yield* f.auth.state).status, 'signed_out');
      assert.ok(!(f.vault.values.get('grok:accounts') ?? '').includes('refresh-private'));
    }),
  );
});
