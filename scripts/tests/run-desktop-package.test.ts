import { expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { desktopPackageTask } from '../run-desktop-package.ts';

it.effect('the requested desktop package is checked against the host', () =>
  Effect.sync(() => {
    expect(desktopPackageTask('linux')).toEqual({ task: 'package:linux' });
    expect(desktopPackageTask('linux', 'linux')).toEqual({ task: 'package:linux' });
    expect(desktopPackageTask('win32')).toEqual({ task: 'package:windows' });
    expect(desktopPackageTask('win32', 'windows')).toEqual({ task: 'package:windows' });
    expect(desktopPackageTask('win32', 'linux')).toEqual({ error: 'package:linux runs on Linux.' });
    expect(desktopPackageTask('linux', 'windows')).toEqual({
      error: 'package:windows runs on Windows.',
    });
    expect(desktopPackageTask('darwin')).toEqual({
      error: 'Desktop packaging supports Windows and Linux.',
    });
  }),
);
