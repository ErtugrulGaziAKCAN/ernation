// People and pages: name(person), email(person), id(person or page), and id() for the formula's
// own row. `.prop("…")` on a page is the checker's (Task 2).
import type { Computed, FType } from '../../database';
import type { Registry } from '../types';
import { ArgType, define, EMPTY, loose } from './util';

function person(v: Computed): string | null {
  if (v.t === 'person') return v.v;
  if (v.t === 'empty') return null;
  throw new ArgType('person', v.t);
}

const idable = (t: FType) => t === 'person' || loose(t) || (typeof t === 'object' && 'page' in t);

export function registerPeople(r: Registry): void {
  const field = (name: 'name' | 'email') =>
    define(r, name, {
      params: ['person'],
      returns: 'text',
      run: ([v], ctx) => {
        const id = person(v!);
        const user = id === null ? null : ctx.user(id);
        return user ? { t: 'text', v: user[name] } : EMPTY;
      },
    });
  field('name');
  field('email');
  define(r, 'id', {
    params: [],
    optional: ['any'],
    returns: ([t], fail) => (t === undefined || idable(t) ? 'text' : fail('page', t)),
    run: ([v], ctx) => {
      if (!v) return { t: 'text', v: ctx.row.id };
      if (v.t === 'person' || v.t === 'page') return { t: 'text', v: v.v };
      if (v.t === 'empty') return EMPTY;
      throw new ArgType('page', v.t);
    },
  });
}
