import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { v1Door } from './door';
import { v1NotFound, v1OnError } from './errors';
import { v1Blocks } from './blocks';
import { v1DataSources, v1PageProperties } from './data-sources';
import { v1Databases } from './databases';
import { v1Pages } from './pages';
import { v1Users } from './users';
import { v1Search } from './search';
import { v1Comments } from './comments';
import { v1FileUploads } from './file-uploads';
import { v1Views } from './views';

// The Notion-shaped REST API (Plan 7; spec §7, §8), mounted at /v1 by index.ts. Every route sits
// behind the door (token, Notion-Version, user, lang) and answers errors as Notion's error object.
// Route files are thin adapters over the functions /api and MCP already use.

export const v1 = new Hono<AppEnv>();

v1.onError(v1OnError);
v1.notFound(v1NotFound);
v1.use('*', v1Door);

v1.route('/users', v1Users);
v1.route('/databases', v1Databases);
v1.route('/data_sources', v1DataSources);
v1.route('/pages', v1Pages);
v1.route('/pages', v1PageProperties);
v1.route('/blocks', v1Blocks);
v1.route('/search', v1Search);
v1.route('/comments', v1Comments);
v1.route('/file_uploads', v1FileUploads);
v1.route('/', v1Views); // /databases/:id/views and /views (Task 7)
