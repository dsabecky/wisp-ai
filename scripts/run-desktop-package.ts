// Dispatches `pnpm build:desktop`, `package:windows` and `package:linux` to the
// matching desktop package task, after checking the requested target against
// the host platform.
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Effect, Schema } from 'effect';
import { inherit } from './child-process.ts';
import { runScript } from './run-script.ts';

export class DesktopPackageFailed extends Schema.TaggedError<DesktopPackageFailed>()(
  'DesktopPackageFailed',
  { message: Schema.String },
) {}

export function desktopPackageTask(platform: NodeJS.Platform, requested?: string) {
  const host = platform === 'linux' ? 'linux' : platform === 'win32' ? 'windows' : '';
  const target = requested || host;
  if (target !== 'linux' && target !== 'windows') {
    return { error: 'Desktop packaging supports Windows and Linux.' } as const;
  }
  if (target === 'linux' && platform !== 'linux') {
    return { error: 'package:linux runs on Linux.' } as const;
  }
  if (target === 'windows' && platform !== 'win32') {
    return { error: 'package:windows runs on Windows.' } as const;
  }
  return { task: target === 'linux' ? 'package:linux' : 'package:windows' } as const;
}

const invoked =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invoked) {
  const selected = desktopPackageTask(process.platform, process.argv[2]);
  runScript(
    Effect.gen(function* () {
      if ('error' in selected) {
        return yield* new DesktopPackageFailed({ message: selected.error });
      }
      const require = createRequire(import.meta.url);
      const turbo = path.join(path.dirname(require.resolve('turbo/package.json')), 'bin/turbo');
      yield* inherit(process.execPath, [turbo, 'run', selected.task, '--filter=@wisp/desktop']);
    }),
  );
}
