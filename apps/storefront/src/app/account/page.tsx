import { pageTitle } from '../../lib/site';
import { AccountClient } from './account-client';

export const metadata = { title: pageTitle('Your account') };

export default function AccountPage() {
  return <AccountClient />;
}
