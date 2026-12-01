import type { PropertyDef } from '@ernation/shared';
import { ExternalLink, Mail, Phone } from 'lucide-react';
import { useT } from '../../i18n';
import type { EditProps } from './CellButton';
import { TextCell } from './TextCell';

// URL, e-mail and phone (parity §2.10): edited as text; beside the value a link opens it: a URL in
// a new tab, an e-mail as mailto:, a phone number as tel:.

export function LinkCell({ prop, value, ...props }: EditProps & { prop: PropertyDef; value: unknown }) {
  const m = useT();
  const href = props.view.kind === 'link' ? props.view.href : null;
  const Icon = prop.type === 'email' ? Mail : prop.type === 'phone' ? Phone : ExternalLink;
  return (
    <div className="db-link-cell">
      <TextCell prop={prop} value={value} {...props} />
      {href && (
        <a
          className="db-link-open"
          data-nav=""
          href={href}
          aria-label={`${m.database.openLink}: ${props.view.kind === 'link' ? props.view.text : ''}`}
          title={m.database.openLink}
          {...(prop.type === 'url' ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
        >
          <Icon size={14} aria-hidden />
        </a>
      )}
    </div>
  );
}
