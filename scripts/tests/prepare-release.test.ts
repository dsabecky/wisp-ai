import * as NodeServices from '@effect/platform-node/NodeServices';
import { expect, layer } from '@effect/vitest';
import { ConfigProvider, Effect } from 'effect';
import { nightlyReleaseVersion } from '../prepare-release.ts';
import { gitIn, temporaryDirectory, writeFiles } from './fixtures.ts';

const identity = ConfigProvider.layer(
  ConfigProvider.fromUnknown({ GITHUB_RUN_NUMBER: '12', GITHUB_RUN_ATTEMPT: '1' }),
);

layer(NodeServices.layer)((it) => {
  it.effect(
    'a Nightly version follows the newer of the committed version and the last Stable tag',
    () =>
      Effect.gen(function* () {
        const root = yield* temporaryDirectory('wisp-nightly-version-');
        const git = gitIn(root);
        yield* git('init', '--quiet');
        yield* writeFiles(root, { 'package.json': '{"version":"0.3.2"}\n' });
        yield* git('add', 'package.json');
        yield* git('commit', '--quiet', '-m', 'stable');
        yield* git('tag', 'v0.3.2');
        yield* git('commit', '--quiet', '--allow-empty', '-m', 'nightly');
        const sha = yield* git('rev-parse', 'HEAD');
        expect(yield* nightlyReleaseVersion(sha, root).pipe(Effect.provide(identity))).toBe(
          '0.3.3-nightly.12.1',
        );

        yield* git('tag', 'v0.4.0');
        expect(yield* nightlyReleaseVersion(sha, root).pipe(Effect.provide(identity))).toBe(
          '0.4.1-nightly.12.1',
        );
      }),
  );
});
