import type { Page } from 'playwright-core';

export type VerificationKind = 'none' | 'login_otp' | 'email_verification' | 'password_reset' | 'ambiguous';
export interface VerificationIdentification {
  kind: VerificationKind;
  method: 'otp' | 'link' | 'password' | 'unknown';
  channel: 'email' | 'sms' | 'authenticator' | 'unknown';
  confidence: 'high' | 'medium' | 'none';
  field_count: number;
  evidence: string[];
}

/** Rendered evidence only. Never reads field values, OTPs, cookies or scripts. */
export async function identifyVerification(page: Page): Promise<VerificationIdentification> {
  const none: VerificationIdentification = {kind:'none',method:'unknown',channel:'unknown',confidence:'none',field_count:0,evidence:[]};
  const findings: VerificationIdentification[] = [];
  for (const frame of page.frames().slice(0, 6)) {
    if (/recaptcha|hcaptcha|challenges\.cloudflare\.com|captcha/i.test(frame.url())) continue;
    if (frame !== page.mainFrame() && !await frame.frameElement().then(async e=>{try{return await e.isVisible();}finally{await e.dispose();}}).catch(()=>false)) continue;
    try {
      const finding = await frame.evaluate(() => {
        const visibility = new WeakMap<Element,boolean>();
        const visible = (e: Element): boolean => {
          const cached=visibility.get(e); if(cached !== undefined)return cached;
          if(e.closest('[hidden],[aria-hidden="true"],[inert]')) return false;
          const r=e.getBoundingClientRect(), s=getComputedStyle(e);
          let result=r.width > 1 && r.height > 1 && s.display!=='none' && s.visibility!=='hidden' && s.visibility!=='collapse';
          for(let parent:Element|null=e; result && parent; parent=parent.parentElement)if(getComputedStyle(parent).opacity==='0')result=false;
          visibility.set(e,result);return result;
        };
        const eligible = (e: Element) => visible(e) && !e.closest('footer,nav,aside,header,[role="navigation"],[role="contentinfo"]');
        const semantic = /(?:^|[^a-z])(?:otp|totp|mfa|one.?time.?code|verification.?code|auth(?:entication)?.?code)(?:$|[^a-z])/i;
        const fields = Array.from(document.querySelectorAll('input')).slice(0,200).filter(e => eligible(e) && !e.disabled && !e.readOnly && !['hidden','email','password','checkbox','radio','submit','button','search','date','file','range','color'].includes(e.type));
        const meta = (e: HTMLInputElement) => [e.name,e.id,e.placeholder,e.getAttribute('aria-label')||'',...(e.labels ? Array.from(e.labels).map(l=>l.innerText) : [])].join(' ').replace(/([a-z])([A-Z])/g,'$1 $2');
        const semanticFields=fields.filter(e=>e.autocomplete==='one-time-code' || semantic.test(meta(e)));
        const digits=fields.filter(e=>e.maxLength===1 && (e.inputMode==='numeric' || e.type==='tel' || e.pattern==='[0-9]*' || e.pattern==='\\d'));
        const modal=Array.from(document.querySelectorAll('[role="dialog"][aria-modal="true"],dialog[open]')).find(e=>visible(e) && (semanticFields.some(field=>e.contains(field)) || /verify.*email|confirm.*email|reset.*password|enter.*code/i.test((e as HTMLElement).innerText)));
        const preferred=semanticFields[0] || digits[0];
        const scope=modal || preferred?.closest('form') || document.querySelector('main,[role="main"]') || document.body;
        const walker=document.createTreeWalker(scope,NodeFilter.SHOW_TEXT);
        const fragments: string[]=[];
        let examined=0;
        while(walker.nextNode() && examined++ < 3000) {
          const parent=walker.currentNode.parentElement;
          if(!parent || !eligible(parent) || parent.closest('script,style,template,noscript')) continue;
          const text=walker.currentNode.textContent?.trim(); if(text)fragments.push(text);
        }
        const headings=Array.from(scope.querySelectorAll('h1,h2,h3,h4,[role="heading"]'));
        if(!modal && scope.parentElement) headings.push(...Array.from(scope.parentElement.children).filter(e=>e.matches('h1,h2,h3,h4,[role="heading"]')));
        const headingText=headings.filter(eligible).map(e=>(e as HTMLElement).innerText).join(' ');
        const text=(headingText+' '+fragments.join(' ')).replace(/\s+/g,' ').slice(0,12000);
        // Metadata from unrelated forms must not affect the active dialog.
        const inScope=(e:Element)=>scope.contains(e);
        const activeSemantic=semanticFields.filter(inScope), activeDigits=digits.filter(inScope), activeFields=fields.filter(inScope);
        const actionCode=/(?:enter|type|provide|input)[^.]{0,65}(?:verification code|authentication code|security code|one[- ]time (?:pass)?code|\botp\b|\d[- ]digit code)|(?:we(?:'ve| have)?\s+sent|code (?:was |has been )?sent)[^.]{0,70}(?:code|email|phone)|enter[^.]{0,25}code[^.]{0,40}(?:sent|email|phone|authenticator)/i.test(text);
        const codeContext=actionCode || /two[- ]factor authentication|multi[- ]factor authentication|authenticator (?:app|code)|one[- ]time (?:pass)?code/i.test(text);
        const reset=/reset (?:your )?password|password reset|forgot (?:your )?password|choose (?:a )?new password|set (?:a )?new password|recover (?:your )?account/i.test(text);
        const verifyEmail=/verify (?:your )?(?:email|email address)|confirm (?:your )?(?:email|email address)|activate (?:your )?account|activation link|confirmation link|verification (?:email|link)/i.test(text);
        const resetHeading=/reset.*password|forgot.*password|new password|recover.*account/i.test(headingText);
        const resetAction=reset && (resetHeading || /password.reset|reset.password|forgot.password|recover/i.test(location.pathname));
        const codeCandidates=activeFields.filter(e=>!/(?:phone|mobile|postal|zip|coupon|cvv|cvc)/i.test(meta(e)) && (e.inputMode==='numeric'||e.type==='tel'||e.type==='number'||/\bcode\b|\bpin\b/i.test(meta(e))||activeFields.length===1));
        const grouped=activeDigits.length>=4 && activeDigits.length<=8;
        const codeCount=activeSemantic.length || (grouped?activeDigits.length:codeContext?codeCandidates.length:0);
        const hasCode=codeCount>0;
        const email=/email|e-mail|inbox/i.test(text), sms=/sms|text message|mobile (?:number|phone)|sent to (?:your )?phone/i.test(text), app=/authenticator|authentication app|totp/i.test(text);
        const channel=app?'authenticator':sms?'sms':email?'email':'unknown';
        const evidence:string[]=[];
        if(modal)evidence.push('visible_dialog');
        if(activeSemantic.length)evidence.push('visible_code_field');
        if(grouped)evidence.push('grouped_digit_fields');
        if(actionCode)evidence.push('visible_code_instruction');
        if(resetAction)evidence.push('password_reset_context');
        if(verifyEmail)evidence.push('email_confirmation_context');
        const irrelevant=/(?:coupon|discount|promo(?:tional)?|postal|zip|cvv|cvc|card number|referral)\s*(?:code|number)?/i.test(text) && !codeContext && !verifyEmail && !resetAction;
        if(irrelevant)return null;
        if(resetAction) return {kind:'password_reset',method:hasCode||actionCode?'otp':Array.from(scope.querySelectorAll('input[type=password]')).some(visible)?'password':'link',channel:!hasCode&&Array.from(scope.querySelectorAll('input[type=email]')).some(visible)?'email':channel,confidence:actionCode&&!hasCode?'medium':'high',field_count:codeCount,evidence};
        if(verifyEmail && actionCode && !hasCode)return {kind:'ambiguous',method:'otp',channel:'email',confidence:'medium',field_count:0,evidence};
        if(verifyEmail && (hasCode || /(?:sent|send|click|open|check|follow|link|inbox)/i.test(text)))return {kind:'email_verification',method:hasCode?'otp':'link',channel:'email',confidence:'high',field_count:codeCount,evidence};
        if(hasCode && (activeSemantic.length || codeContext))return {kind:'login_otp',method:'otp',channel,confidence:'high',field_count:codeCount,evidence};
        if(actionCode)return {kind:'ambiguous',method:'otp',channel,confidence:'medium',field_count:0,evidence};
        return null;
      });
      if (finding) findings.push(finding as VerificationIdentification);
    } catch { /* Navigating/detached frames provide no reliable evidence. */ }
  }
  return findings.find(f=>f.confidence==='high') || findings[0] || none;
}
