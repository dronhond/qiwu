import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';

export const freshEmail=()=>randomUUID()+'@example.test';

// Capture only outbound test mail. Verification, storage and session issuance
// run unchanged through the same public routes used by the browser.
export function mailFixture() {
  const codes=new Map();
  const config={QIWU_SMTP_HOST:'smtp.example.test',QIWU_SMTP_PORT:'465',QIWU_SMTP_USER:'mail@example.test',
    QIWU_SMTP_PASSWORD:'fixture',QIWU_SMTP_FROM:'mail@example.test',
    QIWU_SEND_MAIL:async({to,code})=>{
      assert.match(code,/^\d{6}$/,'test transport received a six-digit verification code');
      codes.set(to.toLowerCase(),code);
    }
  };
  return {config,code:address=>codes.get(address.toLowerCase())};
}
