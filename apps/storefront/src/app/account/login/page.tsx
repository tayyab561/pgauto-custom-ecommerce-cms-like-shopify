import { pageTitle } from '../../../lib/site';
import { AuthForm } from '../auth-form';

export const metadata = { title: pageTitle('Sign in') };

export default function LoginPage() {
  return (
    <>
      <h1>Sign in</h1>
      <AuthForm mode="login" />
    </>
  );
}
