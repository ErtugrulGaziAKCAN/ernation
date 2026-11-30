import { FileText } from 'lucide-react';
import { lazy, Suspense, type ReactNode } from 'react';
import { parseIcon } from './icons';

// A page's icon wherever a page is drawn (sidebar rows, tabs, breadcrumb, page header, page
// links, subpages, mentions, pickers): its emoji, its Lucide icon in its colour, or its image
// (an uploaded file or an https address); the page glyph when it has none or an unknown value.

const LucideGlyph = lazy(() => import('./LucideGlyph'));

export function PageIcon(props: {
  icon: string | null | undefined;
  size?: number;
  fallback?: ReactNode;
  emojiClass?: string;
  /** The emoji is decoration (a page link's name already says the page). */
  hidden?: boolean;
}) {
  const { icon, size = 18, fallback, emojiClass = 'emoji', hidden } = props;
  const v = parseIcon(icon);
  if (!v) return <>{fallback ?? <FileText size={size} aria-hidden />}</>;
  if (v.kind === 'emoji') return <span className={emojiClass} aria-hidden={hidden || undefined}>{v.emoji}</span>;
  if (v.kind === 'image') {
    return <img className="page-icon-image" src={v.src} alt="" width={size} height={size} draggable={false} referrerPolicy="no-referrer" />;
  }
  return (
    <Suspense fallback={<span className="ern-lucide-wait" style={{ width: size, height: size }} />}>
      <LucideGlyph name={v.name} color={v.color} size={size} />
    </Suspense>
  );
}
