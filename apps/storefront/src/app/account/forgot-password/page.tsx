'use client';

import { useState } from 'react';
import { callApi } from '../../../lib/client-api';

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    const result = await callApi('/auth/customer/password-reset/request', {
      method: 'POST',
      body: { email: email.trim() },
    });
    // The API answers 202 whether or not the account exists; so does this page.
    if (result.ok) setSent(true);
    else setError(result.message);
  };

  return (
    <>
      <h1>Reset your password</h1>
      {sent ? (
        <p className="notice">
          If an account exists for {email.trim()}, we’ve emailed a link to reset its password.
        </p>
      ) : (
        <form onSubmit={(e) => void submit(e)} className="auth">
          <label>
            Email
            <input
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </label>
          <button type="submit">Email me a reset link</button>
          {error && <p className="error">{error}</p>}
        </form>
      )}
    </>
  );
}
