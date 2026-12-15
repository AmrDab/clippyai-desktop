import { describe, it, expect } from 'vitest';
import { parsePs, matchByName } from '../src/main/mac-processes';

const PS = `
    1     0   0.0  12000 /sbin/launchd
  401     1   1.5 210000 /System/Applications/FaceTime.app/Contents/MacOS/FaceTime
  402     1   9.0 900000 /Applications/Safari.app/Contents/MacOS/Safari
  403   402   2.0 300000 /System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.WebContent.xpc/Contents/MacOS/com.apple.WebKit.WebContent
  404     1   0.1  50000 /System/Library/CoreServices/Finder.app/Contents/MacOS/Finder
  405     1   0.3  80000 /Applications/Microsoft Word.app/Contents/MacOS/Microsoft Word
`;

describe('Mac processes', () => {
  const procs = parsePs(PS);

  it('reads ps output, paths with spaces included', () => {
    expect(procs).toHaveLength(6);
    expect(procs[5]).toMatchObject({ pid: 405, app: 'Microsoft Word', name: 'Microsoft Word', rssKb: 80000 });
  });

  it('matches an app by its name, case ignored, ".app" allowed', () => {
    expect(matchByName(procs, 'facetime').map((p) => p.pid)).toEqual([401]);
    expect(matchByName(procs, 'Safari.app').map((p) => p.pid)).toEqual([402]);
    expect(matchByName(procs, 'microsoft word').map((p) => p.pid)).toEqual([405]);
  });

  it('never targets Finder, launchd or Clippy itself', () => {
    expect(matchByName(procs, 'Finder')).toEqual([]);
    expect(matchByName(procs, 'launchd')).toEqual([]);
    expect(matchByName(procs, 'Safari', [402])).toEqual([]);
  });
});
