// Public sign-up was removed: it let any visitor create an account and choose
// its role. Accounts now come from the activation link sent by the onboarding
// site, or from an admin adding team members. Old links land on the login page.
import { redirect } from 'next/navigation';

export default function SignupPage() {
  redirect('/auth/login');
}
