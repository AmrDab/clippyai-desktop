import { describe, it, expect } from 'vitest';
import { isPlainChat } from '../src/main/plain-chat';

describe('isPlainChat — light (plain chat)', () => {
  it.each([
    'hi',
    'Hello Clippy!',
    'how are you today?',
    "what's 17 times 23?",
    'What is the capital of Australia?',
    'define photosynthesis',
    'tell me a joke',
    'any tips for sleeping better?',
    'who wrote Pride and Prejudice',
    'thanks, you are the best',
    'explain recursion like I am five',
  ])('%s', (text) => {
    expect(isPlainChat(text)).toBe(true);
  });
});

describe('isPlainChat — full', () => {
  it.each([
    // action verbs, also inflected
    'open chrome',
    'Close Spotify please',
    'can you send Bob a quick note',
    'email my boss that I am late',
    'reply to Sarah',
    'delete the old screenshots',
    'save it as a pdf',
    'download the latest release',
    'install python',
    'play some jazz',
    'search for cheap flights',
    'look up the weather in Paris',
    'go to my inbox',
    'remind me at 5 to call mom',
    'remember my favourite colour is green',
    'please memorize that my dog is called Biscuit',
    'set a timer for 10 minutes',
    'turn off wifi',
    'make a folder called Taxes',
    'create a new document',
    'fix the formatting',
    'I typed something wrong, copied it and pasted it',
    'keep running the backup',
    'write to Alex about lunch',
    // screen / deictic words
    'what is on my screen',
    'what does this mean',
    'is that right',
    'summarize the page',
    'how many tabs do I have',
    'what is in my clipboard',
    'look at the selected text',
    // URLs, paths, files
    'what is https://example.org about',
    'tell me about example.com',
    'what is in C:\\Users\\me\\notes',
    'what is report.docx',
    // app names
    'how is my outlook inbox',
    'is slack down',
  ])('%s', (text) => {
    expect(isPlainChat(text)).toBe(false);
  });

  it('empty text is full', () => {
    expect(isPlainChat('   ')).toBe(false);
  });

  it('an attached image, a pending approval or task is full', () => {
    expect(isPlainChat('hi', { attachedImage: true })).toBe(false);
    expect(isPlainChat('hi', { pending: true })).toBe(false);
  });

  it('an answer to a question Clippy just asked is a follow-up: full', () => {
    expect(isPlainChat('sure', { lastReply: 'Want me to tidy those up?' })).toBe(false);
    expect(isPlainChat('sure', { lastReply: 'Want me to tidy those up? 📎' })).toBe(false);
    expect(isPlainChat('sure', { lastReply: 'Done! Your desktop is tidy.' })).toBe(true);
    expect(isPlainChat('what is 17 times 6', { lastReply: 'Happy to help. Anything else?' })).toBe(true);
    expect(isPlainChat('yes', { lastReply: 'Should I open Outlook for you?' })).toBe(false);
  });

  it('live information (weather, news, prices, time) is full', () => {
    for (const t of ["what's the weather in Irvine today?", 'any news about the election', 'what time is it in Tokyo', 'bitcoin price', 'how did the Lakers score']) {
      expect(isPlainChat(t)).toBe(false);
    }
  });

  it('a known app or an installed skill named in the message is full', () => {
    expect(isPlainChat('how is notion doing', { knownApps: ['notion'] })).toBe(false);
    expect(isPlainChat('how is notion doing', { knownApps: ['EXCEL.exe', 'ab'] })).toBe(true);
    expect(isPlainChat('use boston-weather', { skillNames: ['boston-weather'] })).toBe(false);
  });

  it('a message with non-English letters is full (the word lists are English)', () => {
    expect(isPlainChat('ouvre le fichier résumé')).toBe(false);
  });
});
