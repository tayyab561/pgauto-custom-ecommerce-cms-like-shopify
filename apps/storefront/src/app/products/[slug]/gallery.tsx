import type { StorefrontProductDetail } from '@pgautohub/shared/browser';
import { Picture } from '../../../components/picture';

export function Gallery({
  images,
  title,
}: {
  images: StorefrontProductDetail['images'];
  title: string;
}) {
  if (images.length === 0) return <div className="gallery card-placeholder" aria-hidden="true" />;
  const [main, ...rest] = images;
  return (
    <div className="gallery">
      <Picture image={main!} alt={title} sizes="(max-width: 768px) 100vw, 50vw" priority />
      {rest.length > 0 && (
        <ul className="thumbs">
          {rest.map((image, i) => (
            <li key={`${image.src}-${i}`}>
              <Picture image={image} alt={`${title} — image ${i + 2}`} sizes="120px" />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
