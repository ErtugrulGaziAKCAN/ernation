// The extra tools' module loads on its own, before tools.ts (review F8): it imports nothing but
// types from tools.ts, so no "Cannot access before initialization" whichever module loads first.
import { viewsFilesTools } from '../src/mcp/views-files-tools';
import { expect, it } from 'vitest';

it('views-files-tools.ts loads first and tools.ts after it lists its tools', async () => {
  expect(typeof viewsFilesTools).toBe('function');
  const { TOOL_NAMES } = await import('../src/mcp/tools');
  expect(TOOL_NAMES).toEqual(expect.arrayContaining(['create-view', 'get-view', 'update-favorites']));
});

it('a large create-attachment call has its data_base64 cut out before the SDK reads the body (review F3)', async () => {
  const { liftAttachment } = await import('../src/mcp/server');
  const data = 'QUJD'.repeat(100_000);
  const body = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'create-attachment', arguments: { page: 'p', name: 'a.bin', data_base64: data } } });
  const req = (text: string) => new Request('https://ernation.test/mcp', { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': String(text.length) }, body: text });
  const lifted = await liftAttachment(req(body));
  expect(lifted).not.toBeNull();
  const small = (await lifted!.request.json()) as { params: { arguments: { data_base64: string; page: string } } };
  expect(small.params.arguments.page).toBe('p');
  const key = small.params.arguments.data_base64.replace('ernation-lifted:', '');
  expect(lifted!.lifted.get(key)).toBe(data);
  // Another tool, a small body, or a value with an escape: left as it came.
  expect(await liftAttachment(req(body.replace('create-attachment', 'update-page')))).toBeNull();
  expect(await liftAttachment(req(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create-attachment', arguments: { data_base64: 'QUJD' } } })))).toBeNull();
  expect(await liftAttachment(req(body.replace('QUJDQUJD', 'QUJD\\/QUJD')))).toBeNull();
  // A data_base64 key elsewhere than the call's arguments: the check on the small body refuses it.
  const decoy = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { _meta: { data_base64: data }, name: 'create-attachment', arguments: { page: 'p', name: 'a', data_base64: 'QUJD' } } });
  expect(await liftAttachment(req(decoy))).toBeNull();
});
