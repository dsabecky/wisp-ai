// The Nightly version a release run builds, resolved once before either platform job.
//   node scripts/resolve-nightly-version.ts
import { Config, Console, Effect, Path } from 'effect';
import { Command } from 'effect/cli';
import { writeOutputs } from './github-actions.ts';
import { nightlyReleaseVersion } from './prepare-release.ts';
import { runScript } from './run-script.ts';

const resolve = Command.make(
  'resolve-nightly-version',
  {},
  Effect.fn(function* () {
    const path = yield* Path.Path;
    const sha = yield* Config.String('GITHUB_SHA');
    const version = yield* nightlyReleaseVersion(sha, path.resolve());
    yield* Console.log(`Nightly version ${version}.`);
    yield* writeOutputs({ version });
  }),
).pipe(Command.withDescription('Resolve the Nightly version for this release run'));

if (import.meta.main) {
  resolve.pipe(Command.run({ version: '1.0.0' }), runScript);
}
