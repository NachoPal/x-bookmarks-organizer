import type { AddressInfo } from 'node:net';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildServer, CROSS_ORIGIN_MESSAGE, UNEXPECTED_HOST_MESSAGE } from '../web/server';
import { Database } from '../db/database';
import { writeSettings } from '../settings/settings';
import {
  MCP_ACCESS_KEY,
  maskMcpToken,
  readMcpAccess,
  regenerateMcpToken,
  setMcpEnabled,
  verifyMcpToken,
} from './access';
import { MCP_DISABLED_MESSAGE } from './http';
import {
  ARTICLE_TEXT_CHARS,
  LIST_TEXT_CHARS,
  MAX_ASSISTANT_LISTS,
  MCP_TOOL_NAMES,
  SHOW_MAX_POSTS,
  SHOW_NOTE_MAX_CHARS,
  SHOW_TITLE_MAX_CHARS,
  ToolInputError,
  deleteList,
  updateList,
} from './tools';
import type { RawBookmark } from '../types';

const WHEN = '2024-06-01T00:00:00.000Z';
const REFRESH_TOKEN = 'x-refresh-token-SECRET-1234';

const bm = (postId: string, text: string, extra: Partial<RawBookmark> = {}): RawBookmark => ({
  postId,
  authorUsername: `user${postId}`,
  authorName: `User ${postId}`,
  text,
  url: `https://x.com/user${postId}/status/${postId}`,
  postCreatedAt: `2024-0${postId}-01T00:00:00.000Z`,
  ...extra,
});

/** A small library with every kind of content a tool can return, plus secrets it must never return. */
function seed(db: Database): void {
  const ai = db.getOrCreateCategory('AI', null, WHEN, 'Machine learning and agents').id;
  const agents = db.getOrCreateCategory('Agents', ai, WHEN, 'Autonomous tool-using systems').id;
  const cooking = db.getOrCreateCategory('Cooking', null, WHEN).id;
  const home: Record<string, number[]> = { '1': [agents], '2': [ai], '3': [cooking], '4': [agents, cooking] };
  db.saveArticleLinkMetadata({
    url: 'https://t.co/link1',
    status: 'ok',
    title: 'Building effective agent harnesses',
    description: 'A field guide',
    image: null,
    siteName: 'Example Blog',
    resolvedUrl: 'https://example.com/harnesses',
    fetchedAt: WHEN,
  });
  db.storeCategorizedBatch(
    [
      bm('1', 'Great read on harness design https://t.co/link1'),
      bm('2', 'Scaling laws revisited'),
      bm('3', 'Sourdough starter tips'),
      bm('4', 'An agent that cooks: tool use in the kitchen'),
    ],
    (b) => home[b.postId]!,
    WHEN,
  );
  const first = db.getBookmarkByPostId('1')!.id;
  db.saveArticle({
    bookmarkId: first,
    url: 'https://t.co/link1',
    status: 'ok',
    title: 'Building effective agent harnesses',
    contentHtml: `<p>${'Evaluation loops matter. '.repeat(2000)}</p>`,
    excerpt: null,
    siteName: null,
    reason: null,
    fetchedAt: WHEN,
  });
  db.saveSummary({ bookmarkId: first, summary: 'How to structure an **agent harness**.', generatedAt: WHEN });
  db.markRead(db.getBookmarkByPostId('2')!.id, WHEN);
  db.setLastSyncedAt(WHEN);
  // Secrets that live in the same database and must never leave through a tool.
  db.setRefreshToken(REFRESH_TOKEN);
  writeSettings(db, { categorizer: 'claude-cli', configuredAt: WHEN } as never);
}

describe('the MCP endpoint', () => {
  let db: Database;
  let app: FastifyInstance;
  let base: string;
  let token: string;

  beforeEach(async () => {
    db = new Database(':memory:');
    seed(db);
    app = buildServer(db);
    await app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    token = setMcpEnabled(db, true).token!;
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  async function connect(bearer: string = token): Promise<Client> {
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
      }),
    );
    return client;
  }

  async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { type: string; text: string }[])[0]!.text;
    return { isError: result.isError === true, text, json: () => JSON.parse(text) };
  }

  it('lists seven read-only tools and three list writes, only delete_list destructive', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'delete_list',
      'get_bookmark',
      'get_list',
      'library_stats',
      'list_categories',
      'list_category_bookmarks',
      'list_lists',
      'search_bookmarks',
      'show_in_app',
      'update_list',
    ]);
    // The in-app chat pre-approves MCP_TOOL_NAMES on this same server: it must be exactly the registered set.
    expect(tools.map((t) => t.name)).toEqual([...MCP_TOOL_NAMES]);
    const writes = ['show_in_app', 'update_list', 'delete_list'];
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(!writes.includes(tool.name));
      expect(tool.annotations?.destructiveHint).toBe(tool.name === 'delete_list');
      expect(tool.annotations?.openWorldHint).toBe(false);
    }
    expect(tools.find((t) => t.name === 'delete_list')!.annotations?.idempotentHint).toBe(true);
    expect(tools.find((t) => t.name === 'update_list')!.annotations?.idempotentHint).toBe(false);
    expect(tools.find((t) => t.name === 'show_in_app')!.description).toMatch(/only creates that list/);
    // A model must reach for update_list, not a second show_in_app, to change a list - and delete only when asked.
    expect(tools.find((t) => t.name === 'update_list')!.description).toMatch(/not show_in_app.*list_lists/s);
    expect(tools.find((t) => t.name === 'delete_list')!.description).toMatch(/ONLY when the owner asks/);
    expect(client.getInstructions()).toMatch(/update_list/);
    expect(client.getInstructions()).toMatch(/delete_list/);
    for (const name of ['search_bookmarks', 'get_bookmark', 'list_category_bookmarks', 'list_lists', 'get_list']) {
      expect(tools.find((t) => t.name === name)!.description).toMatch(/untrusted third-party content/);
    }
    expect(client.getInstructions()).toMatch(/untrusted/);
    await client.close();
  });

  it('search_bookmarks finds a post by its linked article, with a snippet, url and categories', async () => {
    const client = await connect();
    const answer = (await call(client, 'search_bookmarks', { query: 'harnesses' })).json();
    expect(answer.total).toBe(1);
    expect(answer.results[0]).toMatchObject({
      postId: '1',
      url: 'https://x.com/user1/status/1',
      author: '@user1 (User 1)',
      categories: ['AI > Agents'],
      hasSummary: true,
    });
    expect(answer.results[0].match).toContain('«');
    await client.close();
  });

  it('search_bookmarks filters by category path, date window and read state', async () => {
    const client = await connect();
    const inAi = (await call(client, 'search_bookmarks', { category: 'AI' })).json();
    expect(inAi.results.map((r: { postId: string }) => r.postId).sort()).toEqual(['1', '2', '4']);
    const byPath = (await call(client, 'search_bookmarks', { query: 'agent', category: 'ai / agents' })).json();
    expect(byPath.results.map((r: { postId: string }) => r.postId).sort()).toEqual(['1', '4']);
    const window = (await call(client, 'search_bookmarks', { after: '2024-02-01', before: '2024-03-01' })).json();
    // Both ends inclusive, newest post first.
    expect(window.results.map((r: { postId: string }) => r.postId)).toEqual(['3', '2']);
    const read = (await call(client, 'search_bookmarks', { status: 'read' })).json();
    expect(read.results.map((r: { postId: string }) => r.postId)).toEqual(['2']);
    await client.close();
  });

  it('search_bookmarks answers an unknown category or a bad date as a tool error the model can fix', async () => {
    const client = await connect();
    const unknown = await call(client, 'search_bookmarks', { category: 'Gardening' });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toMatch(/list_categories/);
    const badDate = await call(client, 'search_bookmarks', { after: 'last week' });
    expect(badDate.isError).toBe(true);
    await client.close();
  });

  it('get_bookmark returns the post in full, its article text (capped) and its summary', async () => {
    const client = await connect();
    const answer = (await call(client, 'get_bookmark', { postId: 'https://x.com/user1/status/1' })).json();
    expect(answer).toMatchObject({
      postId: '1',
      url: 'https://x.com/user1/status/1',
      author: { username: 'user1', name: 'User 1' },
      categories: ['AI > Agents'],
      summary: 'How to structure an **agent harness**.',
      linkedArticle: {
        url: 'https://example.com/harnesses',
        title: 'Building effective agent harnesses',
        textTruncated: true,
      },
    });
    expect(answer.linkedArticle.text.length).toBeLessThanOrEqual(ARTICLE_TEXT_CHARS + 1);
    const missing = await call(client, 'get_bookmark', { postId: '404' });
    expect(missing.isError).toBe(true);
    await client.close();
  });

  it("get_bookmark and search_bookmarks carry the text in a post's and its quoted post's images", async () => {
    db.storeCategorizedBatch(
      [bm('5', 'Look at this', { quotedPostId: 'q5', media: [] })],
      () => [],
      WHEN,
    );
    const shot = { type: 'photo', previewImageUrl: null, width: null, height: null };
    db.savePostMedia('5', [{ ...shot, mediaKey: '3_1', url: 'https://pbs.twimg.com/media/a.png', altText: 'A slide' }]);
    db.savePostMedia('q5', [{ ...shot, mediaKey: '3_2', url: 'https://pbs.twimg.com/media/b.png', altText: null }]);
    db.setMediaOcrResult('q5', '3_2', { status: 'done', text: 'Quarterly zephyrine report' });

    const client = await connect();
    const answer = (await call(client, 'get_bookmark', { postId: '5' })).json();
    expect(answer.images).toEqual([
      { from: 'post', type: 'photo', altText: 'A slide', text: null },
      { from: 'quoted post', type: 'photo', altText: null, text: 'Quarterly zephyrine report' },
    ]);
    const found = (await call(client, 'search_bookmarks', { query: 'zephyrine' })).json();
    expect(found.results.map((r: { postId: string }) => r.postId)).toEqual(['5']);
    const tools = await client.listTools();
    const getTool = tools.tools.find((t) => t.name === 'get_bookmark')!;
    expect(getTool.description).toMatch(/image/);
    expect(getTool.description).toMatch(/untrusted/);
    await client.close();
  });

  it('list_categories returns the tree with descriptions and rolled-up counts', async () => {
    const client = await connect();
    const { categories } = (await call(client, 'list_categories')).json();
    const ai = categories.find((c: { name: string }) => c.name === 'AI');
    expect(ai).toMatchObject({ description: 'Machine learning and agents', total: 3, unread: 2 });
    expect(ai.children[0]).toMatchObject({ name: 'Agents', total: 2 });
    await client.close();
  });

  it('list_category_bookmarks pages a category and its sub-categories', async () => {
    const client = await connect();
    const page = (await call(client, 'list_category_bookmarks', { category: 'AI', limit: 2 })).json();
    expect(page.category).toMatchObject({ path: 'AI', total: 3, unread: 2 });
    expect(page).toMatchObject({ total: 3, offset: 0, hasMore: true });
    expect(page.bookmarks).toHaveLength(2);
    const rest = (await call(client, 'list_category_bookmarks', { category: 'AI', limit: 2, offset: 2 })).json();
    expect(rest.hasMore).toBe(false);
    for (const entry of [...page.bookmarks, ...rest.bookmarks]) expect(entry.text.length).toBeLessThanOrEqual(LIST_TEXT_CHARS + 1);
    await client.close();
  });

  it('library_stats counts the library and says when it last synced', async () => {
    const client = await connect();
    expect((await call(client, 'library_stats')).json()).toEqual({
      bookmarks: 4,
      unread: 3,
      read: 1,
      favorites: 0,
      withSummary: 1,
      categories: 3,
      oldestPostAt: '2024-01-01T00:00:00.000Z',
      newestPostAt: '2024-04-01T00:00:00.000Z',
      lastSyncedAt: WHEN,
    });
    await client.close();
  });

  it('writes nothing and never returns a credential, a setting or run_state', async () => {
    const dump = () =>
      JSON.stringify([
        db.getAllBookmarks(),
        db.getAllCategories(),
        db.getSummaryForBookmark(db.getBookmarkByPostId('1')!.id),
        readMcpAccess(db),
      ]);
    const before = dump();
    const client = await connect();
    const answers: string[] = [];
    answers.push((await call(client, 'search_bookmarks', { query: 'agent' })).text);
    answers.push((await call(client, 'search_bookmarks', {})).text);
    for (const id of ['1', '2', '3', '4']) answers.push((await call(client, 'get_bookmark', { postId: id })).text);
    answers.push((await call(client, 'list_categories')).text);
    answers.push((await call(client, 'list_category_bookmarks', { category: 'Cooking' })).text);
    answers.push((await call(client, 'library_stats')).text);
    await client.close();

    expect(dump()).toBe(before);
    const everything = answers.join('\n');
    for (const secret of [REFRESH_TOKEN, token, db.getState(MCP_ACCESS_KEY)!, 'claude-cli', 'configuredAt', 'tokenHash']) {
      expect(everything).not.toContain(secret);
    }
  });

  describe('list_lists and get_list', () => {
    const dumpEverything = () =>
      JSON.stringify([db.getAllBookmarks(), db.getAllCategories(), db.getAssistantLists(), readMcpAccess(db)]);
    const ids = (...postIds: string[]) => postIds.map((p) => db.getBookmarkByPostId(p)!.id);

    it('list_lists answers an empty library of lists', async () => {
      const client = await connect();
      expect((await call(client, 'list_lists')).json()).toEqual({ lists: [] });
      await client.close();
    });

    it('list_lists returns every list with id, title, note, post count and created date, no posts', async () => {
      const a = db.createAssistantList({ title: 'Older', note: 'First one', bookmarkIds: ids('1', '2') });
      const b = db.createAssistantList({ title: 'Newer', note: null, bookmarkIds: ids('3') });
      const client = await connect();
      const res = await call(client, 'list_lists');
      const answer = res.json();
      // The Lists page's order: a new list goes first.
      expect(answer.lists.map((l: { id: number }) => l.id)).toEqual([b.id, a.id]);
      expect(answer.lists[1]).toEqual({
        id: a.id,
        title: 'Older',
        note: 'First one',
        postCount: 2,
        createdAt: a.createdAt,
      });
      expect(answer.lists[0]).toMatchObject({ title: 'Newer', note: null, postCount: 1 });
      expect(res.text).not.toContain('Sourdough');
      await client.close();
    });

    it('get_list returns the posts in list order with author, handle, full text, url and dates', async () => {
      const list = db.createAssistantList({ title: 'Mine', note: 'Why', bookmarkIds: ids('4', '1', '3') });
      const long = 'x'.repeat(LIST_TEXT_CHARS * 3);
      const client = await connect();
      const answer = (await call(client, 'get_list', { listId: list.id })).json();
      expect(answer.list).toEqual({ id: list.id, title: 'Mine', note: 'Why', postCount: 3, createdAt: list.createdAt });
      // Neither newest-first nor by id: exactly the order the list was made in.
      expect(answer.posts.map((p: { postId: string }) => p.postId)).toEqual(['4', '1', '3']);
      expect(answer.posts[1]).toMatchObject({
        postId: '1',
        url: 'https://x.com/user1/status/1',
        author: 'User 1',
        handle: '@user1',
        text: 'Great read on harness design https://t.co/link1',
        postedAt: '2024-01-01T00:00:00.000Z',
        savedAt: WHEN,
      });
      // Whole text, never the clipped list-entry form.
      db.createAssistantList({ title: 'Long', note: null, bookmarkIds: ids('2') });
      db.storeCategorizedBatch([bm('5', long, { postCreatedAt: '2024-05-01T00:00:00.000Z' })], () => [], WHEN);
      const longList = db.createAssistantList({ title: 'Long text', note: null, bookmarkIds: ids('5') });
      const full = (await call(client, 'get_list', { listId: longList.id })).json();
      expect(full.posts[0].text).toBe(long);
      expect(full.posts[0].textTruncated).toBeUndefined();
      await client.close();
    });

    it('get_list answers an empty list, and a list whose posts were deleted, with no posts', async () => {
      const empty = db.createAssistantList({ title: 'Empty', note: null, bookmarkIds: [] });
      const gone = db.createAssistantList({ title: 'Gone', note: null, bookmarkIds: ids('2') });
      db.deleteBookmark(ids('2')[0]!);
      const client = await connect();
      for (const list of [empty, gone]) {
        const answer = (await call(client, 'get_list', { listId: list.id })).json();
        expect(answer.list.postCount).toBe(0);
        expect(answer.posts).toEqual([]);
      }
      await client.close();
    });

    it('get_list answers an unknown id as a tool error that points at list_lists', async () => {
      const client = await connect();
      const res = await call(client, 'get_list', { listId: 9999 });
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(/No list has id 9999.*list_lists/);
      // A malformed id is refused by the schema, not guessed at.
      await expect(client.callTool({ name: 'get_list', arguments: { listId: 'abc' } })).resolves.toMatchObject({ isError: true });
      await client.close();
    });

    it('writes nothing, and sits behind the same token as every other tool', async () => {
      const list = db.createAssistantList({ title: 'Mine', note: null, bookmarkIds: ids('1') });
      const before = dumpEverything();
      const client = await connect();
      await call(client, 'list_lists');
      await call(client, 'get_list', { listId: list.id });
      await client.close();
      expect(dumpEverything()).toBe(before);

      const raw = (name: string, headers: Record<string, string>) =>
        fetch(`${base}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { listId: list.id } } }),
        });
      for (const name of ['list_lists', 'get_list']) {
        expect((await raw(name, {})).status).toBe(401);
        expect((await raw(name, { authorization: `Bearer ${token}x` })).status).toBe(401);
        expect((await raw(name, { authorization: `Bearer ${token}` })).status).toBe(200);
      }
      setMcpEnabled(db, false);
      expect((await raw('get_list', { authorization: `Bearer ${token}` })).status).toBe(404);
    });
  });

  describe('show_in_app', () => {
    const dumpLibrary = () =>
      JSON.stringify([
        db.getAllBookmarks(),
        db.getAllCategories(),
        [...db.getCategoryIdsForBookmarks(db.getAllBookmarks().map((b) => b.id))],
      ]);

    it('creates a named list, and touches nothing else', async () => {
      const before = dumpLibrary();
      const client = await connect();
      const res = await call(client, 'show_in_app', {
        postIds: ['3', 'https://x.com/user1/status/1', '1', 'x.com/user4/status/4?s=20'],
        title: '  Eval \n harnesses ',
        note: 'Posts about how to\r\nevaluate agents.',
      });
      await client.close();
      expect(res.isError).toBe(false);
      const answer = res.json();
      expect(answer).toMatchObject({ title: 'Eval harnesses', shown: 3 });
      expect(answer.notFound).toBeUndefined();
      expect(answer.message).toMatch(/3 posts/);
      const list = db.getAssistantList(answer.listId)!;
      expect(list).toMatchObject({ title: 'Eval harnesses', note: 'Posts about how to\nevaluate agents.', count: 3 });
      // Duplicates collapse to the first mention; URLs resolve like get_bookmark's.
      expect(db.getAssistantListBookmarks(list.id).map((b) => b.postId)).toEqual(['4', '3', '1']);
      expect(dumpLibrary()).toBe(before);
    });

    it('reports posts that are not in the library and leaves them out', async () => {
      const client = await connect();
      const answer = (await call(client, 'show_in_app', { postIds: ['2', '404', 'not-a-post'], title: 'Mixed' })).json();
      expect(answer).toMatchObject({ shown: 1, notFound: ['404', 'not-a-post'] });
      expect(answer.message).toMatch(/Left out 2 not in the library: 404, not-a-post/);
      await client.close();
    });

    it('creates nothing when none of the posts is in the library', async () => {
      const client = await connect();
      const res = await call(client, 'show_in_app', { postIds: ['404', '405'], title: 'Nothing' });
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(/no list was created/);
      expect(db.getAssistantLists()).toEqual([]);
      await client.close();
    });

    it('enforces its caps: post count, title and note length, empty title', async () => {
      const client = await connect();
      const tooMany = await call(client, 'show_in_app', {
        postIds: Array.from({ length: SHOW_MAX_POSTS + 1 }, () => '1'),
        title: 'Too many',
      });
      expect(tooMany.isError).toBe(true);
      const exactly = await call(client, 'show_in_app', {
        postIds: Array.from({ length: SHOW_MAX_POSTS }, () => '1'),
        title: 'At the cap',
      });
      expect(exactly.json()).toMatchObject({ shown: 1 });
      expect((await call(client, 'show_in_app', { postIds: ['1'], title: 'x'.repeat(SHOW_TITLE_MAX_CHARS + 1) })).isError).toBe(true);
      expect((await call(client, 'show_in_app', { postIds: ['1'], title: '   ' })).isError).toBe(true);
      expect(
        (await call(client, 'show_in_app', { postIds: ['1'], title: 'Long note', note: 'n'.repeat(SHOW_NOTE_MAX_CHARS + 1) }))
          .isError,
      ).toBe(true);
      expect((await call(client, 'show_in_app', { postIds: [], title: 'Empty' })).isError).toBe(true);
      expect(db.getAssistantLists().map((l) => l.title)).toEqual(['At the cap']);
      await client.close();
    });

    it('refuses a new list once the app holds the maximum, and says how to make room', async () => {
      const id = db.getBookmarkByPostId('1')!.id;
      for (let i = 0; i < MAX_ASSISTANT_LISTS; i += 1) db.createAssistantList({ title: `L${i}`, note: null, bookmarkIds: [id] });
      const client = await connect();
      const res = await call(client, 'show_in_app', { postIds: ['1'], title: 'One more' });
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(/delete some/);
      expect(db.countAssistantLists()).toBe(MAX_ASSISTANT_LISTS);
      await client.close();
    });

    it('is guarded by the token: a call without it or with a wrong one writes nothing', async () => {
      const showCall = (headers: Record<string, string>) =>
        fetch(`${base}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'show_in_app', arguments: { postIds: ['1'], title: 'Sneaky' } },
          }),
        });
      expect((await showCall({})).status).toBe(401);
      expect((await showCall({ authorization: `Bearer ${token}x` })).status).toBe(401);
      setMcpEnabled(db, false);
      expect((await showCall({ authorization: `Bearer ${token}` })).status).toBe(404);
      expect(db.getAssistantLists()).toEqual([]);
      // The same raw call with the live token does write - so the refusals above are the guard, not a broken request.
      setMcpEnabled(db, true);
      const ok = await showCall({ authorization: `Bearer ${token}` });
      expect(ok.status).toBe(200);
      expect(db.getAssistantLists().map((l) => l.title)).toEqual(['Sneaky']);
    });
  });

  describe('update_list', () => {
    const dumpLibrary = () =>
      JSON.stringify([
        db.getAllBookmarks(),
        db.getAllCategories(),
        [...db.getCategoryIdsForBookmarks(db.getAllBookmarks().map((b) => b.id))],
      ]);
    const ids = (...postIds: string[]) => postIds.map((p) => db.getBookmarkByPostId(p)!.id);
    const postsOf = (listId: number) => db.getAssistantListBookmarks(listId, { sort: 'list' }).map((b) => b.postId);

    it('renames, re-notes, adds and removes in one call, and touches nothing but the list', async () => {
      const list = db.createAssistantList({ title: 'Agents', note: 'First pass', bookmarkIds: ids('1', '2') });
      const before = dumpLibrary();
      const client = await connect();
      const res = await call(client, 'update_list', {
        listId: list.id,
        title: '  Agent \n harnesses ',
        note: 'Second\r\npass',
        addPostIds: ['https://x.com/user4/status/4', '3', '4'],
        removePostIds: ['2'],
      });
      await client.close();
      expect(res.isError).toBe(false);
      const answer = res.json();
      expect(answer).toMatchObject({ listId: list.id, title: 'Agent harnesses', changed: true, postCount: 3, added: 2, removed: 1 });
      expect(answer.message).toMatch(/renamed it "Agent harnesses", set its note, added 2 posts, removed 1 post/);
      const after = db.getAssistantList(list.id)!;
      expect(after).toMatchObject({ title: 'Agent harnesses', note: 'Second\npass', count: 3 });
      // Adds go to the END in the order given, deduped; created time, place and viewed state are kept.
      expect(postsOf(list.id)).toEqual(['1', '4', '3']);
      expect(after.createdAt).toBe(list.createdAt);
      expect(after.position).toBe(list.position);
      expect(after.viewed).toBe(list.viewed);
      expect(dumpLibrary()).toBe(before);
    });

    it('changes each thing on its own: title, note set and cleared, adds, removes', async () => {
      const list = db.createAssistantList({ title: 'One', note: 'Keep', bookmarkIds: ids('1') });
      const client = await connect();
      expect((await call(client, 'update_list', { listId: list.id, title: 'Two' })).json()).toMatchObject({ changed: true, title: 'Two' });
      expect(db.getAssistantList(list.id)).toMatchObject({ title: 'Two', note: 'Keep', count: 1 });
      await call(client, 'update_list', { listId: list.id, note: 'New note' });
      expect(db.getAssistantList(list.id)!.note).toBe('New note');
      const cleared = (await call(client, 'update_list', { listId: list.id, note: null })).json();
      expect(cleared.message).toMatch(/cleared its note/);
      expect(db.getAssistantList(list.id)!.note).toBeNull();
      await call(client, 'update_list', { listId: list.id, note: 'Again' });
      await call(client, 'update_list', { listId: list.id, note: '  ' });
      expect(db.getAssistantList(list.id)!.note).toBeNull();
      await call(client, 'update_list', { listId: list.id, addPostIds: ['2'] });
      expect(postsOf(list.id)).toEqual(['1', '2']);
      await call(client, 'update_list', { listId: list.id, removePostIds: ['x.com/user1/status/1'] });
      expect(postsOf(list.id)).toEqual(['2']);
      // An add after a removal still lands at the end.
      await call(client, 'update_list', { listId: list.id, addPostIds: ['1'] });
      expect(postsOf(list.id)).toEqual(['2', '1']);
      await client.close();
    });

    it('skips posts already in the list or not in it, and reports posts not in the library', async () => {
      const list = db.createAssistantList({ title: 'Mixed', note: null, bookmarkIds: ids('1', '2') });
      const client = await connect();
      const answer = (
        await call(client, 'update_list', {
          listId: list.id,
          addPostIds: ['1', '3', '404'],
          removePostIds: ['4', 'not-a-post'],
        })
      ).json();
      expect(answer).toMatchObject({ changed: true, added: 1, removed: 0, alreadyInList: 1, notInList: 1, notFound: ['404', 'not-a-post'] });
      expect(answer.message).toMatch(/Skipped 1 post already in it; 1 post to remove that was not in it; 2 not in the library: 404, not-a-post/);
      expect(postsOf(list.id)).toEqual(['1', '2', '3']);

      // A call that changes nothing says so, and is not an error.
      const noop = (await call(client, 'update_list', { listId: list.id, title: 'Mixed', addPostIds: ['1'] })).json();
      expect(noop).toMatchObject({ changed: false, postCount: 3 });
      expect(noop.message).toMatch(/Nothing changed/);
      await client.close();
    });

    it('changes nothing when none of the posts is in the library', async () => {
      const list = db.createAssistantList({ title: 'Kept', note: null, bookmarkIds: ids('1') });
      const client = await connect();
      const res = await call(client, 'update_list', { listId: list.id, addPostIds: ['404'], removePostIds: ['405'] });
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(/nothing changed: 404, 405/);
      expect(postsOf(list.id)).toEqual(['1']);
      await client.close();
    });

    it('refuses an unknown list, an empty change, a post both added and removed, and bad titles or notes', async () => {
      const list = db.createAssistantList({ title: 'Kept', note: 'Note', bookmarkIds: ids('1', '2') });
      const client = await connect();
      const unknown = await call(client, 'update_list', { listId: 9999, title: 'X' });
      expect(unknown.isError).toBe(true);
      expect(unknown.text).toMatch(/No list has id 9999.*list_lists/);
      const empty = await call(client, 'update_list', { listId: list.id });
      expect(empty.isError).toBe(true);
      expect(empty.text).toMatch(/Nothing to change/);
      expect((await call(client, 'update_list', { listId: list.id, addPostIds: [], removePostIds: [] })).isError).toBe(true);
      const both = await call(client, 'update_list', { listId: list.id, addPostIds: ['3'], removePostIds: ['3'] });
      expect(both.isError).toBe(true);
      expect(both.text).toMatch(/both added and removed/);
      expect((await call(client, 'update_list', { listId: list.id, title: '   ' })).isError).toBe(true);
      expect((await call(client, 'update_list', { listId: list.id, title: 'x'.repeat(SHOW_TITLE_MAX_CHARS + 1) })).isError).toBe(true);
      expect((await call(client, 'update_list', { listId: list.id, note: 'n'.repeat(SHOW_NOTE_MAX_CHARS + 1) })).isError).toBe(true);
      await expect(client.callTool({ name: 'update_list', arguments: { listId: 'abc', title: 'X' } })).resolves.toMatchObject({
        isError: true,
      });
      expect(db.getAssistantList(list.id)).toMatchObject({ title: 'Kept', note: 'Note', count: 2 });
      await client.close();
    });

    it('refuses to empty a list, but renames one whose posts were all deleted', async () => {
      const list = db.createAssistantList({ title: 'Two', note: null, bookmarkIds: ids('1', '2') });
      const client = await connect();
      const res = await call(client, 'update_list', { listId: list.id, removePostIds: ['1', '2'] });
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(/no posts.*delete_list/);
      expect(postsOf(list.id)).toEqual(['1', '2']);
      // Swapping every post out in one call is fine: the list is never empty.
      expect((await call(client, 'update_list', { listId: list.id, removePostIds: ['1', '2'], addPostIds: ['3'] })).json()).toMatchObject({
        postCount: 1,
      });

      const gone = db.createAssistantList({ title: 'Gone', note: null, bookmarkIds: ids('4') });
      db.deleteBookmark(ids('4')[0]!);
      expect((await call(client, 'update_list', { listId: gone.id, title: 'Renamed' })).json()).toMatchObject({
        changed: true,
        postCount: 0,
      });
      await client.close();
    });

    it(`caps the resulting list at ${SHOW_MAX_POSTS} posts, and says how many more fit`, async () => {
      const extra = Array.from({ length: SHOW_MAX_POSTS }, (_, i) => bm(String(100 + i), `filler ${i}`));
      db.storeCategorizedBatch(extra, () => [], WHEN);
      const list = db.createAssistantList({
        title: 'Nearly full',
        note: null,
        bookmarkIds: extra.slice(0, SHOW_MAX_POSTS - 1).map((b) => db.getBookmarkByPostId(b.postId)!.id),
      });
      const client = await connect();
      const over = await call(client, 'update_list', { listId: list.id, addPostIds: ['1', '2'] });
      expect(over.isError).toBe(true);
      expect(over.text).toMatch(new RegExp(`at most ${SHOW_MAX_POSTS} posts.*at most 1 more`));
      expect(db.getAssistantList(list.id)!.count).toBe(SHOW_MAX_POSTS - 1);
      // Making room in the same call counts.
      const swap = await call(client, 'update_list', { listId: list.id, addPostIds: ['1', '2'], removePostIds: [extra[0]!.postId] });
      expect(swap.json()).toMatchObject({ postCount: SHOW_MAX_POSTS });
      // Too many refs at once is refused by the schema.
      const tooMany = await call(client, 'update_list', {
        listId: list.id,
        addPostIds: Array.from({ length: SHOW_MAX_POSTS + 1 }, () => '1'),
      });
      expect(tooMany.isError).toBe(true);
      await client.close();
    });
  });

  describe('delete_list', () => {
    const ids = (...postIds: string[]) => postIds.map((p) => db.getBookmarkByPostId(p)!.id);

    it('deletes the list alone, answers its title and post count, and leaves every post where it was', async () => {
      const list = db.createAssistantList({ title: 'Old picks', note: 'n', bookmarkIds: ids('1', '3') });
      const other = db.createAssistantList({ title: 'Keep me', note: null, bookmarkIds: ids('1') });
      const library = () =>
        JSON.stringify([db.getAllBookmarks(), db.getAllCategories(), [...db.getCategoryIdsForBookmarks(ids('1', '2', '3', '4'))]]);
      const before = library();
      const client = await connect();
      const res = await call(client, 'delete_list', { listId: list.id });
      expect(res.isError).toBe(false);
      expect(res.json()).toMatchObject({ deleted: true, listId: list.id, title: 'Old picks', postCount: 2 });
      expect(res.json().message).toMatch(/still in the library/);
      expect(db.getAssistantList(list.id)).toBeUndefined();
      expect(db.getAssistantLists().map((l) => l.id)).toEqual([other.id]);
      expect(library()).toBe(before);

      // A second delete of the same id is a clear input error, not a crash.
      const again = await call(client, 'delete_list', { listId: list.id });
      expect(again.isError).toBe(true);
      expect(again.text).toMatch(new RegExp(`No list has id ${list.id}.*list_lists`));
      await client.close();
    });

    it('is guarded by the token like every other write', async () => {
      const list = db.createAssistantList({ title: 'Guarded', note: null, bookmarkIds: ids('1') });
      const raw = (name: string, args: object, headers: Record<string, string>) =>
        fetch(`${base}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        });
      for (const [name, args] of [
        ['update_list', { listId: list.id, title: 'Sneaky' }],
        ['delete_list', { listId: list.id }],
      ] as const) {
        expect((await raw(name, args, {})).status).toBe(401);
        expect((await raw(name, args, { authorization: `Bearer ${token}x` })).status).toBe(401);
      }
      setMcpEnabled(db, false);
      expect((await raw('delete_list', { listId: list.id }, { authorization: `Bearer ${token}` })).status).toBe(404);
      expect(db.getAssistantList(list.id)).toMatchObject({ title: 'Guarded' });
    });
  });

  describe('authentication', () => {
    const initialize = (headers: Record<string, string>) =>
      fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } },
        }),
      });

    it('accepts the live token', async () => {
      const res = await initialize({ authorization: `Bearer ${token}` });
      expect(res.status).toBe(200);
    });

    it('refuses a request with no token or a wrong one', async () => {
      const none = await initialize({});
      expect(none.status).toBe(401);
      expect(none.headers.get('www-authenticate')).toMatch(/^Bearer/);
      expect((await initialize({ authorization: `Bearer ${token}x` })).status).toBe(401);
      expect((await initialize({ authorization: token })).status).toBe(401);
      await expect(connect('nope')).rejects.toThrow();
    });

    it('stops accepting the old token once it is regenerated', async () => {
      const fresh = regenerateMcpToken(db).token;
      expect((await initialize({ authorization: `Bearer ${token}` })).status).toBe(401);
      expect((await initialize({ authorization: `Bearer ${fresh}` })).status).toBe(200);
    });

    it('is not there at all while turned off, even with the right token', async () => {
      setMcpEnabled(db, false);
      const res = await initialize({ authorization: `Bearer ${token}` });
      expect(res.status).toBe(404);
      expect(((await res.json()) as { error: { message: string } }).error.message).toBe(MCP_DISABLED_MESSAGE);
      // Turning it back on keeps the token an assistant was configured with.
      setMcpEnabled(db, true);
      expect((await initialize({ authorization: `Bearer ${token}` })).status).toBe(200);
    });

    it('answers GET and DELETE with 405 (stateless, no stream to open)', async () => {
      const res = await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${token}` } });
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('POST');
    });
  });

  describe('browser protections', () => {
    const port = () => (app.server.address() as AddressInfo).port;

    it('refuses a cross-site or same-site browser request, even with the token', async () => {
      for (const site of ['cross-site', 'same-site']) {
        const res = await app.inject({
          method: 'POST',
          url: '/mcp',
          headers: { host: `127.0.0.1:${port()}`, authorization: `Bearer ${token}`, 'sec-fetch-site': site },
          payload: {},
        });
        expect(res.statusCode).toBe(403);
        expect(res.json()).toEqual({ error: CROSS_ORIGIN_MESSAGE });
      }
    });

    it('refuses a foreign Host (DNS rebinding) and a foreign Origin', async () => {
      const rebound = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: { host: `evil.example:${port()}`, authorization: `Bearer ${token}` },
        payload: {},
      });
      expect(rebound.statusCode).toBe(403);
      expect(rebound.json()).toEqual({ error: UNEXPECTED_HOST_MESSAGE });
      const foreign = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: { host: `127.0.0.1:${port()}`, origin: 'https://evil.example', authorization: `Bearer ${token}` },
        payload: {},
      });
      expect(foreign.statusCode).toBe(403);
    });
  });
});

describe('the list-writing handlers, without a transport', () => {
  let db: Database;
  beforeEach(() => {
    db = new Database(':memory:');
    seed(db);
  });
  afterEach(() => db.close());
  const ids = (...postIds: string[]) => postIds.map((p) => db.getBookmarkByPostId(p)!.id);

  it('updateList hands back the changed list to announce, and nothing for a no-op', () => {
    const list = db.createAssistantList({ title: 'A', note: null, bookmarkIds: ids('1') });
    const changed = updateList(db, { listId: list.id, addPostIds: ['2'] });
    expect(changed.list).toMatchObject({ id: list.id, count: 2 });
    const noop = updateList(db, { listId: list.id, title: 'A', note: '', addPostIds: ['2'] });
    expect(noop.list).toBeUndefined();
    expect(noop.answer).toMatchObject({ changed: false });
    expect(() => updateList(db, { listId: 999, title: 'B' })).toThrow(ToolInputError);
  });

  it('deleteList answers the list it deleted and throws an input error for an unknown id', () => {
    const list = db.createAssistantList({ title: 'Gone soon', note: null, bookmarkIds: ids('1', '2') });
    expect(deleteList(db, { listId: list.id }).answer).toMatchObject({ title: 'Gone soon', postCount: 2 });
    expect(() => deleteList(db, { listId: list.id })).toThrow(/No list has id/);
  });

  it('Database.updateAssistantList appends after the last post, skips members, and answers undefined for an unknown id', () => {
    const list = db.createAssistantList({ title: 'A', note: 'n', bookmarkIds: ids('3', '1') });
    const after = db.updateAssistantList(list.id, { addBookmarkIds: ids('1', '4', '2'), removeBookmarkIds: ids('3') })!;
    expect(after).toMatchObject({ title: 'A', note: 'n', count: 3 });
    expect(db.getAssistantListBookmarkIds(list.id)).toEqual(ids('1', '4', '2'));
    expect(db.updateAssistantList(list.id, { note: null })!.note).toBeNull();
    expect(db.updateAssistantList(9999, { title: 'x' })).toBeUndefined();
  });
});

describe('the Settings routes for the MCP endpoint', () => {
  let db: Database;
  let app: FastifyInstance;

  beforeEach(() => {
    db = new Database(':memory:');
    app = buildServer(db);
  });
  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('is off by default, with no token', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/mcp', headers: { host: '127.0.0.1:5173' } });
    expect(res.json()).toEqual({
      enabled: false,
      hasToken: false,
      tokenHint: null,
      tokenCreatedAt: null,
      url: 'http://127.0.0.1:5173/mcp',
    });
    const post = await app.inject({ method: 'POST', url: '/mcp', payload: {} });
    expect(post.statusCode).toBe(404);
  });

  it('shows the token once when turning on, and never again', async () => {
    const on = (await app.inject({ method: 'PUT', url: '/api/mcp', payload: { enabled: true } })).json();
    expect(on.enabled).toBe(true);
    expect(on.token).toMatch(/^xbo_mcp_/);
    expect(verifyMcpToken(db, on.token)).toBe(true);
    expect(on.tokenHint).toBe(maskMcpToken(on.token));
    expect(on.tokenCreatedAt).toEqual(expect.any(String));

    const read = (await app.inject({ method: 'GET', url: '/api/mcp' })).json();
    expect(read.token).toBeUndefined();
    expect(JSON.stringify(read)).not.toContain(on.token);
    const setup = await app.inject({ method: 'GET', url: '/api/setup' });
    expect(setup.body).not.toContain(on.token);
    // Only a hash is stored.
    expect(db.getState(MCP_ACCESS_KEY)).not.toContain(on.token);

    const off = (await app.inject({ method: 'PUT', url: '/api/mcp', payload: { enabled: false } })).json();
    expect(off).toMatchObject({ enabled: false, hasToken: true });
    expect(off.token).toBeUndefined();
    const again = (await app.inject({ method: 'PUT', url: '/api/mcp', payload: { enabled: true } })).json();
    expect(again.token).toBeUndefined();
    expect(verifyMcpToken(db, on.token)).toBe(true);
  });

  it('regenerates the token, invalidating the old one', async () => {
    const first = (await app.inject({ method: 'PUT', url: '/api/mcp', payload: { enabled: true } })).json().token;
    const second = (await app.inject({ method: 'POST', url: '/api/mcp/token' })).json().token;
    expect(second).not.toBe(first);
    expect(verifyMcpToken(db, first)).toBe(false);
    expect(verifyMcpToken(db, second)).toBe(true);
  });

  it('never returns the token from any /api GET after the response that generated it (issue #141)', async () => {
    const on = (await app.inject({ method: 'PUT', url: '/api/mcp', payload: { enabled: true } })).json();
    const regenerated = (await app.inject({ method: 'POST', url: '/api/mcp/token' })).json();
    const toggled = (await app.inject({ method: 'PUT', url: '/api/mcp', payload: { enabled: true } })).json();
    expect(toggled.token).toBeUndefined();
    // Every parameter-less GET the viewer serves (the SSE stream aside): each
    // answers something, and none of it is either token, whole or as its random part.
    const routes = [
      '/api/mcp',
      '/api/setup',
      '/api/tree',
      '/api/content',
      '/api/rubric',
      '/api/sync',
      '/api/sync-status',
      '/api/rank',
      '/api/summary-status',
      '/api/find-bookmarks',
      '/api/models',
      '/api/assistant-lists',
    ];
    for (const url of routes) {
      const res = await app.inject({ method: 'GET', url });
      for (const token of [on.token as string, regenerated.token as string]) {
        expect(res.body, url).not.toContain(token);
        expect(res.body, url).not.toContain(token.slice('xbo_mcp_'.length));
      }
    }
    // What IS there identifies the live token without revealing it.
    const read = (await app.inject({ method: 'GET', url: '/api/mcp' })).json();
    expect(read).toMatchObject({ hasToken: true, tokenHint: maskMcpToken(regenerated.token) });
    // The stored row holds only the hash and the hint.
    const stored = db.getState(MCP_ACCESS_KEY)!;
    for (const token of [on.token as string, regenerated.token as string]) expect(stored).not.toContain(token.slice(8));
  });

  it('masks a token as its prefix, the first and last four of its random part, and an ellipsis', () => {
    expect(maskMcpToken('xbo_mcp_ab12cdefghijklmnop9f3c')).toBe('xbo_mcp_ab12\u20269f3c');
    const { token, access } = regenerateMcpToken(db);
    expect(access.tokenHint).toMatch(/^xbo_mcp_[A-Za-z0-9_-]{4}\u2026[A-Za-z0-9_-]{4}$/);
    expect(access.tokenHint).toBe(`${token.slice(0, 12)}\u2026${token.slice(-4)}`);
    // 8 of the 43 random characters: far from enough to rebuild it.
    expect(token.length - 'xbo_mcp_'.length).toBe(43);
  });

  it('keeps a token stored before hints were masked working, shown in the mask shape or by date alone', () => {
    const { token } = regenerateMcpToken(db, WHEN);
    const stored = JSON.parse(db.getState(MCP_ACCESS_KEY)!);
    db.setState(MCP_ACCESS_KEY, JSON.stringify({ ...stored, tokenHint: token.slice(-4) }));
    expect(readMcpAccess(db)).toMatchObject({ hasToken: true, tokenHint: `xbo_mcp_\u2026${token.slice(-4)}` });
    db.setState(MCP_ACCESS_KEY, JSON.stringify({ ...stored, tokenHint: null }));
    expect(readMcpAccess(db)).toMatchObject({ hasToken: true, tokenHint: null, tokenCreatedAt: WHEN });
    expect(verifyMcpToken(db, token)).toBe(true);
  });

  it('refuses a malformed toggle', async () => {
    const res = await app.inject({ method: 'PUT', url: '/api/mcp', payload: { enabled: 'yes' } });
    expect(res.statusCode).toBe(400);
  });

  it('fails closed on an unreadable access row', () => {
    db.setState(MCP_ACCESS_KEY, '{not json');
    expect(readMcpAccess(db)).toMatchObject({ enabled: false, hasToken: false });
    expect(verifyMcpToken(db, '')).toBe(false);
  });
});
