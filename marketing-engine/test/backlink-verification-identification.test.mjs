import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
const cases=[
 ['hidden reset modal','<form><input type=email><input type=password><a>Forgot Password?</a></form><div hidden><h2>Reset password</h2><input name=otp>Enter verification code</div><script>const otp="verification code"</script>','none'],
 ['footer help','<main><form><input type=email><input type=password></form></main><footer><p>Enter verification code sent to email</p><input name=otp></footer>','none'],
 ['aria hidden','<div aria-hidden=true><input autocomplete=one-time-code>Enter verification code</div><main>Sign in</main>','none'],
 ['coupon code','<main><form><h1>Apply coupon code</h1><input name=code inputmode=numeric></form></main>','none'],
 ['payment security code','<main><form>Card number and CVV security code<input name=security_code inputmode=numeric></form></main>','none'],
 ['two factor settings','<main><h1>Account settings</h1>Two-factor authentication is enabled</main>','none'],
 ['email login otp','<main><h1>Sign in</h1><form><p>Enter verification code sent to your email</p><input autocomplete=one-time-code></form></main>','login_otp','email','otp'],
 ['sms login otp','<form><p>Enter the security code sent to your phone by SMS</p><input name=otp></form>','login_otp','sms','otp'],
 ['authenticator','<form><p>Enter the code from your authenticator app</p><input name=totp></form>','login_otp','authenticator','otp'],
 ['split digits','<form><h1>Enter verification code</h1>'+Array(6).fill('<input inputmode=numeric maxlength=1>').join('')+'</form>','login_otp','unknown','otp',6],
 ['generic numeric code','<form><h1>Enter the verification code</h1><input name=code inputmode=numeric maxlength=6></form>','login_otp','unknown','otp'],
 ['transparent container','<main>Sign in<div style="opacity:0"><h1>Enter verification code</h1><input name=otp></div></main>','none'],
 ['email code not ready','<main><h1>Verify your email</h1><p>Enter verification code sent to your email</p></main>','ambiguous','email','otp'],
 ['email link','<main><h1>Verify your email</h1><p>Check your inbox and click the confirmation link.</p></main>','email_verification','email','link'],
 ['email verify code','<main><h1>Verify your email</h1><form><input name=verification_code></form></main>','email_verification','email','otp'],
 ['reset code','<main><h1>Reset password</h1><form><p>Enter verification code sent to your email</p><input name=otp></form></main>','password_reset','email','otp'],
 ['reset email step','<main><h1>Forgot password</h1><form><input type=email><button>Send reset link</button></form></main>','password_reset','email','link'],
 ['instructions pending','<main>Enter the verification code sent to your email</main>','ambiguous','email','otp'],
 ['hidden numeric','<form><h1>Enter verification code</h1><input name=otp style="opacity:0"></form>','ambiguous','unknown','otp'],
];
test('verification identification distinguishes visible OTP, email confirmation, reset and unrelated content',()=>{
 const script=`const assert=require('node:assert/strict');const {launchBrowser,isSignedIn}=require('./dist/services/backlinks/browser.js');const {identifyVerification}=require('./dist/services/backlinks/verification-identification.js');
 (async()=>{const b=await launchBrowser(true);try{const p=await b.newPage();
 for(const [name,html,kind,channel,method,count] of ${JSON.stringify(cases)}){await p.setContent(html);const result=await identifyVerification(p);assert.equal(result.kind,kind,name+': '+JSON.stringify(result));if(channel)assert.equal(result.channel,channel,name);if(method)assert.equal(result.method,method,name);if(count)assert.equal(result.field_count,count,name);assert(!JSON.stringify(result).includes('123456'));}
 await p.setContent('<main><span id=success>Account</span><form><h1>Enter verification code</h1><input autocomplete=one-time-code value=123456></form></main>');assert.equal(await isSignedIn(p,{success_selector:'#success'},'https://example.com/login'),false);
 await p.setContent('<iframe srcdoc="<form><p>Enter verification code</p><input name=otp></form>"></iframe>');await p.waitForTimeout(200);assert.equal((await identifyVerification(p)).kind,'login_otp');
 await p.setContent('<iframe hidden srcdoc="<form><p>Enter verification code</p><input name=otp></form>"></iframe>');assert.equal((await identifyVerification(p)).kind,'none');
 }finally{await b.close()}})().then(()=>process.exit(0)).catch(e=>{console.error(e.stack);process.exit(1)});`;
 const r=spawnSync(process.execPath,['-e',script],{encoding:'utf8',timeout:60000});assert.equal(r.status,0,r.stderr);
});
