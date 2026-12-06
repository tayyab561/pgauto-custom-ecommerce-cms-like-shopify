'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { callApi } from '../../../lib/client-api';
import { readFragmentToken } from '../../../lib/fragment-token';

/** `/account/verify-email#token=…`. Verifies once on load; the token is single-use. */
export default function VerifyEmailPage() {
  const [state, setState] = useState<'working' | 'done' | 'failed' | 'missing'>('working');
  const started = useRef(false);

  useEffect(() => {
    // React's dev double-invoke would spend the single-use token twice.
    if (started.current) return;
    started.current = true;
    const token = readFragmentToken(window.location.hash);
    window.history.replaceState(null, '', window.location.pathname);
    if (!token) return setState('missing');
    void callApi('/auth/customer/verify-email', { method: 'POST', body: { token } }).then(
      (result) => setState(result.ok ? 'done' : 'failed'),
    );
  }, []);

  return (
    <>
      <h1>Verify your email</h1>
      {state === 'working' && <p>Verifying…</p>}
      {state === 'done' && (
        <p className="notice">
          Thanks — your email address is verified. <Link href="/account">Go to your account</Link>
        </p>
      )}
      {(state === 'failed' || state === 'missing') && (
        <p className="error">
          This verification link is invalid or has expired. Sign in and request a new one from{' '}
          <Link href="/account">your account</Link>.
        </p>
      )}
    </>
  );
}
