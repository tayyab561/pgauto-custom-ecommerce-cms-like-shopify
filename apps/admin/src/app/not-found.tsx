import Link from 'next/link';

export default function NotFound() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-2 p-6 text-sm">
      <p className="font-medium">Page not found.</p>
      <Link href="/products" className="underline">
        Back to products
      </Link>
    </main>
  );
}
