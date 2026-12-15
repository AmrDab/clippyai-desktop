import { describe, it, expect } from 'vitest';
import { clip, taskFromTranscript, isStopRequest, approvalAnswer, isAllDone, LIVE_APPEND_MAX, VOICE_APPROVABLE } from '../src/main/live-core';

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

  it('takes only a whole short yes or no as an answer', () => {
    expect(approvalAnswer('Yes.')).toBe('yes');
    expect(approvalAnswer('okay')).toBe('yes');
    expect(approvalAnswer('Go ahead!')).toBe('yes');
    expect(approvalAnswer("No, don't")).toBe('no');
    expect(approvalAnswer('nope')).toBe('no');
    expect(approvalAnswer('yes, and delete the other files too')).toBeNull();
    expect(approvalAnswer('sure, send it to everyone')).toBeNull();
    expect(approvalAnswer('yes?')).toBeNull();
    expect(approvalAnswer('what will it send?')).toBeNull();
  });

  it('a spoken yes never approves sending, deleting, code or system changes', () => {
    for (const c of ['destructive_send', 'destructive_file', 'destructive_exec', 'destructive_web', 'system_control']) {
      expect(VOICE_APPROVABLE.has(c)).toBe(false);
    }
    expect(VOICE_APPROVABLE.has('desktop_input')).toBe(true);
  });

  it('clips long text to one line under the limit', () => {
    const long = 'word '.repeat(1000);
    const c = clip(long);
    expect(c.length).toBeLessThanOrEqual(LIVE_APPEND_MAX);
    expect(c.endsWith('…')).toBe(true);
    expect(clip('a\n\nb')).toBe('a b');
  });

  it('hears the end of the conversation', () => {
    expect(isAllDone('All done.')).toBe(true);
    expect(isAllDone("okay thanks, that's all")).toBe(true);
    expect(isAllDone('Hey Clippy, bye!')).toBe(true);
    expect(isAllDone("I'm done for now")).toBe(true);
    expect(isAllDone('tell me when the download is done')).toBe(false);
    expect(isAllDone('done with the email, now open Spotify')).toBe(false);
  });
});
