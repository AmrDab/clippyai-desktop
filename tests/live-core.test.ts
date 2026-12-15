import { describe, it, expect } from 'vitest';
import { clip, taskFromTranscript, isStopRequest, approvalAnswer, LIVE_APPEND_MAX } from '../src/main/live-core';

describe('live-core', () => {
  it('drops a wake phrase and filler from the task', () => {
    expect(taskFromTranscript(" 'Kay. Can you open Notepad and type hello for me")).toBe('Can you open Notepad and type hello for me');
    expect(taskFromTranscript('Hey Clippy, open Spotify')).toBe('open Spotify');
    expect(taskFromTranscript('um, so  clippy   find my resume')).toBe('find my resume');
    expect(taskFromTranscript('open the clippy folder')).toBe('open the clippy folder');
    expect(taskFromTranscript(',can you open the calculator')).toBe('can you open the calculator');
  });

  it('knows a bare stop from a task that says stop', () => {
    expect(isStopRequest('Stop.')).toBe(true);
    expect(isStopRequest('never mind')).toBe(true);
    expect(isStopRequest('please cancel that')).toBe(true);
    expect(isStopRequest('stop the music in Spotify')).toBe(false);
    expect(isStopRequest('wait for the download then open it')).toBe(false);
  });

  it('reads yes and no answers', () => {
    expect(approvalAnswer('Yes, go ahead.')).toBe('yes');
    expect(approvalAnswer('okay')).toBe('yes');
    expect(approvalAnswer("No, don't send it")).toBe('no');
    expect(approvalAnswer('what will it send?')).toBeNull();
  });

  it('clips long text to one line under the limit', () => {
    const long = 'word '.repeat(1000);
    const c = clip(long);
    expect(c.length).toBeLessThanOrEqual(LIVE_APPEND_MAX);
    expect(c.endsWith('…')).toBe(true);
    expect(clip('a\n\nb')).toBe('a b');
  });
});
