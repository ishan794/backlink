import { test } from 'node:test';
import assert from 'node:assert/strict';

test('emailed verification codes are read only from mail that names the site', async () => {
  const { extractVerificationCode, verifyCodeConfig } = await import('../dist/services/backlinks/mailbox.js');
  const cognito = '<p>Welcome to OpenUpvote!</p><p>Your verification code is <b>482913</b></p>';
  assert.equal(extractVerificationCode('Your verification code', cognito, 'no-reply@verificationemail.com', ['openupvote.com']), '482913');
  // Sender on the site's own domain is enough even when the body does not name it.
  assert.equal(extractVerificationCode('Confirm your account', 'Your confirmation code: 5521', 'noreply@mail.example.com', ['example.com']), '5521');
  // Another site's code is never used.
  assert.equal(extractVerificationCode('Your verification code', 'Thanks for joining Foo. Your verification code is 111222', 'no-reply@verificationemail.com', ['openupvote.com']), null);
  // A newsletter that mentions the site but is not a verification email.
  assert.equal(extractVerificationCode('Weekly digest', 'Top launches on OpenUpvote this week: 120000 votes', 'news@openupvote.com', ['openupvote.com']), null);

  assert.equal(verifyCodeConfig({ register_config_json: null }), null);
  assert.equal(verifyCodeConfig({ register_config_json: JSON.stringify({ verify_code: { url: 'http://x.com/v', code_selector: '#c', submit_selector: 'button' } }) }), null);
  assert.deepEqual(verifyCodeConfig({ register_config_json: JSON.stringify({ verify_code: { url: 'https://x.com/v', code_selector: '#c', submit_selector: 'button' } }) }),
    { url: 'https://x.com/v', code_selector: '#c', submit_selector: 'button' });
});

test('an emailed sign-in link on the site domain is picked over other site links', async () => {
  const { extractVerificationLinks } = await import('../dist/services/backlinks/mailbox.js');
  const html = '<a href="https://pushmyproject.com/?utm_source=mail&utm_medium=email&utm_campaign=x">Home</a>'
    + '<a href="https://pushmyproject.com/auth/callback?token=abcdefghijklmnopqrstuvwxyz">Sign in</a>'
    + '<a href="https://evil.example/auth/callback?token=zzzzzzzzzzzzzzzzzzzzzzzzzz">Sign in</a>'
    + '<a href="https://pushmyproject.com/unsubscribe?u=1234567890123456789012">Unsubscribe</a>';
  const links = extractVerificationLinks(html, ['pushmyproject.com'], true);
  assert.equal(links[0].url, 'https://pushmyproject.com/auth/callback?token=abcdefghijklmnopqrstuvwxyz');
  assert.ok(links.every((l) => !l.url.includes('evil.example') && !l.url.includes('unsubscribe')));
});
