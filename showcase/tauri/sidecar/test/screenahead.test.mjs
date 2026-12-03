// Reading the front window ahead of the model (screenahead.mjs): which requests get the front window's text attached,
// and how it is worded and cut. 17% of logged turns began with the model asking for a look at the screen, a whole model
// round (15 s in the middle case) spent on a read that takes 0.14 s. Run: npm test
import assert from 'node:assert/strict';
import { SCREEN_AHEAD_CHARS, SCREEN_AHEAD_DEFAULT, SCREEN_AHEAD_MODES, frontReadLine, frontReadWhy } from '../screenahead.mjs';

const why = (o) => frontReadWhy({ mode: 'screen', text: '', jobUnderWay: false, canRead: true, ...o });

assert.deepEqual(SCREEN_AHEAD_MODES, ['screen', 'always', 'off']);
assert.equal(SCREEN_AHEAD_DEFAULT, 'screen', 'screen-related requests only, unless set otherwise');

// 'screen': the router's own two signals. Its words for computer use…
assert.equal(why({ text: 'click the Upload button' }), 'words');
assert.equal(why({ text: 'what is on my screen right now?' }), 'words');
assert.equal(why({ text: 'what is seven times eight?' }), null, 'nothing about the screen: nothing is read');
// …and a screen job under way: the request before used a screen tool a moment ago.
assert.equal(why({ text: 'and the one below it?', jobUnderWay: true }), 'job');
assert.equal(why({ text: 'thanks', jobUnderWay: true }), null, 'chit-chat is never a reason, as in the router');
// Never for a line that isn't the user's, or with nothing said.
assert.equal(why({ text: '(System, not Ken: a reminder is due.)', jobUnderWay: true }), null);
assert.equal(why({ text: '   ', jobUnderWay: true }), null);
// The helper that reads windows isn't there: nothing to read with.
assert.equal(why({ text: 'click the Upload button', canRead: false }), null);

// 'always' and 'off'; anything else is the default.
assert.equal(why({ mode: 'always', text: 'what is seven times eight?' }), 'always');
assert.equal(why({ mode: 'always', text: '(System line)' }), null, 'still never for a system line');
assert.equal(why({ mode: 'always', text: 'thanks' }), null, 'nor for chit-chat');
assert.equal(why({ mode: 'off', text: 'click the Upload button', jobUnderWay: true }), null);
assert.equal(why({ mode: undefined, text: 'click the Upload button' }), 'words');
assert.equal(why({ mode: 'nonsense', text: 'what is seven times eight?' }), null);

// The line in the live state: says what it is and when it was read, then the reading as read_window gives it.
const line = frontReadLine('Chrome — Cards\n1 button "Video +"\n2 link "Upload"');
assert.match(line, /^- The front window, read for this request just now/);
assert.match(line, /read_window/, 'it names the tool this stands in for');
assert.ok(line.endsWith('Chrome — Cards\n1 button "Video +"\n2 link "Upload"'), 'the reading itself is not reworded');
// A long page is cut, and says so.
const long = frontReadLine(`Chrome — Docs\n${'x'.repeat(SCREEN_AHEAD_CHARS * 2)}`);
assert.ok(long.length < SCREEN_AHEAD_CHARS + 400, `cut to about ${SCREEN_AHEAD_CHARS} characters (${long.length})`);
assert.match(long, /more characters: read_window gives all of it\)$/);
assert.equal(frontReadLine(''), '', 'nothing read: no line');
assert.equal(frontReadLine('   '), '');
// Credentials on screen are hidden as they are in a read_window result (the tool bridge redacts every result; this
// reading skipped it, review 3 Dec): a bearer token, a JWT, a private key, and a value of one of Jarvis's own secrets.
{
  const own = 'zq-own-secret-4c1e9b7a2d';
  const screen = [
    'Terminal — curl',
    'curl -H "Authorization: Bearer abcdef0123456789abcdef" https://api.example.com',
    'token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----',
    `pasted: ${own}`,
    '1 button "Send"',
  ].join('\n');
  const hidden = frontReadLine(screen, SCREEN_AHEAD_CHARS, { secrets: [own] });
  for (const s of ['abcdef0123456789abcdef', 'eyJhbGciOiJIUzI1NiJ9', 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC', own]) assert.ok(!hidden.includes(s), `hidden: ${s}`);
  assert.match(hidden, /\[REDACTED\]/);
  assert.ok(hidden.includes('1 button "Send"') && hidden.includes('Terminal — curl'), 'the rest of the reading is as read');
  // By default the secrets are this process's own, as the tool bridge's are (environmentSecrets(process.env)).
  process.env.SCREENAHEAD_TEST_API_KEY = own;
  assert.ok(!frontReadLine(`pasted: ${own}`).includes(own), 'a value from the environment is hidden without being passed');
  delete process.env.SCREENAHEAD_TEST_API_KEY;
}
console.log('screen ahead tests passed');
