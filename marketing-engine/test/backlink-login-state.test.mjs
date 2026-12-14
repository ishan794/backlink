import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
test('login ignores hidden reset OTP markup and waits for a visible loading spinner',()=>{
 const script=`
 const assert=require('node:assert/strict');
 const {launchBrowser,needsVerificationCode,settleAfterSubmit}=require('./dist/services/backlinks/browser.js');
 (async()=>{
 const browser=await launchBrowser(true);
 try {
 const page=await browser.newPage();
 await page.setContent('<style>.otp-modal{display:none}</style><script>const resetPasswordHint="verification code"</script><div class="otp-modal"><input placeholder="OTP">Enter verification code</div><input type="password">');
 assert.equal(await needsVerificationCode(page),false);
 await page.setContent('<p>Enter the verification code sent to your email</p><input autocomplete="one-time-code">');
 assert.equal(await needsVerificationCode(page),true);
 await page.setContent('<button><span class="spinner-grow" style="display:inline-block;width:10px;height:10px"></span></button><script>setTimeout(()=>{document.querySelector("button").textContent="Login"},1500)</script>');
 const start=Date.now();await settleAfterSubmit(page);assert(Date.now()-start>=1200,'Must wait for the spinner, even without button text');
 }finally {await browser.close()}
 })().then(()=>process.exit(0)).catch(e=>{console.error(e.stack);process.exit(1)});`;
 const r=spawnSync(process.execPath,['-e',script],{encoding:'utf8',timeout:40000});assert.equal(r.status,0,r.stderr);
});
