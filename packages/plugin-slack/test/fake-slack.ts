import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

export interface FakeMessage {
  ts: string;
  user?: string;
  bot_id?: string;
  username?: string;
  bot_profile?: { name?: string | null; icons?: { image_72?: string | null; image_48?: string | null; image_36?: string | null } };
  text: string;
  thread_ts?: string;
  subtype?: string;
  reply_count?: number;
  reactions?: { name: string; users: string[]; count: number }[];
  edited?: { ts: string };
  permalink?: string | null;
  blocks?: unknown[];
  attachments?: {
    color?: string | null;
    fallback?: string | null;
    pretext?: string | null;
    author_name?: string | null;
    author_link?: string | null;
    author_icon?: string | null;
    title?: string | null;
    title_link?: string | null;
    text?: string | null;
    service_name?: string | null;
    service_icon?: string | null;
    from_url?: string | null;
    image_url?: string | null;
    thumb_url?: string | null;
    footer?: string | null;
    fields?: { title?: string | null; value?: string | null; short?: boolean | null }[];
  }[];
  files?: {
    id?: string | null;
    name?: string | null;
    title?: string | null;
    mimetype?: string | null;
    filetype?: string | null;
    size?: number | null;
    permalink?: string | null;
    thumb_480?: string | null;
    thumb_360?: string | null;
    thumb_160?: string | null;
    original_w?: number | null;
    original_h?: number | null;
  }[];
}

export interface FakeUser {
  id: string;
  name: string;
  real_name?: string | null;
  deleted?: boolean;
  is_bot?: boolean;
  profile?: {
    real_name?: string | null;
    display_name?: string | null;
    image_72?: string | null;
    title?: string | null;
    status_text?: string | null;
    status_emoji?: string | null;
  };
}

export interface FakeChannelInput {
  id: string;
  name: string;
  kind: "channel" | "private" | "im" | "mpim";
  members: string[];
  peer?: string;
  topic?: string;
  purpose?: string;
  numMembers?: number;
  lastRead?: Record<string, string>;
  messages?: FakeMessage[];
}

interface FakeChannel {
  id: string;
  name: string;
  kind: "channel" | "private" | "im" | "mpim";
  members: string[];
  peer?: string;
  topic?: string;
  purpose?: string;
  numMembers?: number;
  lastRead: Record<string, string>;
  messages: FakeMessage[];
}

interface FakeWorkspace {
  readonly id: string;
  readonly name: string;
  readonly user: string;
}

interface Grant {
  workspace: FakeWorkspace;
  access: string;
  refresh: string;
}

export interface FakeUploadedFile {
  readonly fileId: string;
  readonly channelId: string;
  readonly fileName: string;
  readonly mimeType: string;
  readonly size: number;
  readonly bytes: Buffer;
  readonly comment?: string;
  readonly threadTs?: string;
  readonly hadAuthHeader: boolean;
  readonly ts: string;
}

export interface FakeSlack {
  readonly api: string;
  readonly authorize: string;
  readonly origin: string;
  readonly owner: string;
  readonly calls: string[];
  readonly teamCalls: readonly { readonly method: string; readonly teamId?: string }[];
  readonly searchQueries: string[];
  readonly uploadedFiles: readonly FakeUploadedFile[];
  consent(challenge: string, redirectUri: string, workspace?: FakeWorkspace): string;
  addUser(user: FakeUser): void;
  addStranger(user: FakeUser): void;
  addChannel(channel: FakeChannelInput): void;
  post(user: string, channel: string, text: string, thread?: string): string;
  postRaw(channel: string, message: Omit<FakeMessage, "ts"> & { ts?: string }): string;
  messages(channel: string): readonly FakeMessage[];
  loseNextAnswerOf(method: string): void;
  limitNext(method: string, retryAfterSeconds?: number, count?: number, teamId?: string): void;
  failStatusNext(method: string, status: number, count?: number, teamId?: string): void;
  clearQueuedLimits(): void;
  failNext(method: string, errors: readonly string[]): void;
  overrideNextUploadUrl(url: string): void;
  returnEmptyNextCompleteUpload(): void;
  refuseIn(method: string, channel: string, error: string | undefined): void;
  expireGrantsIn(seconds: number | undefined): void;
  holdNextReplyOf(method: string, channel?: string): { readonly started: Promise<void>; finish(): void };
  revoked(token: string): boolean;
  expireAccess(): void;
  revokeAll(): void;
  refuseMailbox(refusing: boolean): void;
  readElsewhere(channel: string, ts: string): void;
  close(): void;
}

const owner = "UOWNER";
function initialUsers(): FakeUser[] {
  return [
    { id: owner, name: "ana", real_name: "Ana Owner" },
    { id: "UBOB", name: "bob", real_name: "Bob Stone", profile: { real_name: "Bob Stone", image_72: "https://avatars.slack-edge.com/bob_72.png" } },
    { id: "UCAT", name: "cat", real_name: "Cat Reyes", profile: { real_name: "Cat Reyes", image_72: "http://avatars.example/cat_72.png" } },
  ];
}

function channels(): FakeChannel[] {
  return [
    {
      id: "CGENERAL", name: "general", kind: "channel", members: [owner, "UBOB", "UCAT"], lastRead: { [owner]: "1700000100.000000" },
      messages: [
        { ts: "1700000050.000000", user: "UBOB", text: "old news" },
        { ts: "1700000150.000000", user: owner, text: "I wrote this" },
        { ts: "1700000200.000000", user: "UCAT", text: "launch thread", reply_count: 2 },
        { ts: "1700000210.000000", user: "UBOB", text: "ok", thread_ts: "1700000200.000000" },
        { ts: "1700000220.000000", user: owner, text: "count me in", thread_ts: "1700000200.000000" },
        { ts: "1700000300.000000", user: "UBOB", text: "<@UOWNER> can you look &amp; reply?" },
      ],
    },
    { id: "CDESIGN", name: "design", kind: "private", members: [owner, "UCAT"], lastRead: { [owner]: "1700000400.000000" }, messages: [{ ts: "1700000400.000000", user: "UCAT", text: "seen" }] },
    {
      id: "DBOB", name: "DBOB", kind: "im", members: [owner, "UBOB"], peer: "UBOB", lastRead: { [owner]: "0" },
      messages: [{ ts: "1700000500.000000", user: "UBOB", text: "hi" }, { ts: "1700000510.000000", user: "UBOB", text: "are you there?" }],
    },
    { id: "CRANDOM", name: "random", kind: "channel", members: ["UBOB"], lastRead: {}, messages: [{ ts: "1700000600.000000", user: "UBOB", text: "not a member" }] },
  ];
}

const compare = (a: string, b: string) => Number(a) - Number(b);

const neverRead = "0000000000.000000";

function view(channel: FakeChannel, user: string) {
  return {
    id: channel.id, name: channel.name, is_channel: channel.kind === "channel", is_group: channel.kind === "private", is_private: channel.kind === "private",
    is_im: channel.kind === "im", is_mpim: channel.kind === "mpim", ...(channel.peer === undefined ? {} : { user: channel.peer }),
    ...(channel.topic === undefined ? {} : { topic: { value: channel.topic } }),
    ...(channel.purpose === undefined ? {} : { purpose: { value: channel.purpose } }),
    ...(channel.numMembers === undefined ? {} : { num_members: channel.numMembers }),
    last_read: Number(channel.lastRead[user] ?? "0") > 0 ? channel.lastRead[user] : neverRead, updated: 1_699_000_000_000,
  };
}

async function fieldsOf(request: IncomingMessage): Promise<Record<string, string>> {
  let body = "";
  for await (const chunk of request) body += String(chunk);
  if ((request.headers["content-type"] ?? "").includes("json")) return body === "" ? {} : JSON.parse(body) as Record<string, string>;
  return Object.fromEntries(new URLSearchParams(body));
}

export async function startFakeSlack(searchPageLimit = 20): Promise<FakeSlack> {
  const state = channels();
  const slackUsers = initialUsers();
  const strangers: FakeUser[] = [];
  const grants = new Map<string, Grant>();
  const codes = new Map<string, { challenge: string; redirectUri: string; workspace: FakeWorkspace }>();
  const revoked = new Set<string>();
  const heldReplies = new Map<string, { readonly channel?: string; readonly started: () => void; readonly finished: Promise<void> }>();
  const expired = new Set<string>();
  const mailbox: (FakeMessage & { channel: string })[] = [];
  const lose = new Set<string>();
  const limits = new Map<string, { readonly retryAfter: number; readonly teamId?: string }[]>();
  const statusFailures = new Map<string, { readonly status: number; readonly teamId?: string }[]>();
  const failing = new Map<string, string[]>();
  const refusedIn = new Map<string, string>();
  let grantSeconds: number | undefined = 43200;
  const calls: string[] = [];
  const teamCalls: { readonly method: string; readonly teamId?: string }[] = [];
  const searchQueries: string[] = [];
  const uploadedFiles: FakeUploadedFile[] = [];
  const pendingUploads = new Map<string, { fileName: string; expectedLength: number; bytes?: Buffer; mimeType?: string; hadAuthHeader: boolean }>();
  let nextUploadUrlOverride: string | undefined;
  let emptyNextCompleteUpload = false;
  let mailboxRefusing = false;
  let minted = 0;
  let mintedUpload = 0;
  let clock = Math.floor(Date.now() / 1000) + 60;

  const nextTs = () => { clock += 1; return `${clock}.000000`; };
  const mint = (workspace: FakeWorkspace): Grant => {
    minted += 1;
    const grant = { workspace, access: `xoxe.xoxp-1-access${minted}`, refresh: `xoxe-1-refresh${minted}` };
    grants.set(grant.access, grant);
    grants.set(grant.refresh, grant);
    return grant;
  };
  const takeLimit = (method: string, teamId?: string): { readonly retryAfter: number; readonly teamId?: string } | undefined => {
    const queue = limits.get(method);
    if (queue === undefined || queue.length === 0) return undefined;
    const index = queue.findIndex((entry) => entry.teamId === undefined || entry.teamId === teamId);
    if (index < 0) return undefined;
    const [entry] = queue.splice(index, 1);
    return entry;
  };
  const takeStatusFailure = (method: string, teamId?: string): number | undefined => {
    const queue = statusFailures.get(method);
    if (queue === undefined || queue.length === 0) return undefined;
    const index = queue.findIndex((entry) => entry.teamId === undefined || entry.teamId === teamId);
    if (index < 0) return undefined;
    const [entry] = queue.splice(index, 1);
    return entry?.status;
  };
  const waitForReply = async (method: string, channel?: string) => {
    const held = heldReplies.get(method);
    if (held === undefined || (held.channel !== undefined && held.channel !== channel)) return;
    heldReplies.delete(method);
    held.started();
    await held.finished;
  };
  const lifetime = () => grantSeconds === undefined ? {} : { expires_in: grantSeconds };
  const find = (id: string) => state.find((channel) => channel.id === id);
  const reply = (response: ServerResponse, body: unknown, status = 200, headers: Record<string, string> = {}) => {
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(JSON.stringify(body));
  };
  const addMessage = (channel: FakeChannel, message: FakeMessage): FakeMessage => {
    channel.messages.push(message);
    if (message.thread_ts !== undefined && message.thread_ts !== message.ts) {
      const parent = channel.messages.find((candidate) => candidate.ts === message.thread_ts);
      if (parent !== undefined) parent.reply_count = (parent.reply_count ?? 0) + 1;
    }
    mailbox.push({ ...message, channel: channel.id });
    return message;
  };
  const add = (channel: FakeChannel, user: string, text: string, thread?: string): FakeMessage =>
    addMessage(channel, { ts: nextTs(), user, text, ...(thread === undefined ? {} : { thread_ts: thread }) });

  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://fake");
      if (url.pathname.startsWith("/external-upload/")) {
        const fileId = url.pathname.slice("/external-upload/".length);
        const chunks: Uint8Array[] = [];
        for await (const chunk of request as AsyncIterable<Uint8Array | string>) {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        }
        calls.push("external-upload");
        const limitedUpload = takeLimit("external-upload");
        if (limitedUpload !== undefined) return reply(response, { ok: false, error: "ratelimited" }, 429, { "retry-after": String(limitedUpload.retryAfter) });
        if (lose.delete("external-upload")) { request.socket.destroy(); return; }
        const pending = pendingUploads.get(fileId);
        if (pending === undefined) { response.writeHead(404); response.end("unknown upload"); return; }
        pending.bytes = Buffer.concat(chunks);
        pending.mimeType = String(request.headers["content-type"] ?? "");
        pending.hadAuthHeader = request.headers.authorization !== undefined;
        response.writeHead(200, { "content-type": "text/plain" });
        response.end(`OK - ${pending.bytes.length}`);
        return;
      }
      const method = url.pathname.replace(/^\/api\//, "");
      const fields = { ...Object.fromEntries(url.searchParams), ...await fieldsOf(request) };
      const bearerHeader = (request.headers.authorization ?? "").replace(/^Bearer /, "");
      const requestTeamId = grants.get(bearerHeader)?.workspace.id;
      calls.push(method);
      teamCalls.push(requestTeamId === undefined ? { method } : { method, teamId: requestTeamId });
      const limited = takeLimit(method, requestTeamId);
      if (limited !== undefined) return reply(response, { ok: false, error: "ratelimited" }, 429, { "retry-after": String(limited.retryAfter) });
      const failedStatus = takeStatusFailure(method, requestTeamId);
      if (failedStatus !== undefined) return reply(response, { ok: false, error: `status_${failedStatus}` }, failedStatus);
      if (method === "oauth.v2.access") {
        if (fields.grant_type === "refresh_token") {
          const grant = grants.get(fields.refresh_token ?? "");
          if (grant === undefined || revoked.has(fields.refresh_token ?? "")) return reply(response, { ok: false, error: "invalid_refresh_token" });
          revoked.add(grant.refresh);
          const next = mint(grant.workspace);
          return reply(response, { ok: true, token_type: "user", access_token: next.access, refresh_token: next.refresh, ...lifetime() });
        }
        const asked = codes.get(fields.code ?? "");
        codes.delete(fields.code ?? "");
        const verified = asked !== undefined && createHash("sha256").update(fields.code_verifier ?? "").digest("base64url") === asked.challenge && asked.redirectUri === fields.redirect_uri;
        if (!verified || fields.client_secret !== undefined) return reply(response, { ok: false, error: "invalid_code" });
        await waitForReply(method);
        const { workspace } = asked;
        const grant = mint(workspace);
        return reply(response, { ok: true, app_id: "A1", team: { id: workspace.id, name: workspace.name }, authed_user: { id: workspace.user, scope: "chat:write", access_token: grant.access, token_type: "user", refresh_token: grant.refresh, ...lifetime() } });
      }
      const bearer = (request.headers.authorization ?? "").replace(/^Bearer /, "");
      const grant = grants.get(bearer);
      if (url.pathname === "/api/slack/events/read") {
        if (mailboxRefusing || grant === undefined || revoked.has(bearer)) return reply(response, { ok: false, error: "invalid_auth" }, 401);
        await waitForReply(method);
        const events = mailbox.splice(0, 5).map((event) => ({ event }));
        return reply(response, { cursor: minted + events.length, events });
      }
      if (grant === undefined || revoked.has(bearer)) return reply(response, { ok: false, error: revoked.has(bearer) ? "token_revoked" : "invalid_auth" });
      if (expired.has(bearer)) return reply(response, { ok: false, error: "token_expired" });
      const failure = failing.get(method)?.shift();
      if (failure !== undefined) return reply(response, { ok: false, error: failure });
      const refusal = refusedIn.get(`${method} ${method === "search.messages" ? grant.workspace.id : fields.channel}`);
      if (refusal !== undefined) return reply(response, { ok: false, error: refusal });
      const { workspace } = grant;
      const user = workspace.user;
      const channel = find(fields.channel ?? "");
      const member = channel !== undefined && channel.members.includes(user);
      const kept = lose.delete(method);
      const answer = (body: unknown) => {
        if (kept) { request.socket.destroy(); return; }
        reply(response, { ok: true, ...body as object });
      };
      switch (method) {
        case "auth.test": return answer({ team_id: workspace.id, user_id: user, team: workspace.name, user: "ana" });
        case "auth.revoke": {
          await waitForReply(method);
          revoked.add(bearer);
          return answer({ revoked: true });
        }
        case "users.conversations": {
          if (heldReplies.has(method)) await waitForReply(method, workspace.id);
          return answer({ channels: state.filter((candidate) => candidate.members.includes(user)).map((candidate) => view(candidate, user)), response_metadata: { next_cursor: "" } });
        }
        case "conversations.info": return member ? answer({ channel: view(channel, user) }) : reply(response, { ok: false, error: "channel_not_found" });
        case "conversations.history": {
          if (!member) return reply(response, { ok: false, error: "channel_not_found" });
          if (fields.oldest === neverRead) return reply(response, { ok: false, error: "invalid_ts_oldest" });
          const oldest = fields.oldest ?? "0";
          const size = Number(fields.limit ?? "100");
          await waitForReply(method, fields.channel);
          const top = channel.messages.filter((message) => (message.thread_ts === undefined || message.thread_ts === message.ts) && compare(message.ts, oldest) > 0).sort((a, b) => compare(b.ts, a.ts));
          const start = Number(fields.cursor ?? "0");
          const shown = top.slice(start, start + size);
          return answer({ messages: shown, has_more: start + size < top.length, response_metadata: { next_cursor: start + size < top.length ? String(start + size) : "" } });
        }
        case "conversations.replies": {
          if (!member) return reply(response, { ok: false, error: "channel_not_found" });
          const oldest = fields.oldest ?? "0";
          const thread = channel.messages.filter((message) => (message.ts === fields.ts || message.thread_ts === fields.ts) && compare(message.ts, oldest) > 0).sort((a, b) => compare(a.ts, b.ts));
          const size = Number(fields.limit ?? "100");
          const start = Number(fields.cursor ?? "0");
          const shown = thread.slice(start, start + size);
          return answer({ messages: shown, has_more: start + size < thread.length, response_metadata: { next_cursor: start + size < thread.length ? String(start + size) : "" } });
        }
        case "conversations.mark": if (!member) return reply(response, { ok: false, error: "channel_not_found" }); channel.lastRead[user] = fields.ts ?? "0"; return answer({});
        case "conversations.open": {
          const peer = fields.users ?? "";
          const direct = state.find((candidate) => candidate.kind === "im" && candidate.peer === peer);
          if (direct !== undefined) return answer({ channel: { id: direct.id } });
          if (!slackUsers.some((person) => person.id === peer)) return reply(response, { ok: false, error: "user_not_found" });
          const created: FakeChannel = { id: `D${peer}`, name: `D${peer}`, kind: "im", members: peer === user ? [user] : [user, peer], peer, lastRead: { [user]: "0" }, messages: [] };
          state.push(created);
          return answer({ channel: { id: created.id } });
        }
        case "chat.postMessage": {
          if (!member) return reply(response, { ok: false, error: "not_in_channel" });
          const posted = add(channel, user, fields.text ?? "", fields.thread_ts);
          return answer({ channel: channel.id, ts: posted.ts, message: posted });
        }
        case "chat.meMessage": {
          if (!member) return reply(response, { ok: false, error: "not_in_channel" });
          const posted = addMessage(channel, { ts: nextTs(), user, subtype: "me_message", text: fields.text ?? "" });
          return answer({ channel: channel.id, ts: posted.ts });
        }
        case "conversations.setTopic": {
          if (!member) return reply(response, { ok: false, error: "not_in_channel" });
          channel.topic = fields.topic ?? "";
          return answer({ topic: channel.topic });
        }
        case "conversations.leave": {
          if (!member) return reply(response, { ok: false, error: "not_in_channel" });
          channel.members = channel.members.filter((entry) => entry !== user);
          return answer({});
        }
        case "files.getUploadURLExternal": {
          const fileName = fields.filename ?? "";
          const expectedLength = Number(fields.length ?? "0");
          if (fileName === "" || !Number.isSafeInteger(expectedLength) || expectedLength <= 0) {
            return reply(response, { ok: false, error: "invalid_arguments" });
          }
          mintedUpload += 1;
          const fileId = `F${mintedUpload}`;
          pendingUploads.set(fileId, { fileName, expectedLength, hadAuthHeader: false });
          const uploadUrl = nextUploadUrlOverride ?? `${origin}/external-upload/${fileId}`;
          nextUploadUrlOverride = undefined;
          return answer({ upload_url: uploadUrl, file_id: fileId });
        }
        case "files.completeUploadExternal": {
          const targetChannel = find(fields.channel_id ?? "");
          const targetMember = targetChannel !== undefined && targetChannel.members.includes(user);
          if (!targetMember) return reply(response, { ok: false, error: "not_in_channel" });
          if (emptyNextCompleteUpload) {
            emptyNextCompleteUpload = false;
            return answer({ files: [] });
          }
          const listed = JSON.parse(fields.files ?? "[]") as { id?: string; title?: string }[];
          const first = listed[0];
          const pending = first?.id === undefined ? undefined : pendingUploads.get(first.id);
          if (first?.id === undefined || pending === undefined || pending.bytes === undefined || pending.bytes.length !== pending.expectedLength) {
            return reply(response, { ok: false, error: "file_not_found" });
          }
          pendingUploads.delete(first.id);
          const posted = addMessage(targetChannel, {
            ts: nextTs(),
            user,
            text: fields.initial_comment ?? "",
            ...(fields.thread_ts === undefined ? {} : { thread_ts: fields.thread_ts }),
            files: [{ name: pending.fileName, title: first.title ?? pending.fileName }],
          });
          const shareKind = targetChannel.kind === "channel" ? "public" : "private";
          const fileRecord: FakeUploadedFile = {
            fileId: first.id,
            channelId: targetChannel.id,
            fileName: pending.fileName,
            mimeType: pending.mimeType ?? "",
            size: pending.bytes.length,
            bytes: pending.bytes,
            ...(fields.initial_comment === undefined ? {} : { comment: fields.initial_comment }),
            ...(fields.thread_ts === undefined ? {} : { threadTs: fields.thread_ts }),
            hadAuthHeader: pending.hadAuthHeader,
            ts: posted.ts,
          };
          uploadedFiles.push(fileRecord);
          return answer({
            files: [{
              id: first.id,
              name: pending.fileName,
              title: first.title ?? pending.fileName,
              mimetype: pending.mimeType ?? "application/octet-stream",
              permalink: `https://acme.slack.com/files/${user}/${first.id}/${encodeURIComponent(pending.fileName)}`,
              shares: { [shareKind]: { [targetChannel.id]: [{ ts: posted.ts }] } },
            }],
          });
        }
        case "chat.update": {
          const message = channel?.messages.find((candidate) => candidate.ts === fields.ts && candidate.user === user);
          if (message === undefined) return reply(response, { ok: false, error: "cant_update_message" });
          message.text = fields.text ?? "";
          message.edited = { ts: nextTs() };
          return answer({ channel: fields.channel, ts: message.ts, text: message.text });
        }
        case "chat.delete": {
          if (channel === undefined) return reply(response, { ok: false, error: "channel_not_found" });
          channel.messages = channel.messages.filter((candidate) => !(candidate.ts === fields.ts && candidate.user === user));
          return answer({ channel: fields.channel, ts: fields.ts });
        }
        case "reactions.add":
        case "reactions.remove": {
          const message = channel?.messages.find((candidate) => candidate.ts === fields.timestamp);
          if (message === undefined) return reply(response, { ok: false, error: "message_not_found" });
          const others = (message.reactions ?? []).filter((reaction) => reaction.name !== fields.name);
          const current = (message.reactions ?? []).find((reaction) => reaction.name === fields.name)?.users ?? [];
          if (method === "reactions.add" && current.includes(user)) return reply(response, { ok: false, error: "already_reacted" });
          if (method === "reactions.remove" && !current.includes(user)) return reply(response, { ok: false, error: "no_reaction" });
          const people = method === "reactions.add" ? [...new Set([...current, user])] : current.filter((person) => person !== user);
          message.reactions = people.length === 0 ? others : [...others, { name: fields.name ?? "", users: people, count: people.length }];
          return answer({});
        }
        case "search.messages": {
          const query = fields.query ?? "";
          searchQueries.push(query);
          const words = query.replace(/\b(?:after|before|on|during):\d{4}-\d{2}-\d{2}(?=\s|$)/gi, "").trim().toLowerCase();
          const matches = state.filter((candidate) => candidate.members.includes(user)).flatMap((candidate) => candidate.messages
            .filter((message) => message.text.toLowerCase().includes(words))
            .map((message) => ({
              ts: message.ts, ...(message.user === undefined ? {} : { user: message.user }),
              username: message.username ?? slackUsers.find((person) => person.id === message.user)?.name ?? message.user ?? "",
              text: message.text, channel: { id: candidate.id, name: candidate.name }, permalink: `https://acme.slack.com/archives/${candidate.id}/p${message.ts.replace(".", "")}`,
            })));
          const count = Math.min(searchPageLimit, Number(fields.count) || 20);
          const page = Number(fields.page) || 1;
          const start = (page - 1) * count;
          await waitForReply(method, workspace.id);
          return answer({ query: fields.query, messages: {
            total: matches.length, pagination: { total_count: matches.length, page, per_page: count, page_count: Math.ceil(matches.length / count) },
            matches: matches.slice(start, start + count),
          } });
        }
        case "users.list": {
          if (heldReplies.has(method)) await waitForReply(method, workspace.id);
          return answer({ members: slackUsers, response_metadata: { next_cursor: "" } });
        }
        case "users.info": {
          const person = [...slackUsers, ...strangers].find((candidate) => candidate.id === fields.user);
          return person === undefined ? reply(response, { ok: false, error: "user_not_found" }) : answer({ user: person });
        }
        default: return reply(response, { ok: false, error: "unknown_method" }, 404);
      }
    })();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const origin = `http://127.0.0.1:${port}`;
  return {
    api: `${origin}/api/`, authorize: `${origin}/oauth/v2/authorize`, origin, owner, calls, teamCalls, searchQueries, uploadedFiles,
    consent: (challenge, redirectUri, workspace = { id: "T1", name: "Acme", user: owner }) => {
      minted += 1;
      const code = `code-${minted}`;
      codes.set(code, { challenge, redirectUri, workspace });
      return code;
    },
    addUser: (user) => { slackUsers.push(user); },
    addStranger: (user) => { strangers.push(user); },
    addChannel: (channel) => { state.push({ ...channel, lastRead: channel.lastRead ?? {}, messages: channel.messages ?? [] }); },
    post: (user, channel, text, thread) => {
      const target = find(channel);
      if (target === undefined) throw new Error(`no channel ${channel}`);
      return add(target, user, text, thread).ts;
    },
    postRaw: (channel, message) => {
      const target = find(channel);
      if (target === undefined) throw new Error(`no channel ${channel}`);
      return addMessage(target, { ...message, ts: message.ts ?? nextTs() }).ts;
    },
    messages: (channel) => find(channel)?.messages ?? [],
    loseNextAnswerOf: (method) => { lose.add(method); },
    limitNext: (method, retryAfterSeconds = 0, count = 1, teamId) => {
      const queue = limits.get(method) ?? [];
      for (let index = 0; index < count; index++) {
        queue.push(teamId === undefined ? { retryAfter: retryAfterSeconds } : { retryAfter: retryAfterSeconds, teamId });
      }
      limits.set(method, queue);
    },
    failStatusNext: (method, status, count = 1, teamId) => {
      const queue = statusFailures.get(method) ?? [];
      for (let index = 0; index < count; index++) {
        queue.push(teamId === undefined ? { status } : { status, teamId });
      }
      statusFailures.set(method, queue);
    },
    clearQueuedLimits: () => { limits.clear(); },
    failNext: (method, errors) => { failing.set(method, [...errors]); },
    overrideNextUploadUrl: (url) => { nextUploadUrlOverride = url; },
    returnEmptyNextCompleteUpload: () => { emptyNextCompleteUpload = true; },
    refuseIn: (method, channel, error) => {
      if (error === undefined) refusedIn.delete(`${method} ${channel}`);
      else refusedIn.set(`${method} ${channel}`, error);
    },
    expireGrantsIn: (seconds) => { grantSeconds = seconds; },
    holdNextReplyOf: (method, channel) => {
      const started = Promise.withResolvers<void>();
      const finished = Promise.withResolvers<void>();
      heldReplies.set(method, { ...(channel === undefined ? {} : { channel }), started: started.resolve, finished: finished.promise });
      return { started: started.promise, finish: () => finished.resolve() };
    },
    revoked: (token) => revoked.has(token),
    expireAccess: () => { for (const [token, grant] of grants) if (token === grant.access) expired.add(token); },
    revokeAll: () => { for (const token of grants.keys()) revoked.add(token); },
    refuseMailbox: (refusing) => { mailboxRefusing = refusing; },
    readElsewhere: (channel, ts) => {
      const target = find(channel);
      if (target === undefined) throw new Error(`no channel ${channel}`);
      target.lastRead[owner] = ts;
    },
    close: () => { server.close(); },
  };
}
