import { TtlCache } from './cache.js';
import type { MoodleClient } from './client.js';
import type { CourseSummary } from './courses.js';
import {
  DiscussionPostsResponse,
  type Forum,
  type ForumDiscussion,
  ForumDiscussionsResponse,
  type ForumPost,
  ForumsResponse,
} from './schemas.js';

/** Moodle's sort constant: most recent post first. Pinned discussions still come first. */
const SORT_LAST_POST_DESC = 1;
const PAGE_SIZE = 20;
const MAX_PAGES = 5;

export const FORUM_TYPES: Record<string, string> = {
  news: 'avisos',
  general: 'geral',
  qanda: 'perguntas e respostas',
  single: 'discussão única',
  eachuser: 'cada pessoa abre uma discussão',
  blog: 'blog',
};

export const forumType = (type: string): string => FORUM_TYPES[type] ?? type;

/**
 * Discussions with activity at or after `since`, following pagination.
 * The list is sorted by last post, except pinned discussions which Moodle
 * always returns first; we stop at the first old non-pinned discussion.
 */
export async function fetchRecentDiscussions(client: MoodleClient, forumId: number, since: number) {
  return (await discussionPage(client, forumId, since)).items;
}
export async function discussionPage(
  client: MoodleClient,
  forumId: number,
  since: number,
  start = 0,
) {
  const seen = new Set<number>();
  const out: ForumDiscussion[] = [];
  for (let page = start; page < start + MAX_PAGES; page++) {
    const { discussions, warnings } = await client.call(
      'mod_forum_get_forum_discussions',
      { forumid: forumId, sortorder: SORT_LAST_POST_DESC, page, perpage: PAGE_SIZE },
      ForumDiscussionsResponse,
    );
    if (warnings?.length) throw new Error('Consulta incompleta do fórum');
    if (discussions.length && discussions.every((d) => seen.has(d.discussion)))
      return { items: out, repeated: true, next: undefined };
    let reachedOld = false;
    for (const d of discussions) {
      if (seen.has(d.discussion)) continue;
      seen.add(d.discussion);
      if (d.timemodified >= since) out.push(d);
      else if (!d.pinned) reachedOld = true;
    }
    if (reachedOld || discussions.length < PAGE_SIZE)
      return { items: out, repeated: false, next: undefined };
  }
  return { items: out, repeated: false, next: start + MAX_PAGES };
}

/** Cached, read-only access to forums. Never calls mod_forum_view_* (which log views). */
export class ForumService {
  private readonly forumsCache: TtlCache<Forum[]>;
  private readonly discussionsCache: TtlCache<Awaited<ReturnType<typeof discussionPage>>>;

  constructor(
    private readonly client: MoodleClient,
    cacheTtlMs: number,
  ) {
    this.forumsCache = new TtlCache(cacheTtlMs);
    this.discussionsCache = new TtlCache(cacheTtlMs);
  }

  /** Forums of the given courses, in course order then by name. */
  async forums(courses: CourseSummary[]): Promise<Forum[]> {
    if (courses.length === 0) return [];
    const ids = courses.map((c) => c.id).sort((a, b) => a - b);
    const forums = await this.forumsCache.getOrLoad(ids.join(','), () =>
      this.client.call('mod_forum_get_forums_by_courses', { courseids: ids }, ForumsResponse),
    );
    const order = new Map(courses.map((c, i) => [c.id, i]));
    return forums
      .filter((f) => order.has(f.course))
      .sort(
        (a, b) =>
          (order.get(a.course) ?? 0) - (order.get(b.course) ?? 0) ||
          a.name.localeCompare(b.name, 'pt'),
      );
  }

  recentDiscussions(forumId: number, since: number, days: number, start = 0) {
    // Keyed by window size so different "dias" do not share a truncated list.
    return this.discussionsCache.getOrLoad(`${forumId}:${days}:${start}`, () =>
      discussionPage(this.client, forumId, since, start),
    );
  }

  /** Posts of a discussion, oldest first. Not cached: reading a thread should be fresh. */
  async posts(
    discussionId: number,
  ): Promise<{ courseid: number | null; forumid: number | null; posts: ForumPost[] }> {
    const res = await this.client.call(
      'mod_forum_get_discussion_posts',
      { discussionid: discussionId, sortby: 'created', sortdirection: 'ASC' },
      DiscussionPostsResponse,
    );
    return { courseid: res.courseid ?? null, forumid: res.forumid ?? null, posts: res.posts };
  }
}
