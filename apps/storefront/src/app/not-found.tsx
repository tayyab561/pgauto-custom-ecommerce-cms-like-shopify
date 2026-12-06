import Link from 'next/link';

export default function NotFound() {
  return (
    <section className="narrow">
      <h1>Page not found</h1>
      <p>
        That page doesn’t exist or is no longer available. Try{' '}
        <Link href="/search">searching the store</Link>.
      </p>
    </section>
  );
}
