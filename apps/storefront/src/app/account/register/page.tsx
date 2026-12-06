import { pageTitle } from '../../../lib/site';
import { AuthForm } from '../auth-form';

export const metadata = { title: pageTitle('Create an account') };

export default function RegisterPage() {
  return (
    <>
      <h1>Create an account</h1>
      <p>Guest checkout works too — an account just keeps your order history in one place.</p>
      <AuthForm mode="register" />
    </>
  );
}
