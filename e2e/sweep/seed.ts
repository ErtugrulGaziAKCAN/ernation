import { join } from 'node:path';

// What seed.setup.ts made, for the screens of the sweep (e2e/.state is
// git-ignored and wiped by e2e/serve.mjs at every start).

export const GUEST = { email: 'misafir@ernation.test', name: 'Misafir Kişi', password: 'e2e-sifre-misafir-1' };
export const LONG_TITLE = 'Çeyrek sonu ürün, tasarım ve mühendislik ortak yol haritası toplantısının ayrıntılı notları ve kararları';
export const LONG_TEAMSPACE = 'Ürün, Tasarım ve Mühendislik Ortak Çalışma Grubu';

/** The seeded pages' titles, by their key in Seed: a page screen must show exactly its own. */
export const TITLES = {
  tree: 'İş Ağacı 🧪',
  child: 'Birinci alt',
  plan: 'Ekip Planı',
  long: LONG_TITLE,
  privatePage: 'Özel Not',
  shared: 'Paylaşılan Not',
  editor: 'Proje Notları',
  locked: 'Kilitli Not',
  allBlocks: 'Tüm Bloklar',
} as const;
export type PageKey = keyof typeof TITLES;

export type Person = 'owner' | 'member' | 'guest';
export type Seed = {
  clientId: string;
  redirect: string;
  genel: string;
  closed: string;
  tree: string;
  child: string;
  plan: string;
  long: string;
  privatePage: string;
  shared: string;
  editor: string;
  locked: string;
  allBlocks: string;
};

const STATE = join(__dirname, '..', '.state');
export const SEED_FILE = join(STATE, 'sweep-seed.json');
export const stateFile = (who: Person) => join(STATE, `sweep-${who}.json`);
