// Builds the Windows installer or the Linux AppImage and Debian package into
// dist/ with checksums, build metrics and, when signed, updater signatures.
// Only the optimized native executable is reused from the cache; everything it
// bundles is staged fresh.
//   node scripts/build-desktop.ts   (apps/desktop's package:windows or package:linux)
import { createHash } from 'node:crypto';
import { delimiter } from 'node:path';
import { Clock, Console, Effect, FileSystem, Path, Schema } from 'effect';
import { Command } from 'effect/cli';
import { inherit } from './child-process.ts';
import { buildEngine } from './engine/build.ts';
import { resolveModule } from './engine/node-runtime.ts';
import { environmentVariable } from './environment.ts';
import { fetchHttpClient } from './http-client.ts';
import {
  nativeBuildContext,
  nativeBuildKey,
  restoreNativeBinary,
  saveNativeBinary,
} from './native-cache.ts';
import { runScript } from './run-script.ts';
import { stageEngine, stageTauri } from './stage-tauri.ts';
import { writeUpdateManifest } from './update-manifest.ts';

export class DesktopBuildFailed extends Schema.TaggedError<DesktopBuildFailed>()(
  'DesktopBuildFailed',
  { message: Schema.String },
) {}

const PackageJson = Schema.fromJsonString(Schema.Struct({ version: Schema.String }));

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** Milliseconds on the monotonic clock, as fractions like performance.now. */
const now = Effect.map(Clock.monotonicTimeNanos, (nanos) => Number(nanos) / 1_000_000);

const hostBinary = process.platform === 'win32' ? 'wisp.exe' : 'wisp';

const soleBundle = Effect.fnUntraced(function* (
  folder: string,
  extension: string,
  accept: (file: string) => boolean = (file) => file.endsWith(extension),
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = (yield* fs.readDirectory(folder)).filter(
    (file) => accept(file) && !file.endsWith(extension + '.sig'),
  );
  const [file] = files;
  if (files.length !== 1 || file === undefined) {
    return yield* new DesktopBuildFailed({
      message: `Expected one ${extension} bundle in ${folder}.`,
    });
  }
  return path.join(folder, file);
});

const publishOne = Effect.fnUntraced(function* (
  source: string,
  destination: string,
  signed: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.copyFile(source, destination);
  if (signed) {
    yield* fs.copyFile(source + '.sig', destination + '.sig');
  }
  yield* fs.writeFileString(
    destination + '.sha256',
    sha256(yield* fs.readFile(destination)) + '  ' + path.basename(destination) + '\n',
  );
});

const buildDesktop = Effect.gen(function* () {
  const task = yield* environmentVariable('npm_lifecycle_event');
  if (task === 'package:windows' && process.platform !== 'win32') {
    return yield* new DesktopBuildFailed({ message: 'package:windows runs on Windows.' });
  }
  if (task === 'package:linux' && process.platform !== 'linux') {
    return yield* new DesktopBuildFailed({ message: 'package:linux runs on Linux.' });
  }
  if (process.platform !== 'win32' && process.platform !== 'linux') {
    return yield* new DesktopBuildFailed({
      message: 'Desktop packaging supports Windows and Linux.',
    });
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.resolve();
  const desktop = path.resolve('apps/desktop');
  const desktopPackage = path.join(desktop, 'package.json');
  const cli = yield* resolveModule(desktopPackage, '@tauri-apps/cli/tauri.js');
  // Tauri runs Node tools of its own, so it finds this script's Node first.
  const env = {
    PATH: path.dirname(process.execPath) + delimiter + (yield* environmentVariable('PATH')),
  };
  const tauri = (args: readonly string[]) =>
    inherit(process.execPath, [cli, ...args], { cwd: desktop, env });

  const started = yield* now;
  // Stages everything but the engine, which builds while the native executable compiles.
  yield* stageTauri({ packaged: true });
  const staged = yield* now;
  // Build the frontend first: its actual output, including VITE_* substitutions,
  // belongs to the cache key because Tauri embeds it in the native executable.
  const vite = yield* resolveModule(desktopPackage, 'vite/package.json');
  yield* inherit(process.execPath, [path.join(path.dirname(vite), 'bin/vite.js'), 'build'], {
    cwd: desktop,
  });
  const frontendBuilt = yield* now;
  const context = yield* nativeBuildContext(root);
  const key = yield* nativeBuildKey(root, context);
  const cache = path.resolve('node_modules/.cache/wisp-native');
  const executable = path.join(desktop, 'src-tauri/target/release', hostBinary);
  // Custom Tauri overrides may reference inputs outside the checked-in project.
  // They always use a fresh build rather than risk reusing the wrong executable.
  const cacheable = !(yield* environmentVariable('TAURI_CONFIG'));
  const reused =
    cacheable &&
    (yield* environmentVariable('WISP_FORCE_NATIVE_BUILD')) !== '1' &&
    (yield* restoreNativeBinary(cache, key, executable));
  // The native executable does not embed the payload: the bundle step reads it from
  // the source tree, as when a cached executable is reused. So the engine builds
  // while Rust compiles, and joins the payload only after the compiler is done with
  // it. Either failing stops the other.
  const [[engine, engineBuilt]] = yield* Effect.all(
    [
      Effect.zip(buildEngine, now),
      reused ? Effect.void : tauri(['build', '--no-bundle', '--', '--locked']),
    ],
    { concurrency: 'unbounded' },
  );
  if (!reused && cacheable) {
    if (key !== (yield* nativeBuildKey(root, context))) {
      return yield* new DesktopBuildFailed({
        message: 'Native build inputs changed during compilation. No binary was cached.',
      });
    }
    yield* saveNativeBinary(cache, key, executable);
  }
  const nativeBuilt = yield* now;
  yield* stageEngine(engine);
  const nativeBinarySha256 = sha256(yield* fs.readFile(executable));
  // Always assemble current server/agent/addon/simulator resources. Only the
  // unchanged, fully optimized native executable may be reused.
  const signed = Boolean(yield* environmentVariable('TAURI_SIGNING_PRIVATE_KEY'));
  if (process.platform === 'win32') {
    yield* tauri([
      'bundle',
      '--bundles',
      'nsis',
      '--config',
      JSON.stringify({ bundle: { createUpdaterArtifacts: signed } }),
    ]);
  } else {
    yield* tauri([
      'bundle',
      '--bundles',
      'appimage,deb',
      '--config',
      JSON.stringify({ bundle: { createUpdaterArtifacts: signed } }),
    ]);
  }
  const bundled = yield* now;
  yield* fs.makeDirectory('dist', { recursive: true });
  const metricsName =
    process.platform === 'linux' ? 'build-metrics-linux.json' : 'build-metrics.json';
  yield* fs.writeFileString(
    'dist/' + metricsName,
    JSON.stringify(
      {
        nativeCacheHit: reused,
        nativeInputsKey: key,
        nativeBinarySha256,
        milliseconds: {
          stage: staged - started,
          frontend: frontendBuilt - staged,
          // The engine and native executable build at the same time.
          engine: engineBuilt - frontendBuilt,
          native: nativeBuilt - frontendBuilt,
          bundle: bundled - nativeBuilt,
          total: bundled - started,
        },
      },
      null,
      2,
    ),
  );
  const { version } = yield* Schema.decodeEffect(PackageJson)(
    yield* fs.readFileString('package.json'),
  );
  if (process.platform === 'win32') {
    const folder = 'apps/desktop/src-tauri/target/release/bundle/nsis';
    const installer = yield* soleBundle(folder, '.exe', (file) => file.endsWith('-setup.exe'));
    const destination = 'dist/WispAI-' + version + '-windows-x64-setup.exe';
    yield* publishOne(installer, destination, signed);
    if (signed) {
      yield* writeUpdateManifest(version, destination, root);
    }
    yield* Console.log(destination);
    return;
  }
  const arch = process.arch === 'x64' ? 'x64' : process.arch === 'arm64' ? 'arm64' : '';
  if (!arch) {
    return yield* new DesktopBuildFailed({ message: 'Linux packaging supports x64 and arm64.' });
  }
  const bundleRoot = 'apps/desktop/src-tauri/target/release/bundle';
  const appImage = yield* soleBundle(path.join(bundleRoot, 'appimage'), '.AppImage');
  const deb = yield* soleBundle(path.join(bundleRoot, 'deb'), '.deb');
  const appDestination = `dist/WispAI-${version}-linux-${arch}.AppImage`;
  const debDestination = `dist/WispAI-${version}-linux-${arch}.deb`;
  yield* publishOne(appImage, appDestination, signed);
  yield* fs.chmod(appDestination, 0o755);
  // Tauri signs the AppImage for the updater. The .deb is installed by the
  // system package manager and has no updater signature.
  yield* publishOne(deb, debDestination, false);
  yield* Console.log(appDestination);
  yield* Console.log(debDestination);
});

if (import.meta.main) {
  Command.make('build-desktop', {}, () => buildDesktop).pipe(
    Command.withDescription('Build the Windows installer or Linux packages into dist/'),
    Command.run({ version: '1.0.0' }),
    Effect.provide(fetchHttpClient),
    runScript,
  );
}
